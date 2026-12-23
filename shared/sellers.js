// Who may sell on a market. A market mount may ask its sellers to have shown
// up in the community first: so many posts in a feed space (Armory: Outpost)
// that other people liked, each liked by so many of them. Or a moderator of
// the market's space approves them. Without a rule anyone may sell, as before.
//
//   mount: { …, sellers: { space: 'outpost', posts: 3, likes: 3 } }
//
// A moderator's approval is a NIP-32 label (kind 1985) in the namespace
// wjs/seller on the person (`p`), in the market's space (`a`): `approved`, or
// `revoked` to take it back; the newest one by any of the space's moderators
// counts. Posts count when they are sealed to the feed's space (not to
// friends) and not deleted; a like counts when it is the newest reaction of
// someone other than the writer whom the reader has not blocked. Everything
// is checked on the reader's device: a listing by someone who does not
// qualify is not shown to buyers, their moderators see it marked. On a hub
// that says who counts (shared/standing.js, 0.38) that holds for the seller
// and for each like: a few new keys no longer make their owner a seller.
import { KINDS, now, OPEN_SMALL, open } from './events.js';
import { FULL, readAll, readBack } from './paging.js';
import { keyTag } from './sealed.js';
import { isModerator, moderatorsOf, spaceReadKey } from './spaces.js';
import { isPost } from './standing.js';

export const SELLER_NAMESPACE = 'wjs/seller';
const RECHECK = 60_000; // a seller's posts and likes are looked at again after a minute
const AT_ONCE = 4; // sellers looked at at the same time
const CHUNK = 100; // posts whose likes are asked for at once
const LIKE_PAGES = 10; // of 500, that are read of them
const AHEAD = 1200; // s: a decision dated further ahead than that is none

/** The tags of a moderator's decision on a seller (NIP-32). */
export const sellerTags = (pk, decision) => [
  ['L', SELLER_NAMESPACE],
  ['l', decision, SELLER_NAMESPACE],
  ['p', pk],
];

/**
 * A market's rule for sellers, cleaned: null when there is none (anyone sells).
 * @param {any} rule  the mount's `sellers`
 * @param {(id: string) => any} spaceById
 */
export function sellerRule(rule, spaceById) {
  if (!rule || typeof rule !== 'object') return null;
  const posts = Math.max(0, Math.min(100, Number.parseInt(rule.posts, 10) || 0));
  const likes = Math.max(0, Math.min(100, Number.parseInt(rule.likes, 10) || 0));
  const feed = posts && rule.space ? spaceById(String(rule.space)) : null;
  return { posts: feed ? posts : 0, likes: feed ? likes : 0, feed };
}

export class Sellers {
  /**
   * @param {{ market: any, feed?: any }} nets  market: the market space's network (where approvals are); feed: the feed space's
   * @param {{ pk: string }} identity
   * @param {{ space: any, rule: ReturnType<typeof sellerRule>, isBlocked?: (pk: string) => boolean, standing?: any }} options
   */
  constructor(nets, identity, { space, rule, isBlocked = () => false, standing = null }) {
    this.standing = standing;
    this.market = nets.market;
    this.feed = nets.feed || null;
    this.pk = identity.pk;
    this.liveSpace = typeof space === 'function' ? space : () => space;
    this.rule = rule;
    this.isBlocked = isBlocked;
    // seller pk -> Map(author -> { decision, at, id }): every author's newest; which of them moderate is asked when it
    // is read, so one an owner's newer definition no longer names stops counting at once (0.35: until then the
    // moderators of the configuration decided, whatever the owner said since)
    this.decisions = new Map();
    this.counts = new Map(); // seller pk -> { posts: number, at: ms } posts that count, when it was looked at
    this.checking = new Map(); // seller pk -> promise
    this.running = 0;
    this.queue = []; // sellers waiting for their turn
    this.listeners = new Set();
    this.subs = [];
    this.version = 0;
  }

  /** The space as it is now: who moderates it is read at every decision (an owned space's newest definition names them). */
  get space() {
    return this.liveSpace();
  }

  /** Listen, then read, then ask the relays (the data layer's order): moderators' decisions on sellers in this space. */
  async start() {
    this.offStanding = this.standing?.onChange(() => {
      for (const c of this.counts.values()) c.at = 0; // whose likes count may be another answer now
      this.changed();
      this.follow().catch(() => {}); // an owned space's newest definition may name others
    });
    if (!this.rule || !this.space) return this;
    this.offStore = this.market.db.subscribe((ev) => this.receive(ev));
    await this.follow();
    this.changed();
    return this;
  }

  /**
   * What the space's moderators said about sellers, and nobody else: asked for together with everyone's labels, five
   * hundred of them by throwaway keys hid every approval (until 0.38.3).
   */
  async follow() {
    if (!this.rule || !this.space || this.stopped) return;
    const authors = [...new Set(moderatorsOf(this.space))].sort();
    if (authors.join() === this.moderators) return;
    this.moderators = authors.join();
    for (const s of this.subs) s.close();
    this.subs = [];
    if (!authors.length) return;
    const { db, pool } = this.market;
    const filter = { kinds: [KINDS.LABEL], authors, '#a': [this.space.address], '#L': [SELLER_NAMESPACE] };
    for (const ev of await db.query([filter])) this.receive(ev, false);
    if (this.stopped || authors.join() !== this.moderators) return;
    const older = (url) =>
      url && pool.fetchFrom
        ? readBack(pool, url, filter, { stopped: () => Boolean(this.stopped), onpage: (list) => Promise.all(list.map((ev) => Promise.resolve(db.put(ev)).catch(() => {}))) })
        : null;
    let got = 0;
    this.subs.push(
      pool.subscribe([filter], {
        onevent: (ev) => {
          got++;
          db.put(ev);
        },
        oneose: (url) => void (got >= FULL && older(url)?.catch(() => {})),
      }),
    );
  }

  stop() {
    this.stopped = true;
    this.offStore?.();
    this.offStanding?.();
    for (const s of this.subs) s.close();
    this.subs = [];
    this.listeners.clear();
  }

  receive(ev, notify = true) {
    if (ev.kind !== KINDS.LABEL || ev.created_at > now() + AHEAD) return;
    if (!ev.tags.some((t) => t[0] === 'a' && t[1] === this.space.address)) return;
    const decision = ev.tags.find((t) => t[0] === 'l' && t[2] === SELLER_NAMESPACE)?.[1];
    const pk = ev.tags.find((t) => t[0] === 'p')?.[1];
    if (!['approved', 'revoked'].includes(decision) || !pk) return;
    if (!this.decisions.has(pk)) this.decisions.set(pk, new Map());
    const byAuthor = this.decisions.get(pk);
    const cur = byAuthor.get(ev.pubkey);
    if (cur && (cur.at > ev.created_at || (cur.at === ev.created_at && cur.id <= ev.id))) return;
    byAuthor.set(ev.pubkey, { decision, at: ev.created_at, id: ev.id });
    if (notify) this.changed();
  }

  changed() {
    this.version++;
    for (const fn of this.listeners) fn();
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Is there a rule at all? Without one, everyone sells. */
  get ruled() {
    return Boolean(this.rule);
  }

  /**
   * When the newest decision of a moderator on someone was dated: the next one is dated after it, so
   * a revoke and an approval within one second do not tie (0.35 keeps decisions per author, and the seller's page read
   * the old single entry's `at`, which was then undefined: the market suite lost the approval one run in two).
   */
  lastAt(pk) {
    let at = 0;
    for (const [author, d] of this.decisions.get(pk) || []) if (isModerator(this.space, author)) at = Math.max(at, d.at);
    return at;
  }

  /** A moderator's newest decision on someone: 'approved', 'revoked' or null; only those who moderate the space now count. */
  decision(pk) {
    let best = null;
    for (const [author, d] of this.decisions.get(pk) || []) {
      if (!isModerator(this.space, author)) continue;
      if (!best || d.at > best.at || (d.at === best.at && d.id < best.id)) best = d;
    }
    return best?.decision || null;
  }

  /**
   * Where someone stands: may they sell, and why. `posts` is how many of their posts count (null while it is being
   * looked at). Asks for their posts and likes when it does not know, or knew a minute ago. `standing`, on a hub that
   * says who counts: where their account stands (shared/standing.js status).
   * @returns {{ ok: boolean | null, approved: boolean, revoked: boolean, posts: number | null, need: number, likes: number, banned?: boolean, standing?: any }}
   */
  status(pk) {
    const need = this.rule?.posts || 0;
    const likes = this.rule?.likes || 0;
    if (this.standing?.banned(pk, this.space)) return { ok: false, approved: false, revoked: false, posts: null, need, likes, banned: true };
    if (!this.rule) return { ok: true, approved: false, revoked: false, posts: null, need, likes };
    const decision = this.decision(pk);
    if (decision === 'approved') return { ok: true, approved: true, revoked: false, posts: this.counts.get(pk)?.posts ?? null, need, likes };
    const count = this.counts.get(pk);
    if (!count || Date.now() - count.at > RECHECK) this.check(pk);
    const revoked = decision === 'revoked';
    // a moderator who took the approval back has the last word over the posts
    if (revoked) return { ok: false, approved: false, revoked, posts: count?.posts ?? null, need, likes };
    if (!need) return { ok: false, approved: false, revoked, posts: null, need, likes };
    const standing = this.standing?.status(pk);
    const more = standing ? { standing } : {};
    if (!count) return { ok: null, approved: false, revoked, posts: null, need, likes, ...more };
    return { ok: count.posts >= need && (!standing || standing.counts), approved: false, revoked, posts: count.posts, need, likes, ...more };
  }

  /** Is it being looked at whether they may sell? */
  looking(pk) {
    return !this.counts.has(pk) && this.checking.has(pk);
  }

  /** Look at someone's posts in the feed space and the likes on them. */
  check(pk) {
    if (!this.feed || !this.rule?.feed || !this.rule.posts) return Promise.resolve(0);
    if (this.checking.has(pk)) return this.checking.get(pk);
    const p = this.turn(() => this.count(pk))
      .then((posts) => {
        this.counts.set(pk, { posts, at: Date.now() });
        this.changed();
        return posts;
      })
      .catch(() => 0)
      .finally(() => this.checking.delete(pk));
    this.checking.set(pk, p);
    return p;
  }

  /** A few at a time: a page of listings by as many sellers asks about them all at once. */
  async turn(fn) {
    if (this.running >= AT_ONCE) await new Promise((resolve) => this.queue.push(resolve));
    else this.running++;
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.running--;
    }
  }

  async count(pk) {
    const feed = this.rule.feed;
    const { k, kid } = spaceReadKey(feed);
    const entries = { kinds: [KINDS.FEED_ENTRY], authors: [pk], '#a': [feed.address] };
    const all = [...(await this.feed.db.query([entries])), ...(await this.feed.pool.fetch([entries]).catch(() => []))];
    // the newest version of each entry, sealed to the space, not deleted
    const newest = new Map();
    for (const ev of all) {
      const d = ev.tags.find((t) => t[0] === 'd')?.[1];
      if (!d || keyTag(ev) !== kid) continue;
      const cur = newest.get(d);
      if (!cur || ev.created_at > cur.created_at || (ev.created_at === cur.created_at && ev.id < cur.id)) newest.set(d, ev);
    }
    const addresses = [];
    for (const [d, ev] of newest) {
      try {
        const value = await open(k, ev.content, { max: OPEN_SMALL });
        if (isPost(value)) addresses.push(`${KINDS.FEED_ENTRY}:${pk}:${d}`);
      } catch {
        /* not sealed to the space after all */
      }
    }
    // the likes, for some of the posts at a time, until enough of them count
    let posts = 0;
    for (let i = 0; i < addresses.length && posts < this.rule.posts; i += CHUNK) posts += await this.liked(pk, addresses.slice(i, i + CHUNK));
    return posts;
  }

  /** How many of these posts have as many likes as the rule asks for. */
  async liked(pk, addresses) {
    const feed = this.rule.feed;
    const reactions = { kinds: [KINDS.REACTION], '#a': addresses };
    const { events } = await readAll(this.feed.pool, reactions, { pages: LIKE_PAGES, stopped: () => Boolean(this.stopped) });
    const likes = [...(await this.feed.db.query([reactions])), ...events];
    // the newest reaction of each person on each post
    const last = new Map();
    for (const ev of likes) {
      if (ev.pubkey === pk || this.isBlocked(ev.pubkey)) continue;
      const a = ev.tags.find((t) => t[0] === 'a' && addresses.includes(t[1]))?.[1];
      if (!a) continue;
      const key = `${a}|${ev.pubkey}`;
      const cur = last.get(key);
      if (!cur || ev.created_at > cur.created_at || (ev.created_at === cur.created_at && ev.id < cur.id)) last.set(key, ev);
    }
    const liked = [...last].filter(([, ev]) => ev.content === '+');
    // (the seller's own standing too: until 0.38.1 it was looked up a moment later, and somebody who may sell was shown
    // as somebody who may not until then). Of the others only those who are old enough: a post can have a thousand likes
    // by keys made for it
    const likers = [...new Set(liked.map(([, ev]) => ev.pubkey))];
    await this.standing?.settle([pk, ...likers.filter((x) => !this.standing.oldEnough || this.standing.oldEnough(x))]);
    const per = new Map();
    for (const [key, ev] of liked) if (!this.standing || this.standing.counts(ev.pubkey, feed)) per.set(key.split('|')[0], (per.get(key.split('|')[0]) || 0) + 1);
    return addresses.filter((a) => (per.get(a) || 0) >= this.rule.likes).length;
  }
}
