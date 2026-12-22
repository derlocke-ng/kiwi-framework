// The feed's data: entries (kind 30820), comments on them (30822), likes
// (NIP-25), reports (NIP-56). An entry is always sealed: to "the space" (its
// key derives from the space's address, shared/spaces.js), or to one of the
// author's audiences (friends, a circle, only me: shared/audiences.js). Its
// `key` tag names the key's id, so a reader knows which key opens it; a reader
// without that key never sees the entry. Photos are encrypted with keys of
// their own, which travel inside the sealed content.
//
// A diary (kind 30821, 0.32) is a series of entries, a grow diary from
// seed to harvest: a title, a few lines about it, a cover photo, sealed to an
// audience like an entry. An entry in it names it (its `d`) and its step
// ("Week 3") inside the entry's own seal, so relays see neither which entries
// belong together nor what they are; a reader who opens the diary and its
// entries puts them together. A writer pins a diary or an entry to the top of
// their profile (`pinned`, inside the seal too).
//
// Entries made on a mount on a space carry the space's `a` tag; a feed on a
// space reads only those, a feed on no space only entries in none. Comments
// are sealed with the entry's key, so whoever reads the entry reads its
// comments; likes and reports are plain (relays see who liked what, not what
// it says). An entry its writer did not mark 18+ or as an ad can be marked by
// reports and by the space's moderators (shared/social.js, Marks).
import { addressOf, isHex64, KINDS, makeAddressable, now, OPEN_SMALL, open, seal, sign, stamp } from '../../../shared/events.js';
import { postMsg } from '../../../shared/pq.js';
import { keyTag, SpaceSeal } from '../../../shared/sealed.js';
import { MARKS, markTags } from '../../../shared/social.js';
import { fail, randomId, safeDecode } from '../../../shared/util.js';

export { keyTag };

export const LIMITS = { text: 5000, media: 6, tags: 10, tag: 32, name: 40, comment: 1000, title: 80, about: 1000, step: 40 };
const D = /^[A-Za-z0-9_-]{1,64}$/; // an address's d, as randomId() makes them
/** What a writer may say an entry is: for adults, or an ad. Such an entry is shown to people with an account only. */
export const LABELS = ['adult', 'ad'];
/** The app's own settings in the account (kind 30791, d = 'feed'): the audience new entries start with. */
export const NAMESPACE = 'feed';
const HEX64 = /^[0-9a-f]{64}$/;

/** #hashtags in a text, lowercased, once each, at most ten. */
export function hashtags(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/(^|[^\p{L}\p{N}_&#/])#([\p{L}\p{N}_][\p{L}\p{N}_-]{1,31})/gu)) {
    const tag = m[2].toLowerCase();
    if (!out.includes(tag)) out.push(tag);
  }
  return out.slice(0, LIMITS.tags);
}

const file = (f) =>
  f && typeof f === 'object' && typeof f.url === 'string' && HEX64.test(String(f.sha256))
    ? { url: f.url.slice(0, 500), sha256: f.sha256, ...(Number(f.width) > 0 ? { width: Math.round(f.width), height: Math.round(Number(f.height) || 0) } : {}) }
    : null;

/** A photo as an entry carries it (what uploadMedia returned), or null when it is not one. */
export function cleanMedia(m) {
  const main = file(m);
  if (!main) return null;
  return {
    ...main,
    size: Math.max(0, Number(m.size) || 0),
    mime: String(m.mime || 'application/octet-stream').slice(0, 80),
    ...(HEX64.test(String(m.key || '')) ? { key: m.key } : {}),
    ...(file(m.thumb) ? { thumb: file(m.thumb) } : {}),
  };
}

/** What an entry says, checked: text, photos, hashtags, the writer's name, when it was first posted (ms). Null when it says nothing. */
export function cleanEntry(v) {
  if (!v || typeof v !== 'object') return null;
  const text = String(v.text || '').slice(0, LIMITS.text);
  const media = (Array.isArray(v.media) ? v.media : []).map(cleanMedia).filter(Boolean).slice(0, LIMITS.media);
  if (!text.trim() && !media.length) return null;
  const tags = (Array.isArray(v.tags) ? v.tags : [])
    .map((x) => String(x).toLowerCase().slice(0, LIMITS.tag))
    .filter(Boolean)
    .slice(0, LIMITS.tags);
  const label = LABELS.includes(v.label) ? v.label : '';
  // in a diary: its d (the writer's own diary) and the step this entry is in it
  const diary = D.test(String(v.diary || '')) ? String(v.diary) : '';
  const step = diary ? String(v.step || '').trim().slice(0, LIMITS.step) : '';
  return {
    text,
    media,
    tags,
    name: String(v.name || '').slice(0, LIMITS.name),
    at: Number(v.at) > 0 ? Number(v.at) : 0,
    label,
    ...(diary ? { diary } : {}),
    ...(step ? { step } : {}),
    ...(v.pinned === true ? { pinned: true } : {}),
  };
}

/**
 * What a diary says, checked: a title, a few lines about it, a cover photo, the writer's name, when it was begun and
 * last added to (ms), whether it is finished, whether its writer pinned it. Null without a title.
 */
export function cleanDiary(v) {
  if (!v || typeof v !== 'object') return null;
  const title = String(v.title || '')
    .trim()
    .slice(0, LIMITS.title);
  if (!title) return null;
  const cover = cleanMedia(v.cover);
  const at = Number(v.at) > 0 ? Number(v.at) : 0;
  return {
    title,
    about: String(v.about || '').slice(0, LIMITS.about),
    ...(cover ? { cover } : {}),
    name: String(v.name || '').slice(0, LIMITS.name),
    at,
    last: Math.max(at, Number(v.last) > 0 ? Number(v.last) : 0),
    label: LABELS.includes(v.label) ? v.label : '',
    done: v.done === true,
    ...(v.pinned === true ? { pinned: true } : {}),
  };
}

/** An entry's route: `#/e/<author>/<d>`, with the space and hints in the query (ui/spaces.ts). */
export const entryHash = (entry, query = '') => `#/e/${entry.pubkey}/${encodeURIComponent(entry.d)}${query ? `?${query}` : ''}`;

/** A diary's route: `#/d/<author>/<d>`. */
export const diaryHash = (diary, query = '') => `#/d/${diary.pubkey}/${encodeURIComponent(diary.d)}${query ? `?${query}` : ''}`;

/** The entries of a diary in the order it was written: oldest first. */
export const diaryEntries = (diary, entries) =>
  entries.filter((e) => e.pubkey === diary.pubkey && e.diary === diary.d && !e.deleted).sort((a, b) => a.at - b.at);

export class FeedData {
  /**
   * @param {{ db: any, pool: any, sync: any }} net  the feed's content network (a space's relays, or the mount's)
   * @param {{ sk: string, pk: string, alias?: string | null }} identity
   * @param {{ space?: any, audiences: () => any, pq?: any }} options
   *   space: the one this feed serves (shared/spaces.js), none for a feed on no space;
   *   audiences: the runtime's Audiences (a function: the runtime makes a new one when the identity changes);
   *   pq: the runtime's PostQuantum, which signs my entries and diaries and checks others' (0.37); none: neither
   */
  constructor(net, identity, { space = null, audiences, pq = null }) {
    this.net = net;
    this.identity = identity;
    this.space = space;
    this.pq = pq;
    this.seal = new SpaceSeal(net, identity, { space, audiences }); // the space's key and the audiences' (shared/sealed.js)
    this.cache = new Map(); // event id -> Promise<opened | null>
  }

  /** Does an event belong to this feed: in its space, or in none for a feed on no space? */
  inSpace(ev) {
    return this.seal.inSpace(ev);
  }

  /** The key `kid` of `author`'s, when this device has it: the space's, one of mine, or one I was given. */
  key(author, kid) {
    return this.seal.key(author, kid);
  }

  /** Who an entry is for, as the page names it: 'space', one of my audiences ('friends', 'c:…', 'me'), or 'shared' (I am in one of theirs). */
  audienceOf(ev) {
    return this.seal.audienceOf(ev);
  }

  /** An entry, opened; null when this device holds no key for it (it is not for me) or it does not open. */
  openEntry(ev) {
    // kept under the key its writer's signature is checked with: when that key arrives, the entry is read again
    const id = `${ev.id}:${this.pq?.postKeyOf(ev.pubkey) || ''}`;
    let p = this.cache.get(id);
    if (!p) {
      p = this.readEntry(ev);
      this.cache.set(id, p);
      p.then((r) => r || this.cache.delete(id)); // the key that opens it may arrive later
    }
    return p;
  }

  async readEntry(ev) {
    if (ev.kind !== KINDS.FEED_ENTRY && ev.kind !== KINDS.FEED_DIARY) return null;
    const opened = await this.seal.open(ev);
    if (!opened) return null;
    const { value: v, k, kid, audience } = opened;
    const address = addressOf(ev);
    const d = address.split(':').slice(2).join(':');
    // the writer's post-quantum signature, inside the seal (0.37): one that does not hold under the key this device
    // holds for them is not their post; one this device cannot check (no key of theirs here) and none at all say nothing
    let signed = false;
    let unchecked = false;
    if (v && typeof v === 'object' && v.ps && this.pq) {
      const { ps, ...payload } = v;
      const held = await this.pq.checkPost(ev.pubkey, postMsg(ev.pubkey, ev.kind, d, JSON.stringify(payload)), ps).catch(() => false);
      if (held === false) return null;
      signed = held === true;
      unchecked = held === null; // no key of theirs here yet: read again once there is (openEntry, ui/useOpened.ts)
    }
    const base = { address, d, pubkey: ev.pubkey, event: ev, id: ev.id, kid, k, audience, created_at: ev.created_at, signed, unchecked };
    if (ev.kind === KINDS.FEED_DIARY) {
      if (v?.del) return { ...base, diaryOf: true, deleted: true, title: '', about: '', name: '', at: ev.created_at * 1000, last: 0 };
      const diary = cleanDiary(v);
      return diary ? { ...base, diaryOf: true, ...diary, at: diary.at || ev.created_at * 1000, last: diary.last || ev.created_at * 1000 } : null;
    }
    if (v?.del) return { ...base, deleted: true, text: '', media: [], tags: [], name: '', at: ev.created_at * 1000 };
    const clean = cleanEntry(v);
    return clean ? { ...base, ...clean, at: clean.at || ev.created_at * 1000 } : null;
  }

  /** A comment on `entry`, opened with the entry's key; null when it does not open. */
  openComment(entry, ev) {
    const id = `${ev.id}:${entry.kid}`;
    let p = this.cache.get(id);
    if (!p) {
      p = this.readComment(entry, ev);
      this.cache.set(id, p);
      p.then((r) => r || this.cache.delete(id)); // its key may arrive later
    }
    return p;
  }

  async readComment(entry, ev) {
    const k = this.key(entry.pubkey, keyTag(ev)) || (keyTag(ev) === entry.kid ? entry.k : null);
    if (!k) return null;
    let v;
    try {
      v = await open(k, ev.content, { max: OPEN_SMALL });
    } catch {
      return null;
    }
    const address = addressOf(ev);
    if (v?.del) return { address, id: ev.id, pubkey: ev.pubkey, deleted: true };
    const text = String(v?.text || '')
      .slice(0, LIMITS.comment)
      .trim();
    if (!text) return null;
    return { address, d: address.split(':').slice(2).join(':'), id: ev.id, pubkey: ev.pubkey, text, name: String(v.name || '').slice(0, LIMITS.name), at: Number(v.at) || ev.created_at * 1000 };
  }

  // ---- writing ----

  /**
   * What a post of mine seals: its contents and, with the second secret, my post-quantum signature over them (`ps`,
   * last, over the JSON without it), so a reader who holds my signing key knows it is mine even when nostr's signature
   * can be forged one day. 3.3 KB more a post.
   */
  async signed(kind, d, payload) {
    const ps = this.pq ? await this.pq.signPost(postMsg(this.identity.pk, kind, d, JSON.stringify(payload))).catch(() => null) : null;
    return ps ? { ...payload, ps } : payload;
  }

  /** The key a post to `audience` is sealed with: the space's, or the current key of one of my audiences. */
  sealFor(audience) {
    return this.seal.sealFor(audience);
  }

  /** What every event of this feed carries: its space (with a relay where it lives), the key it is sealed with. */
  tags(kid = null) {
    return this.seal.tags(kid);
  }

  /**
   * Post an entry, or a new version of one (`d`, `at` of the old). Returns the event. `label`: 'adult' or 'ad', inside the seal.
   * `diary`: one of my diaries (the entry goes to that diary's audience and the diary counts as added to); `step`:
   * where in it ("Week 3"); `pinned`: on top of my profile; `bump`: a new entry moves its diary up the lists (an edit does not).
   * @param {{ text: string, media?: any[], audience: string, d?: string, at?: number, label?: string, diary?: any, step?: string, pinned?: boolean, bump?: boolean }} entry
   */
  async post({ text, media = [], audience, d = randomId(), at = Date.now(), label = '', diary = null, step = '', pinned = false, bump = true }) {
    const inDiary = diary && diary.pubkey === this.identity.pk && !diary.deleted ? diary : null;
    const value = cleanEntry({ text, media, tags: hashtags(text), name: this.identity.alias || '', at, label, diary: inDiary?.d, step, pinned });
    if (!value) throw fail('fd.error.empty', 'Write something or add a photo.');
    const { k, kid } = await this.sealFor(inDiary ? inDiary.audience : audience);
    const ev = makeAddressable(KINDS.FEED_ENTRY, d, await seal(k, await this.signed(KINDS.FEED_ENTRY, d, { v: 1, ...value })), this.identity.sk, this.tags(kid));
    await this.net.sync.publish(ev);
    // the diary moves up its readers' lists: it was added to now
    if (inDiary && bump && inDiary.title) await this.saveDiary({ ...inDiary, last: Date.now() });
    return ev;
  }

  /** Pin an entry or a diary of mine to the top of my profile, or take it down: a new version with the same key's audience. */
  async pin(item, on) {
    if (item.diaryOf) return this.saveDiary({ ...item, pinned: Boolean(on) });
    const diary = item.diary ? { d: item.diary, pubkey: item.pubkey, audience: item.audience } : null;
    return this.post({ ...item, diary, pinned: Boolean(on), bump: false });
  }

  /**
   * Begin a diary, or save a new version of one (`d`, `at` of the old). Returns the event.
   * @param {{ title: string, about?: string, cover?: any, audience: string, d?: string, at?: number, last?: number, label?: string, done?: boolean, pinned?: boolean }} diary
   */
  async saveDiary({ title, about = '', cover = null, audience, d = randomId(), at = Date.now(), last = 0, label = '', done = false, pinned = false }) {
    const value = cleanDiary({ title, about, cover, name: this.identity.alias || '', at, last: last || at, label, done, pinned });
    if (!value) throw fail('fd.error.noTitle', 'A diary needs a title.');
    const { k, kid } = await this.sealFor(audience);
    const ev = makeAddressable(KINDS.FEED_DIARY, d, await seal(k, await this.signed(KINDS.FEED_DIARY, d, { v: 1, ...value })), this.identity.sk, this.tags(kid));
    await this.net.sync.publish(ev);
    return ev;
  }

  /** Delete an entry (or a diary) everywhere: a tombstone under the same key, so whoever could read it learns it is gone. */
  async remove(entry) {
    const kind = entry.diaryOf ? KINDS.FEED_DIARY : KINDS.FEED_ENTRY;
    const ev = makeAddressable(kind, entry.d, await seal(entry.k, await this.signed(kind, entry.d, { del: 1, u: Date.now() })), this.identity.sk, this.tags(entry.kid));
    await this.net.sync.publish(ev);
  }

  /** A comment on `entry`, sealed with the entry's key. */
  async comment(entry, text) {
    const clean = String(text || '')
      .trim()
      .slice(0, LIMITS.comment);
    if (!clean) return null;
    const value = { text: clean, name: this.identity.alias || '', at: Date.now() };
    const ev = makeAddressable(KINDS.FEED_COMMENT, randomId(), await seal(entry.k, value), this.identity.sk, [['a', entry.address], ...this.tags(entry.kid)]);
    await this.net.sync.publish(ev);
    return ev;
  }

  async removeComment(entry, comment) {
    const ev = makeAddressable(KINDS.FEED_COMMENT, comment.d, await seal(entry.k, { del: 1, u: Date.now() }), this.identity.sk, [['a', entry.address], ...this.tags(entry.kid)]);
    await this.net.sync.publish(ev);
  }

  /** Like an entry, or take the like back. The newest reaction of a person counts. */
  async like(entry, on) {
    const ev = sign(
      {
        kind: KINDS.REACTION,
        created_at: stamp(`like:${entry.address}`),
        tags: [['a', entry.address], ['p', entry.pubkey], ['k', String(KINDS.FEED_ENTRY)], ...this.tags()],
        content: on ? '+' : '',
      },
      this.identity.sk,
    );
    await this.net.sync.publish(ev);
    return ev;
  }

  /**
   * Report an entry (NIP-56): to the space's moderators, the relays and other people. `type` 'adult' or
   * 'ad' asks for a mark instead of a fold: a report of type other carrying the mark (NIP-32).
   */
  async report(entry, type, note = '') {
    const mark = MARKS.includes(type) ? type : null;
    const kind = mark ? 'other' : type;
    const ev = sign(
      {
        kind: KINDS.REPORT,
        created_at: now(),
        tags: [
          ['p', entry.pubkey, kind],
          ['e', entry.id, kind],
          ['a', entry.address],
          ['k', String(entry.event?.kind || KINDS.FEED_ENTRY)],
          ...(mark ? markTags(mark) : []),
          ...this.tags(),
        ],
        content: String(note || '').slice(0, 500),
      },
      this.identity.sk,
    );
    await this.net.sync.publish(ev, { wait: 'one' });
    return ev;
  }

  /**
   * A moderator's mark on an entry (NIP-32, kind 1985): 'adult', 'ad', or 'none' (fine as it is). It is
   * stamped after `after`, the newest report or mark seen on it (Social.lastAt), so it reviews all of them.
   */
  async mark(entry, mark, after = 0) {
    const ev = sign(
      {
        kind: KINDS.LABEL,
        created_at: Math.max(now(), after + 1),
        tags: [...markTags(mark), ['a', entry.address], ['p', entry.pubkey], ['k', String(entry.event?.kind || KINDS.FEED_ENTRY)], ...this.tags()],
        content: '',
      },
      this.identity.sk,
    );
    await this.net.sync.publish(ev, { wait: 'one' });
    return ev;
  }
}

/**
 * A route in the feed: the feed, one entry, one diary, one person, the settings.
 * @param {string} hash
 * @returns {{ page: 'feed' } | { page: 'settings' } | { page: 'person', pk: string } | { page: 'entry' | 'diary', pk: string, d: string, params: URLSearchParams }}
 */
export function parseRoute(hash) {
  const h = String(hash || '');
  const e = /^#\/(e|d)\/([0-9a-f]{64})\/([^/?]+)(?:\?(.*))?$/.exec(h);
  const d = e ? safeDecode(e[3]) : null;
  if (e && d !== null) return { page: e[1] === 'd' ? 'diary' : 'entry', pk: e[2], d, params: new URLSearchParams(e[4] || '') };
  const p = /^#\/p\/([0-9a-f]{64})/.exec(h);
  if (p && isHex64(p[1])) return { page: 'person', pk: p[1] };
  if (h.startsWith('#/settings')) return { page: 'settings' };
  return { page: 'feed' };
}
