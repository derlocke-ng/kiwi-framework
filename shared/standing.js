// Whose likes and reports count, and who is banned (0.38).
//
// A key costs nothing: until 0.38 one person with a handful of new ones could
// like their own posts until they were a seller, mark other people's as ads,
// or fold them away. A hub can now say that an account counts only after a
// while and with something to show for it:
//
//   standing: { space: 'outpost', days: 60, posts: 3 }
//
// How old an account is cannot be read from its posts, since the writer
// dates them. Somebody trusted has to have seen it: a moderator's device,
// on any page of the hub, looks at who posts in the space (about once an hour)
// and says of those it does not know yet that they have been seen, a NIP-32
// label (kind 1985, namespace wjs/standing, `seen`) naming up to a hundred
// people. The days are counted from the earliest such label by any of the
// space's moderators; the posts are those in the space that are not deleted.
// The space's moderators always count. Reports by others are not lost: the
// moderators see them.
//
// A ban is a moderator's label too (namespace wjs/ban: `banned`, or `lifted`
// to take it back) on a person, for each space of the hub they moderate; the
// newest one by any present moderator decides. What someone banned writes
// there is not shown to others, and their likes and reports count for nothing.
// It is the hub's view: relays keep what they are given, and another hub on
// the same space has its own moderators.
import { isHex64, KINDS, now, OPEN_SMALL, open, sign } from './events.js';
import { readBack } from './paging.js';
import { keyTag } from './sealed.js';
import { isModerator, moderatorsOf, spaceReadKey } from './spaces.js';
import { store } from './util.js';

export const STANDING_NAMESPACE = 'wjs/standing';
export const BAN_NAMESPACE = 'wjs/ban';

const DAY = 86_400;
const BATCH = 100; // people in one `seen` label
const LOOK_EVERY = 3600; // seconds between two looks of a moderator's device at who posts
const LOOK_BACK = 3600; // seconds a look overlaps the one before
const PAGES = 20; // of 500 entries, that a look reads at most, a relay
const POSTS_AGAIN = 600_000; // ms after which someone's posts are counted again, when there were too few
const AUTHORS = 10; // people asked about in one go
const AHEAD = 600; // seconds a label may be dated after this device's clock
const MANY = 50; // labels of one kind from which on a relay may be holding older ones back
const OLDER_PAGES = 50; // of 500, that are read then

/**
 * The hub's rule, cleaned: null when there is none (then everyone counts).
 * @param {any} rule  the distribution's `standing`
 * @param {(id: string) => any} spaceById
 */
export function standingRule(rule, spaceById) {
  if (!rule || typeof rule !== 'object') return null;
  const space = spaceById(String(rule.space || ''));
  const days = Math.max(0, Math.min(3650, Number.parseInt(rule.days, 10) || 0));
  const posts = Math.max(0, Math.min(100, Number.parseInt(rule.posts, 10) || 0));
  return space && (days || posts) ? { space, days, posts } : null;
}

const labelTags = (namespace, value) => [
  ['L', namespace],
  ['l', value, namespace],
];
/** What moderators said, a filter each: a relay answers each with so many events at most. */
const labelsBy = (authors) => [BAN_NAMESPACE, STANDING_NAMESPACE].map((ns) => ({ kinds: [KINDS.LABEL], authors, '#L': [ns] }));

/** Does an opened entry of a feed say anything: not deleted, some text or a photo? An empty one is no post (0.38.3). */
export const isPost = (v) =>
  Boolean(
    v &&
      typeof v === 'object' &&
      !v.del &&
      (String(v.text || '').trim() || (Array.isArray(v.media) && v.media.some((m) => m && typeof m.url === 'string' && isHex64(String(m.sha256))))),
  );

export class Standing {
  /**
   * @param {{ db: any, pool: any, sync: any }} net  the whole network (every relay)
   * @param {{ spaces: any, identity: () => { pk: string, sk: string }, rule?: ReturnType<typeof standingRule>, every?: number }} options
   *   spaces: the hub's (shared/spaces.js Spaces), whose newest definitions name the moderators of owned ones
   */
  constructor(net, { spaces, identity, rule = null, every = LOOK_EVERY }) {
    this.net = net;
    this.spaces = spaces;
    this.identity = identity;
    this.rule = rule;
    this.every = every;
    this.mods = new Set(); // everyone who moderates one of the hub's spaces now
    this.seen = new Map(); // pk -> Map(moderator -> the earliest time they saw them)
    this.bans = new Map(); // `<space address>|<pk>` -> Map(moderator -> { banned, at, id })
    this.posts = new Map(); // pk -> { n, at: ms }: how many posts of theirs in the rule's space count, up to what the rule asks
    this.asking = new Map(); // pk -> promise
    this.listeners = new Set();
    this.subs = [];
    this.key = '';
    this.version = 0;
  }

  /** `needed`: the page serves a space. Else only a moderator's device has anything to do here. */
  async start(needed = true) {
    if (this.on || !this.spaces?.spaces?.length) return this;
    this.on = true;
    this.needed = needed;
    this.offSpaces = this.spaces.onChange?.(() => this.follow().catch(() => {}));
    await this.follow();
    return this;
  }

  stop() {
    this.stopped = true;
    this.offStore?.();
    this.offSpaces?.();
    for (const s of this.subs) s.close();
    this.subs = [];
    clearTimeout(this.timer);
    clearTimeout(this.wanting);
    clearInterval(this.looking);
    this.listeners.clear();
  }

  /** Another identity on this page: a moderator's device begins to look, anyone else's stops. */
  again() {
    if (!this.on || this.stopped) return;
    clearInterval(this.looking);
    this.looking = null;
    this.follow().catch(() => {});
    if (this.heard) this.lookAfter();
    this.changed();
  }

  live(space) {
    return (space && this.spaces.get?.(space.id)) || space;
  }

  /** The hub's spaces `pk` moderates, as they are now. */
  moderated(pk) {
    return this.spaces.spaces.map((s) => this.live(s)).filter((s) => isModerator(s, pk));
  }

  /** Listen, then read, then ask the relays: what the moderators said, and nobody else. Again when an owned space names others. */
  async follow() {
    if (this.stopped) return;
    if (!this.needed && !this.moderated(this.identity().pk).length) return;
    const byNetwork = new Map();
    for (const s of this.spaces.spaces) {
      const n = s.network || 'hub';
      if (!byNetwork.has(n)) byNetwork.set(n, new Set());
      for (const pk of moderatorsOf(this.live(s))) byNetwork.get(n).add(pk);
    }
    const nets = [...byNetwork].filter(([, mods]) => mods.size).map(([n, mods]) => [n, [...mods].sort()]);
    const key = JSON.stringify(nets);
    if (key === this.key) return;
    this.key = key;
    this.mods = new Set(nets.flatMap(([, mods]) => mods));
    this.offStore ||= this.net.db.subscribe((ev) => this.receive(ev));
    if (this.mods.size) for (const ev of await this.net.db.query(labelsBy([...this.mods]))) this.receive(ev);
    if (this.stopped || key !== this.key) return;
    for (const s of this.subs) s.close();
    this.subs = nets.map(([network, authors]) => {
      const arriving = [];
      const answered = (url) =>
        Promise.all(arriving)
          .then(() => this.older(url, network, authors))
          .catch(() => {}) // the relay went away: asked again on the next page
          .then(() => {
            if (network !== (this.rule?.space.network || 'hub')) return;
            this.heard = true;
            this.lookAfter();
          });
      const { pool } = this.net;
      return pool.subscribe(labelsBy(authors), {
        network,
        onevent: (ev) => void arriving.push(Promise.resolve(this.net.db.put(ev, network)).catch(() => {})),
        ...(pool.answers ? { onanswer: answered } : { oneose: answered }),
      });
    });
    this.changed();
  }

  /**
   * A relay answers one question with its newest few hundred events and does not say that there are more: on a device
   * that has just come, the oldest bans would be missing, and the day someone was first seen. So where there are many
   * labels each relay is asked for the older ones, page by page; once a day, back to the last time.
   */
  async older(url, network, authors) {
    const { db, pool } = this.net;
    if (!url || !pool.fetchFrom) return;
    for (const filter of labelsBy(authors)) {
      if ((await db.query([filter])).length < MANY) continue;
      const key = `labels:${url}|${filter['#L'][0]}|${authors.map((pk) => pk.slice(0, 8)).join('')}`;
      const last = Number(await db.getMeta?.(key)) || 0;
      const started = now();
      if (started - last < DAY) continue;
      // (rejects when the relay stops answering on the way: nothing is written down then, and the next page asks again)
      await readBack(pool, url, filter, {
        pages: OLDER_PAGES,
        back: last ? last - DAY : 0,
        stopped: () => Boolean(this.stopped),
        onpage: (events) => Promise.all(events.map((ev) => Promise.resolve(db.put(ev, network)).catch(() => {}))),
      });
      if (!this.stopped) await db.setMeta?.(key, started);
    }
  }

  receive(ev) {
    if (ev?.kind !== KINDS.LABEL || !this.mods.has(ev.pubkey) || ev.created_at > now() + AHEAD) return;
    const l = ev.tags.find((t) => t[0] === 'l' && (t[2] === STANDING_NAMESPACE || t[2] === BAN_NAMESPACE));
    if (!l) return;
    const people = ev.tags.filter((t) => t[0] === 'p' && isHex64(t[1])).map((t) => t[1]);
    const places = ev.tags.filter((t) => t[0] === 'a').map((t) => t[1]);
    if (l[2] === STANDING_NAMESPACE) {
      if (l[1] !== 'seen' || !this.rule || !places.includes(this.rule.space.address)) return;
      for (const pk of people) {
        if (!this.seen.has(pk)) this.seen.set(pk, new Map());
        const by = this.seen.get(pk);
        if (!by.has(ev.pubkey) || by.get(ev.pubkey) > ev.created_at) by.set(ev.pubkey, ev.created_at);
      }
    } else {
      if (l[1] !== 'banned' && l[1] !== 'lifted') return;
      for (const pk of people)
        for (const a of places) {
          const key = `${a}|${pk}`;
          if (!this.bans.has(key)) this.bans.set(key, new Map());
          const cur = this.bans.get(key).get(ev.pubkey);
          if (cur && (cur.at > ev.created_at || (cur.at === ev.created_at && cur.id <= ev.id))) continue;
          this.bans.get(key).set(ev.pubkey, { banned: l[1] === 'banned', at: ev.created_at, id: ev.id });
        }
    }
    this.changed();
  }

  changed() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.version++;
      for (const fn of this.listeners) fn();
    }, 40);
    this.timer.unref?.();
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // ---- bans ----

  /** The newest decision on someone in a space by those who moderate it now: { banned, at, by }, or null. */
  decision(pk, space) {
    const s = this.live(space);
    if (!s) return null;
    let best = null;
    for (const [by, d] of this.bans.get(`${s.address}|${pk}`) || [])
      if (isModerator(s, by) && (!best || d.at > best.at || (d.at === best.at && d.id < best.id))) best = { ...d, by };
    return best;
  }

  /** Is someone banned from a space? A moderator of it never is. */
  banned(pk, space) {
    return Boolean(space && !isModerator(this.live(space), pk) && this.decision(pk, space)?.banned);
  }

  /** Everyone banned from a space, the latest first: [{ pk, at, by }]. */
  bannedFrom(space) {
    const prefix = `${space.address}|`;
    return [...this.bans.keys()]
      .filter((k) => k.startsWith(prefix))
      .map((k) => k.slice(prefix.length))
      .filter((pk) => this.banned(pk, space))
      .map((pk) => ({ pk, ...this.decision(pk, space) }))
      .sort((a, b) => b.at - a.at);
  }

  /** A moderator bans someone from every space of the hub they moderate, or lifts it (`on` false). */
  async ban(pk, on = true) {
    const me = this.identity();
    const spaces = this.moderated(me.pk);
    if (!spaces.length || !isHex64(pk)) throw new Error('only a moderator');
    const after = Math.max(0, ...spaces.map((s) => this.decision(pk, s)?.at || 0)); // dated after what it answers
    for (const network of new Set(spaces.map((s) => s.network || 'hub'))) {
      const here = spaces.filter((s) => (s.network || 'hub') === network);
      const tags = [...labelTags(BAN_NAMESPACE, on ? 'banned' : 'lifted'), ['p', pk], ...here.map((s) => ['a', s.address])];
      await this.net.sync.publish(sign({ kind: KINDS.LABEL, created_at: Math.max(now(), after + 1), tags, content: '' }, me.sk), { network });
    }
  }

  // ---- who counts ----

  /** When a moderator first saw this account post, in seconds; 0 when none has yet. */
  since(pk) {
    let first = 0;
    for (const [by, at] of this.seen.get(pk) || []) if (isModerator(this.live(this.rule?.space), by) && (!first || at < first)) first = at;
    return first;
  }

  oldEnough(pk) {
    if (!this.rule?.days) return true;
    const since = this.since(pk);
    return Boolean(since) && now() >= since + this.rule.days * DAY;
  }

  /**
   * Do this account's likes and reports count? Without a rule everyone's do, but for those banned from `space`. Not
   * known yet is no: their posts are looked for, and the listeners told when they are there.
   */
  counts(pk, space = this.rule?.space) {
    if (this.banned(pk, space)) return false;
    if (!this.rule || isModerator(this.live(this.rule.space), pk) || isModerator(this.live(space), pk)) return true;
    if (this.banned(pk, this.rule.space) || !this.oldEnough(pk)) return false;
    if (!this.rule.posts) return true;
    const have = this.posts.get(pk);
    if (!this.known(pk)) this.want(pk);
    return (have?.n || 0) >= this.rule.posts;
  }

  /** Asked about while a page is drawn, often many at once: looked for together a moment later. */
  want(pk) {
    this.wanted ||= new Set();
    this.wanted.add(pk);
    if (this.wanting) return;
    this.wanting = setTimeout(() => {
      this.wanting = null;
      const pks = [...this.wanted];
      this.wanted.clear();
      if (!this.stopped) this.settle(pks).catch(() => {});
    }, 20);
    this.wanting.unref?.();
  }

  known(pk) {
    const have = this.posts.get(pk);
    return Boolean(have && (have.n >= this.rule.posts || Date.now() - have.at < POSTS_AGAIN));
  }

  /** Where someone stands, for a screen: { counts, days, need, since, from, posts }; from: when the days are over (0: not seen yet). */
  status(pk) {
    if (!this.rule) return null;
    const { days, posts: need, space } = this.rule;
    const counts = this.counts(pk);
    if (need && !this.known(pk)) this.want(pk);
    const since = this.since(pk);
    return { counts, days, need, space, since, from: since ? since + days * DAY : 0, posts: this.posts.get(pk)?.n ?? null };
  }

  /** Resolves once it is known whether these accounts count (so `counts` can be asked about many at once). */
  async settle(pks) {
    if (!this.rule?.posts) return;
    const ask = [...new Set(pks)].filter((pk) => !this.known(pk));
    const waiting = ask.map((pk) => this.asking.get(pk)).filter(Boolean);
    const fresh = ask.filter((pk) => !this.asking.has(pk));
    let before = Promise.resolve(); // one question after the other, however many people there are to ask about
    for (let i = 0; i < fresh.length; i += AUTHORS) {
      const some = fresh.slice(i, i + AUTHORS);
      const p = before.then(() => (this.stopped ? undefined : this.countPosts(some))).finally(() => some.map((pk) => this.asking.delete(pk)));
      before = p.catch(() => {});
      for (const pk of some) this.asking.set(pk, p);
      waiting.push(p);
    }
    await Promise.all(waiting);
  }

  async countPosts(pks) {
    const { space, posts: need } = this.rule;
    const network = space.network || 'hub';
    const { k, kid } = spaceReadKey(space);
    const filters = pks.map((pk) => ({ kinds: [KINDS.FEED_ENTRY], authors: [pk], '#a': [space.address], limit: need * 5 + 20 }));
    const all = [...(await this.net.db.query(filters, network)), ...(await this.net.pool.fetch(filters, { network }).catch(() => []))];
    const newest = new Map(); // the newest version of each entry
    for (const ev of all) {
      const d = ev.tags.find((t) => t[0] === 'd')?.[1];
      if (!d || keyTag(ev) !== kid) continue; // sealed to friends or a circle: nothing the community could see
      const key = `${ev.pubkey}:${d}`;
      const cur = newest.get(key);
      if (!cur || ev.created_at > cur.created_at || (ev.created_at === cur.created_at && ev.id < cur.id)) newest.set(key, ev);
    }
    const count = new Map(pks.map((pk) => [pk, 0]));
    for (const ev of newest.values()) {
      if (count.get(ev.pubkey) >= need) continue;
      const value = await open(k, ev.content, { max: OPEN_SMALL }).catch(() => null);
      if (isPost(value)) count.set(ev.pubkey, count.get(ev.pubkey) + 1);
    }
    let news = false;
    for (const [pk, n] of count) {
      news ||= this.posts.get(pk)?.n !== n;
      this.posts.set(pk, { n, at: Date.now() });
    }
    if (news) this.changed();
  }

  // ---- a moderator's device sees who posts ----

  /** The relays have said what is known: a moderator's device looks now, and again while its page stays open. */
  lookAfter() {
    if (this.looking || this.stopped || !this.rule?.days || !isModerator(this.live(this.rule.space), this.identity().pk)) return;
    this.look().catch(() => {});
    this.looking = setInterval(() => this.look().catch(() => {}), this.every * 1000);
    this.looking.unref?.();
  }

  /**
   * Who has posted in the rule's space and has not been seen by a moderator: said, once. Resolves with how many were
   * new. Each relay is read back to where the last look ended; where there was more than a look reads, the next one goes
   * on from there (until 0.38.3 it did not: whoever posted while someone flooded the space was never seen). A post
   * counts when it can be read: an account that posts rubbish nobody sees does not grow old by it.
   */
  async look() {
    const me = this.identity();
    const space = this.live(this.rule.space);
    const network = this.rule.space.network || 'hub';
    const key = `wjs.standing.${me.pk.slice(0, 16)}`;
    const kept = store.get(key, null);
    const state = kept && typeof kept === 'object' ? kept : { at: 0, relays: {} }; // (a number until 0.38.3)
    if (now() - (Number(state.at) || 0) < this.every) return 0;
    const started = now();
    const { k, kid } = spaceReadKey(space);
    const fresh = new Set();
    const onpage = async (events) => {
      for (const ev of events) {
        if (fresh.has(ev.pubkey) || this.since(ev.pubkey) || isModerator(space, ev.pubkey) || keyTag(ev) !== kid) continue;
        if (isPost(await open(k, ev.content, { max: OPEN_SMALL }).catch(() => null))) fresh.add(ev.pubkey);
      }
    };
    const pool = this.net.pool.scope ? this.net.pool.scope(network) : this.net.pool;
    const filter = { kinds: [KINDS.FEED_ENTRY], '#a': [space.address] };
    const options = { pages: PAGES, onpage, stopped: () => Boolean(this.stopped) };
    const relays = {};
    await Promise.all(
      (pool.openUrls?.() || pool.urls || []).map(async (url) => {
        const was = state.relays?.[url] || { last: 0, rest: 0, back: 0 }; // rest: where a look before this one was cut off, to go on back to `back`
        const back = was.last ? was.last - LOOK_BACK : 0;
        try {
          const left = await readBack(pool, url, filter, { ...options, back });
          if (left) relays[url] = { last: started, rest: left, back: was.rest ? was.back : back };
          else relays[url] = { last: started, back: was.back, rest: was.rest ? await readBack(pool, url, filter, { ...options, until: was.rest, back: was.back }) : 0 };
        } catch {
          relays[url] = was; // it did not answer: the next look reads the same
        }
      }),
    );
    if (this.stopped || !Object.keys(relays).length || Object.values(relays).every((x) => x.last !== started)) return 0; // nobody answered
    const people = [...fresh];
    for (let i = 0; i < people.length; i += BATCH) {
      const tags = [...labelTags(STANDING_NAMESPACE, 'seen'), ['a', space.address], ...people.slice(i, i + BATCH).map((pk) => ['p', pk])];
      await this.net.sync.publish(sign({ kind: KINDS.LABEL, created_at: now(), tags, content: '' }, me.sk), { network });
    }
    store.set(key, { at: started, relays: { ...state.relays, ...relays } });
    return people.length;
  }
}
