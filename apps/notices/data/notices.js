// A public noticeboard on nostr (Armory's DevBoard). Notes are addressable
// events (kind 30810) with NIP-40 expiry and NIP-13 proof of work; votes are
// NIP-25 reactions; reports NIP-56. Readers check every rule themselves: a
// note without the proof of work, or that lives too long, does not exist.
// The wire ids stay DevBoard's (kind 30810, settings namespace 'devboard').
//
// A board serves one space (shared/spaces.js) or none: on a space, every note
// names it in an `a` tag and the board reads only those; a report by one of
// the space's moderators collapses a note by itself. A board on no space
// shows the notes that name none.

import { KINDS, now, sign, stamp, addressOf } from '../../../shared/events.js';
import { FULL, readBack } from '../../../shared/paging.js';
import { minePow, hasPow } from '../../../shared/pow.js';
import { isModerator, moderatorsOf, spaceOf, spaceTag } from '../../../shared/spaces.js';
import { randomId, readJson, safeDecode, store } from '../../../shared/util.js';
import { t } from '../../../shared/i18n.js';

export const LIMITS = { title: 80, text: 300, tags: 10, tag: 24, rate: 60, contact: 200, perKey: 3, maxDays: 31 };
export const DURATIONS = [1, 3, 7, 14, 30];
/** Leading zero bits a note needs: a moment on a phone, hours for a flood. A device may set its own (tests do). */
export const powPost = () => Number(store.get('devboard.pow')) || 16;
const powVote = () => Math.min(8, powPost());
const COLLAPSE_SCORE = -5;
const COLLAPSE_REPORTS = 3;
const OLDER_PAGES = 10; // of 500 events of a kind, that are read back where there are many
const VOTE_WINDOW = 30_000;
const VOTE_MAX = 10;
export const NAMESPACE = 'devboard';

/** A note's route: `#/n/<author>/<d>`, with the space and hints in the query (ui/spaces.ts). */
export const noteHash = (post, query = '') => `#/n/${post.pubkey}/${post.address.split(':')[2]}${query ? `?${query}` : ''}`;

/** A note's route read back: its address, or null when the hash is not one. */
export function parseNoteHash(hash) {
  const m = /^#\/n\/([0-9a-f]{64})\/([^/?]+)(?:\?(.*))?$/.exec(String(hash || ''));
  const d = m ? safeDecode(m[2]) : null;
  if (d === null) return null;
  return { address: `${KINDS.DEVBOARD_POST}:${m[1]}:${d}`, params: new URLSearchParams(m[3] || '') };
}

const NOTE_AHEAD = 900; // seconds a note may be dated ahead of this device's clock and still be shown

/** A note's event, checked against every rule; null when it breaks one. */
export function parsePost(ev) {
  if (ev.kind !== KINDS.DEVBOARD_POST) return null;
  const address = addressOf(ev);
  if (!address) return null;
  const exp = Number(ev.tags.find((x) => x[0] === 'expiration')?.[1]);
  if (!hasPow(ev, powPost())) return null; // no proof of work, no board
  if (!(exp > ev.created_at && exp - ev.created_at <= LIMITS.maxDays * 86_400)) return null;
  let data;
  try {
    data = readJson(ev.content);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  if (data.del) return { address, event: ev, pubkey: ev.pubkey, id: ev.id, created_at: ev.created_at, expires: exp, deleted: true };
  if (!['hiring', 'available'].includes(data.type) || typeof data.title !== 'string' || !data.title.trim()) return null;
  const clean = {
    type: data.type,
    title: String(data.title).slice(0, LIMITS.title),
    text: String(data.text || '').slice(0, LIMITS.text),
    tags: (Array.isArray(data.tags) ? data.tags : [])
      .map((x) => String(x).trim().slice(0, LIMITS.tag))
      .filter(Boolean)
      .slice(0, LIMITS.tags),
    rate: String(data.rate || '').slice(0, LIMITS.rate),
    contact: String(data.contact || '').slice(0, LIMITS.contact),
  };
  return { address, event: ev, pubkey: ev.pubkey, id: ev.id, data: clean, created_at: ev.created_at, expires: exp };
}

export class Notices {
  /**
   * @param {{ pool: any, db: any, sync: any }} net  the board's content network (a space's relays, or the mount's)
   * @param {{ sk: string, pk: string }} identity
   * @param {{ space?: any }} [options]  space: the one this board serves (shared/spaces.js), none for a board on no space
   */
  constructor(net, identity, { space = null } = {}) {
    this.net = net;
    this.identity = identity;
    this.liveSpace = typeof space === 'function' ? space : () => space;
    /** address -> { address, event, pubkey, id, data, created_at, expires, deleted? } */
    this.posts = new Map();
    /** address -> Map(voter -> { v, at }) */
    this.votes = new Map();
    /** address -> Map(reporter -> at) */
    this.reports = new Map();
    this.voteTimes = [];
    this.listeners = new Set();
    this.timer = null;
    this.version = 0;
  }

  /** The space as it is now: its moderators are read at every count (an owned space's newest definition names them). */
  get space() {
    return this.liveSpace();
  }

  async start() {
    const since = now() - LIMITS.maxDays * 86_400;
    const posts = this.space ? { kinds: [KINDS.DEVBOARD_POST], '#a': [this.space.address], since } : { kinds: [KINDS.DEVBOARD_POST], since };
    // each by itself, and further back where there is much: a relay hands over its newest few hundred events of each, and
    // five hundred by anyone, without any work, hid every note, or every report (until 0.38.2)
    const k = { '#k': [String(KINDS.DEVBOARD_POST)], since };
    const moderators = this.space ? moderatorsOf(this.space) : [];
    const filters = [
      posts,
      ...(moderators.length ? [{ kinds: [KINDS.REPORT], authors: moderators, ...k }] : []),
      { kinds: [KINDS.REPORT], ...k },
      { kinds: [KINDS.REACTION], ...k },
    ];
    this.offStore = this.net.db.subscribe((ev) => this.receive(ev)); // listen first, then read: nothing lands unseen in between
    for (const ev of await this.net.db.query(filters)) this.receive(ev);
    const { pool, db } = this.net;
    const sent = new Map(filters.map((f) => [f, 0]));
    const keep = (ev) => (this.worth(ev) ? Promise.resolve(db.put(ev)).catch(() => {}) : null);
    const older = new Set(); // relays being read back
    this.sub = pool.subscribe(filters, {
      onevent: (ev) => {
        for (const f of filters) if (f.kinds.includes(ev.kind) && (!f.authors || f.authors.includes(ev.pubkey))) sent.set(f, sent.get(f) + 1);
        keep(ev);
      },
      oneose: (url) => {
        if (!url || !pool.fetchFrom || older.has(url)) return;
        older.add(url);
        for (const f of filters)
          if (sent.get(f) >= FULL)
            readBack(pool, url, f, { pages: OLDER_PAGES, back: since, stopped: () => Boolean(this.stopped), onpage: (list) => Promise.all(list.map(keep)) }).catch(() => older.delete(url));
      },
    });
    this.net.sync.watch([this.identity.pk]);
    return this;
  }

  /** Is an event anything this board would show or count: one without the work asked for is not kept either. */
  worth(ev) {
    try {
      return ev.kind === KINDS.DEVBOARD_POST ? Boolean(parsePost(ev)) : hasPow(ev, powVote());
    } catch {
      return false;
    }
  }

  stop() {
    this.stopped = true;
    this.offStore?.();
    this.sub?.close();
    clearTimeout(this.timer);
    this.listeners.clear();
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  changed() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.version++;
      for (const fn of this.listeners) fn();
    }, 60);
  }

  /** Does a note belong on this board: in its space, or in none for a board on no space? */
  inSpace(ev) {
    return spaceOf(ev) === (this.space?.address || null);
  }

  /** An event that cannot be read is no reason for the board not to open. */
  receive(ev) {
    try {
      this.take(ev);
    } catch (err) {
      console.error('An event of the board could not be read', err);
    }
  }

  take(ev) {
    if (ev.kind === KINDS.DEVBOARD_POST) {
      if (!this.inSpace(ev)) return;
      const post = parsePost(ev);
      if (!post) return;
      const cur = this.posts.get(post.address);
      if (cur && (cur.created_at > post.created_at || (cur.created_at === post.created_at && cur.id < post.id))) return;
      this.posts.set(post.address, post); // a deletion stays as a tombstone so an older copy cannot bring the note back
      this.changed();
    } else if (ev.kind === KINDS.REACTION) {
      const a = ev.tags.find((x) => x[0] === 'a')?.[1];
      const v = ev.content === '+' ? 1 : ev.content === '-' ? -1 : 0;
      if (!a || !hasPow(ev, powVote())) return;
      if (!this.votes.has(a)) this.votes.set(a, new Map());
      const cur = this.votes.get(a).get(ev.pubkey);
      if (cur && cur.at >= ev.created_at) return;
      // a reaction with no content takes the vote back, and stays with its date: a vote from before may be read after it
      this.votes.get(a).set(ev.pubkey, { v, at: ev.created_at });
      this.changed();
    } else if (ev.kind === KINDS.REPORT) {
      const a = ev.tags.find((x) => x[0] === 'a')?.[1];
      if (!a || !hasPow(ev, powVote())) return;
      if (!this.reports.has(a)) this.reports.set(a, new Map());
      this.reports.get(a).set(ev.pubkey, ev.created_at);
      this.changed();
    }
  }

  score(address, isBlocked) {
    let s = 0;
    for (const [voter, { v }] of this.votes.get(address) || []) if (!isBlocked(voter)) s += v;
    return s;
  }

  /** Reports on a note by people who count and are not blocked; one from a moderator of the space counts as enough to collapse it. */
  reportCount(address, isBlocked, counts = () => true) {
    const all = this.reports.get(address) || new Map();
    let n = 0;
    for (const reporter of all.keys()) {
      if (reporter !== this.identity.pk && (isBlocked(reporter) || !counts(reporter))) continue;
      n += isModerator(this.space, reporter) ? COLLAPSE_REPORTS : 1;
    }
    return n;
  }

  /** The `a` tag a note on this board carries: its space, and a relay where the note lives (none on a board on no space). */
  spaceTags() {
    return this.space ? [spaceTag(this.space, this.net.pool.urls?.[0] || null)] : [];
  }

  /** How many people reported a note, however new their accounts, for the space's moderators; none once one of them did. */
  reportedBy(address, isBlocked) {
    const by = [...(this.reports.get(address)?.keys() || [])];
    return by.some((pk) => isModerator(this.space, pk)) ? 0 : by.filter((pk) => !isBlocked(pk)).length;
  }

  myVote(address) {
    return this.votes.get(address)?.get(this.identity.pk)?.v || 0;
  }

  /**
   * Live notes of people not blocked, with their score and why they are collapsed (if they are). `counts`: whose
   * reports and downvotes fold a note (shared/standing.js; everyone's on a hub without a rule).
   * @param {(pk: string) => boolean} isBlocked
   * @param {(pk: string) => boolean} [counts]
   */
  visible(isBlocked, counts = () => true) {
    // a note dated ahead is not shown until its time: its writer chose the date, and the lifetime counts from it (until
    // 0.34.3 a note dated five years ahead stayed up for five years); a quarter of an hour covers clocks that differ
    const t = now();
    const live = [...this.posts.values()].filter((p) => !p.deleted && p.expires > t && p.created_at <= t + NOTE_AHEAD && !isBlocked(p.pubkey));
    // Three live notes per person: the newest ones count.
    const byKey = new Map();
    for (const p of [...live].sort((a, b) => b.created_at - a.created_at)) {
      const list = byKey.get(p.pubkey) || [];
      list.push(p);
      byKey.set(p.pubkey, list);
    }
    return live.map((p) => {
      const rank = byKey.get(p.pubkey).indexOf(p);
      const s = this.score(p.address, isBlocked);
      const r = this.reportCount(p.address, isBlocked, counts);
      const weight = this.score(p.address, (pk) => isBlocked(pk) || (pk !== this.identity.pk && !counts(pk))); // the votes that count: they fold, and they order
      const folds = s <= COLLAPSE_SCORE && weight <= COLLAPSE_SCORE;
      const collapsed = rank >= LIMITS.perKey ? 'cap' : r >= COLLAPSE_REPORTS ? 'reports' : folds ? 'score' : null;
      return { ...p, score: s, weight, reports: r, reported: this.reportedBy(p.address, isBlocked), collapsed: p.pubkey === this.identity.pk ? null : collapsed };
    });
  }

  /**
   * Mine in the shared workers; onProgress gets seconds elapsed, signal cancels.
   * @param {object} template
   * @param {number} bits
   * @param {((seconds: number) => void) | null} [onProgress]
   * @param {AbortSignal | null} [signal]
   */
  mine(template, bits, onProgress = null, signal = null) {
    return minePow(template, bits, { signal, onProgress: ({ ms }) => onProgress?.(Math.round(ms / 1000)) });
  }

  /**
   * @param {{ type: string, title: string, text: string, tags: string[], rate: string, contact: string }} data
   * @param {{ d?: string, days?: number, onProgress?: ((seconds: number) => void) | null, signal?: AbortSignal | null }} [options]
   */
  async publishPost(data, { d = randomId(), days = 7, onProgress = null, signal = null } = {}) {
    if (!this.net.pool.online) throw new Error(t('db.compose.needRelay'));
    const { pk, sk } = this.identity;
    const created = stamp(`${KINDS.DEVBOARD_POST}:${pk}:${d}`); // strictly increasing per note: an edit in the same second still wins
    const template = {
      kind: KINDS.DEVBOARD_POST,
      pubkey: pk,
      created_at: created,
      tags: [['d', d], ['expiration', String(created + days * 86_400)], ...this.spaceTags(), ...data.tags.map((x) => ['t', x.toLowerCase()])],
      content: JSON.stringify(data),
    };
    const event = sign(await this.mine(template, powPost(), onProgress, signal), sk);
    await this.net.sync.publish(event, { wait: 'one' });
    return event;
  }

  async deletePost(p) {
    const { pk, sk } = this.identity;
    const created = stamp(p.address);
    const template = { kind: KINDS.DEVBOARD_POST, pubkey: pk, created_at: created, tags: [['d', p.address.split(':')[2]], ['expiration', String(created + 86_400)], ...this.spaceTags()], content: JSON.stringify({ del: 1 }) };
    await this.net.sync.publish(sign(await this.mine(template, powPost()), sk));
  }

  /** Vote up (1) or down (-1); the same vote again takes it back. Ten votes in thirty seconds at most. */
  async vote(p, v) {
    const { pk, sk } = this.identity;
    if (p.pubkey === pk) throw Object.assign(new Error(t('db.ownVote')), { code: 'db.ownVote' });
    const t0 = Date.now();
    while (this.voteTimes.length && t0 - this.voteTimes[0] > VOTE_WINDOW) this.voteTimes.shift();
    if (this.voteTimes.length >= VOTE_MAX) throw Object.assign(new Error(t('db.voteLimit')), { code: 'db.voteLimit' });
    this.voteTimes.push(t0);
    const content = this.myVote(p.address) === v ? '' : v > 0 ? '+' : '-';
    // Votes on one note get strictly increasing timestamps on this device, so changing a vote within a second replaces it everywhere.
    const template = { kind: KINDS.REACTION, pubkey: pk, created_at: stamp(`vote:${p.address}`), tags: [['e', p.id], ['p', p.pubkey], ['a', p.address], ['k', String(KINDS.DEVBOARD_POST)]], content };
    const event = sign(await this.mine(template, powVote()), sk);
    this.receive(event);
    await this.net.sync.publish(event);
  }

  async report(p, type, text) {
    const { pk, sk } = this.identity;
    const template = { kind: KINDS.REPORT, pubkey: pk, created_at: now(), tags: [['p', p.pubkey, type], ['e', p.id, type], ['a', p.address], ['k', String(KINDS.DEVBOARD_POST)]], content: text.slice(0, 500) };
    const event = sign(await this.mine(template, powVote()), sk);
    this.receive(event);
    await this.net.sync.publish(event, { wait: 'one' });
  }
}
