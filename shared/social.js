// What people do with the posts a page shows (the feed's entries, the
// market's listings): likes (NIP-25, `k` naming the posts' kind), comments
// (kind 30822, sealed with the post's key) and reports (NIP-56). A page tells
// it which posts it shows (`watch`); it reads what the device holds, then
// asks the relays, for those posts only, and follows them live. A report by
// one of the space's moderators folds a post away by itself.
//
// Marks: a post can be for adults (18+) or an ad. Its writer says so inside
// the seal; when they did not, people report it as such (a NIP-56 report
// carrying a NIP-32 `l` tag in the namespace wjs/mark) and two such reports
// mark it, or a moderator of the space marks it (kind 1985 in the same
// namespace: adult, ad, or none for "fine as it is"). A moderator's mark is a
// review: the newest one decides the mark, and the reports before it no
// longer count, so a moderator can also lift a fold that reports caused. What
// a mark does is the page's: the feed shows a marked post to people with an
// account only.
//
// Whose reports mark and fold is the hub's to say (shared/standing.js, 0.38):
// accounts a moderator has long seen and that have posted, not whatever key
// was made a minute ago. The moderators see everyone's (`pending`).
//
// A relay hands over its newest few hundred events for a question. So what
// decides is asked for by itself (0.38.3): what the moderators said apart from
// everyone's reports, those apart from likes and comments, and further back
// where there is much. Until then five hundred events by throwaway keys hid a
// moderator's mark or report from everyone who opened the page.
import { addressOf, KINDS, now, sign, supersedes } from './events.js';
import { FULL, readBack } from './paging.js';
import { isModerator, moderatorsOf, spaceTag } from './spaces.js';

const KINDS_SOCIAL = [KINDS.REACTION, KINDS.REPORT, KINDS.FEED_COMMENT, KINDS.LABEL];
const CHUNK = 100;
const GATHER = 20; // ms: a page's cards ask one by one, in one go; they are asked about together
const READ_WAIT = 3000; // ms an entry waits for the slower relays' answers about its marks once one has answered (or none is there)
const LIVE = 4; // questions kept open, each for the posts of a page; more become one that hears only what is new
const BACK_PAGES = 6; // of 500, how far back reports, likes and comments are read where there are many
const MODERATOR_PAGES = 20;
const AHEAD = 600; // s: a date further ahead than clocks differ is no date (it would outlast every review)
const REVIEW_AHEAD = 1200; // for a moderator's word, which is dated after what it answers
const COLLAPSE_REPORTS = 3;
const MARK_REPORTS = 2;

/** What a post can be marked as; 'none' in a moderator's mark means "fine as it is". */
export const MARKS = ['adult', 'ad'];
/** The NIP-32 namespace of marks. */
export const MARK_NAMESPACE = 'wjs/mark';

/** The mark an event carries ('adult', 'ad', 'none'), or null. */
export function markOf(ev) {
  const l = ev?.tags?.find((t) => t[0] === 'l' && t[2] === MARK_NAMESPACE)?.[1];
  return MARKS.includes(l) || l === 'none' ? l : null;
}

/** The tags that make a report or a label event a mark (NIP-32). */
export const markTags = (mark) => [
  ['L', MARK_NAMESPACE],
  ['l', mark, MARK_NAMESPACE],
];

const newer = (x, y) => !y || x.at > y.at || (x.at === y.at && x.id < y.id);

export class Social {
  /**
   * @param {{ db: any, pool: any }} net  the feed's content network
   * @param {{ pk: string }} identity
   * @param {{ space?: any, kind?: number, standing?: any }} [options]  space: its moderators' reports count as enough on their own (the
   *   space, or a function that gives it as it is now: an owned space's newest definition names its moderators, and one
   *   it no longer names moderates nothing from then on, 0.35); kind: the posts' kind, which a like names in its `k`
   *   tag (the feed's entries by default); standing: whose reports count, and who is banned (everyone's do without it)
   */
  constructor(net, identity, { space = null, kind = KINDS.FEED_ENTRY, standing = null } = {}) {
    this.standing = standing;
    this.net = net;
    this.pk = identity.pk;
    this.identity = identity;
    this.liveSpace = typeof space === 'function' ? space : () => space;
    this.kind = kind;
    this.addresses = new Set();
    this.likes = new Map(); // entry address -> Map(pk -> { on, at, id })
    this.reports = new Map(); // entry address -> Map(pk -> at): reports that fold
    this.markReports = new Map(); // entry address -> Map(pk -> { mark, at, id }): reports that ask for a mark, the newest per person
    this.marks = new Map(); // entry address -> Map(pk -> { mark, at, id }): kind 1985 marks, the newest per person (only moderators' count)
    this.comments = new Map(); // entry address -> Map(comment address -> event)
    this.read = new Set(); // entry addresses whose likes, reports and marks this device holds have been read
    this.subs = []; // { close, list, done }: an open question about the posts in `list`
    this.waiting = new Set(); // entry addresses to ask about in a moment
    this.moderators = ''; // whose word was asked for
    this.listeners = new Set();
    this.timer = null;
    this.version = 0;
  }

  /** The space as it is now (its moderators read at every decision, never kept). */
  get space() {
    return this.liveSpace();
  }

  start() {
    this.offStore = this.net.db.subscribe((ev) => this.receive(ev)); // anything stored from now on: the relays' and this device's own
    this.offStanding = this.standing?.onChange(() => {
      this.moderatorsChanged();
      this.changed();
    });
    return this;
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.gathering);
    this.offStore?.();
    this.offStanding?.();
    for (const s of this.subs) s.close();
    this.subs = [];
    clearTimeout(this.timer);
    this.listeners.clear();
  }

  /** Follow these entries' likes, comments and reports (those not followed yet). */
  watch(addresses) {
    for (const a of addresses) {
      if (!a || this.addresses.has(a)) continue;
      this.addresses.add(a);
      this.waiting.add(a);
    }
    if (!this.waiting.size || this.gathering) return;
    this.gathering = setTimeout(() => {
      this.gathering = null;
      const fresh = [...this.waiting];
      this.waiting.clear();
      for (let i = 0; i < fresh.length; i += CHUNK) this.load(fresh.slice(i, i + CHUNK)).catch(() => {});
    }, GATHER);
  }

  /** Who moderates the space now, as a question names them. */
  authority() {
    return this.space ? [...new Set(moderatorsOf(this.space))].sort() : [];
  }

  /** What is asked about posts: each by itself, so that much of one hides nothing of another. */
  questions(list, moderators = this.authority()) {
    return [
      ...(moderators.length ? [{ kinds: [KINDS.LABEL, KINDS.REPORT], authors: moderators, '#a': list }] : []),
      { kinds: [KINDS.REPORT], '#a': list },
      { kinds: [KINDS.REACTION], '#a': list },
      { kinds: [KINDS.FEED_COMMENT], '#a': list },
    ];
  }

  /** An owned space's newest definition may name others: what they said about the posts here was not asked for. */
  moderatorsChanged() {
    const next = this.authority();
    if (next.join() === this.moderators || !this.moderators) return;
    this.moderators = next.join();
    const list = [...this.addresses].filter((a) => !this.waiting.has(a));
    for (let i = 0; i < list.length; i += CHUNK) this.load(list.slice(i, i + CHUNK)).catch(() => {});
  }

  async load(list) {
    const moderators = this.authority();
    this.moderators ||= moderators.join();
    const filters = this.questions(list, moderators);
    for (const ev of await this.net.db.query(filters)) this.receive(ev);
    if (this.stopped) return;
    // read once every relay has answered (and what they sent is stored, so received): a mark made while this device was
    // away is known before the entry shows. A slower one is not waited for longer than READ_WAIT once another has
    // answered; where none has, only a page that is offline goes on: a question that a relay refused, or has not come
    // to, is no answer, and an entry marked 18+ was shown to everyone then (until 0.38.3)
    const { pool, db } = this.net;
    const sub = { list, done: false, close: () => {} };
    this.subs.push(sub);
    await new Promise((resolve) => {
      const answered = new Set();
      const arriving = [];
      const sent = new Map(filters.map((f) => [f, 0]));
      let waited = false;
      const settle = () => Promise.all(arriving).then(() => resolve());
      const t = setTimeout(() => {
        waited = true;
        if (answered.size || !pool.online) settle();
      }, READ_WAIT);
      const said = (url) => {
        if (sub.done) return; // (a relay that was away and is asked again)
        answered.add(url);
        // more than a relay hands over at once, perhaps: the older ones are asked for, and what can mark or fold a post
        // before it counts as read
        for (const f of filters) {
          if (!url || !pool.fetchFrom || sent.get(f) < FULL) continue;
          const older = readBack(pool, url, f, {
            pages: f.authors ? MODERATOR_PAGES : BACK_PAGES,
            stopped: () => Boolean(this.stopped),
            onpage: (events) => Promise.all(events.map((ev) => Promise.resolve(db.put(ev)).catch(() => {}))),
          }).catch(() => {}); // it went away: what it sent so far is here
          if (f.kinds.includes(KINDS.REPORT)) arriving.push(older);
        }
        const open = pool.openUrls?.() || [url];
        if (!waited && !open.every((u) => answered.has(u))) return;
        clearTimeout(t);
        settle();
      };
      const live = pool.subscribe(filters, {
        onevent: (ev) => {
          for (const f of filters) if (f.kinds.includes(ev.kind) && (!f.authors || f.authors.includes(ev.pubkey))) sent.set(f, sent.get(f) + 1);
          arriving.push(Promise.resolve(db.put(ev)).catch(() => {}));
        },
        ...(pool.answers ? { onanswer: said } : { oneose: said }),
      });
      sub.close = () => {
        live.close();
        clearTimeout(t);
        resolve();
      };
      if (this.stopped) sub.close();
    });
    sub.done = true;
    if (this.stopped) return;
    for (const a of list) this.read.add(a);
    this.gather();
    this.changed();
  }

  /**
   * A relay takes so many open questions from one page (some twenty) and refuses the rest. So the ones that have been
   * answered become one that hears what is new about all their posts.
   */
  gather() {
    const done = this.subs.filter((s) => s.done);
    if (done.length <= LIVE) return;
    const list = [...new Set(done.flatMap((s) => s.list))];
    const since = now() - 2 * AHEAD; // (what arrived while one closed and the other opened)
    const filters = [];
    for (let i = 0; i < list.length; i += CHUNK) filters.push({ kinds: KINDS_SOCIAL, '#a': list.slice(i, i + CHUNK), since });
    const live = this.net.pool.subscribe(filters, { onevent: (ev) => void Promise.resolve(this.net.db.put(ev)).catch(() => {}) });
    for (const s of done) s.close();
    this.subs = [...this.subs.filter((s) => !s.done), { list, done: true, close: () => live.close() }];
  }

  /**
   * Whether what this device holds about an entry (its marks above all) has been read: until then a screen shows
   * the entry folded, so an entry marked 18+ or as an ad never shows for a moment before its mark is known.
   */
  isRead(address) {
    return this.read.has(address);
  }

  /** The entry an event is about, when it is one this page follows. */
  target(ev) {
    return ev.tags.find((t) => t[0] === 'a' && this.addresses.has(t[1]))?.[1] || null;
  }

  receive(ev) {
    if (!KINDS_SOCIAL.includes(ev.kind)) return;
    if (ev.created_at > now() + AHEAD && (ev.created_at > now() + REVIEW_AHEAD || !isModerator(this.space, ev.pubkey))) return;
    const a = this.target(ev);
    if (!a) return;
    if (ev.kind === KINDS.REACTION) {
      if (!ev.tags.some((t) => t[0] === 'k' && t[1] === String(this.kind))) return;
      if (!this.likes.has(a)) this.likes.set(a, new Map());
      const cur = this.likes.get(a).get(ev.pubkey);
      if (cur && (cur.at > ev.created_at || (cur.at === ev.created_at && cur.id <= ev.id))) return;
      this.likes.get(a).set(ev.pubkey, { on: ev.content === '+', at: ev.created_at, id: ev.id });
    } else if (ev.kind === KINDS.REPORT || ev.kind === KINDS.LABEL) {
      const mark = markOf(ev);
      if (ev.kind === KINDS.LABEL || (mark && mark !== 'none')) {
        if (!mark) return;
        const map = ev.kind === KINDS.LABEL ? this.marks : this.markReports;
        if (!map.has(a)) map.set(a, new Map());
        const next = { mark, at: ev.created_at, id: ev.id };
        if (!newer(next, map.get(a).get(ev.pubkey))) return;
        map.get(a).set(ev.pubkey, next);
      } else {
        if (!this.reports.has(a)) this.reports.set(a, new Map());
        if (this.reports.get(a).has(ev.pubkey)) return;
        this.reports.get(a).set(ev.pubkey, ev.created_at);
      }
    } else {
      const ca = addressOf(ev);
      if (!this.comments.has(a)) this.comments.set(a, new Map());
      const cur = this.comments.get(a).get(ca);
      if (cur && (cur.id === ev.id || !supersedes(ev, cur))) return;
      this.comments.get(a).set(ca, ev);
    }
    this.changed();
  }

  changed() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.version++;
      for (const fn of this.listeners) fn();
    }, 40);
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * How many people like an entry (people I blocked left out).
   * @param {string} address
   * @param {(pk: string) => boolean} [isBlocked]
   */
  likeCount(address, isBlocked = () => false) {
    let n = 0;
    for (const [pk, l] of this.likes.get(address) || []) if (l.on && !isBlocked(pk)) n++;
    return n;
  }

  liked(address) {
    return Boolean(this.likes.get(address)?.get(this.pk)?.on);
  }

  /**
   * The comment events on an entry (the newest version of each), oldest first; people I blocked left out.
   * @param {string} address
   * @param {(pk: string) => boolean} [isBlocked]
   */
  commentEvents(address, isBlocked = () => false) {
    return [...(this.comments.get(address)?.values() || [])].filter((ev) => !isBlocked(ev.pubkey)).sort((x, y) => x.created_at - y.created_at || (x.id < y.id ? -1 : 1));
  }

  /** Did I report it (to fold it, or asking for a mark)? */
  reportedByMe(address) {
    return Boolean(this.reports.get(address)?.has(this.pk) || this.markReports.get(address)?.has(this.pk));
  }

  /**
   * The newest review of an entry by a moderator of the space: their newest mark, or a report of theirs
   * asking for one. Moderators count whoever blocked them: a mark is the space's, not one person's view.
   * @returns {{ mark: string, at: number, id: string } | null}
   */
  review(address) {
    let best = null;
    for (const map of [this.marks, this.markReports])
      for (const [pk, m] of map.get(address) || []) if (isModerator(this.space, pk) && newer(m, best)) best = m;
    return best;
  }

  /** Does what someone reports count here (shared/standing.js)? */
  counts(pk) {
    return !this.standing || this.standing.counts(pk, this.space);
  }

  /**
   * What an entry is marked as beyond what its writer set, and by whom: the newest review by a moderator
   * ('none' clears), else two reports asking for the same mark (18+ first), by people who count and whom I have not
   * blocked.
   * @param {string} address
   * @param {(pk: string) => boolean} [isBlocked]
   * @returns {{ mark: string, by: 'moderator' | 'reports' } | null}
   */
  marked(address, isBlocked = () => false) {
    const review = this.review(address);
    if (review) return review.mark === 'none' ? null : { mark: review.mark, by: 'moderator' };
    /** @type {Record<string, number>} */
    const count = { adult: 0, ad: 0 };
    for (const [pk, m] of this.markReports.get(address) || []) if (m.mark in count && !isBlocked(pk) && this.counts(pk)) count[m.mark]++;
    const mark = MARKS.find((x) => count[x] >= MARK_REPORTS);
    return mark ? { mark, by: 'reports' } : null;
  }

  /**
   * Why an entry is folded away, or null: a report by one of the space's moderators is enough on its own,
   * else three reports by people who count and whom I have not blocked (and my own), made after a moderator last
   * reviewed it. My own entries are never folded for me.
   * @param {{ pubkey: string, address: string }} entry
   * @param {(pk: string) => boolean} [isBlocked]
   */
  collapsed(entry, isBlocked = () => false) {
    if (entry.pubkey === this.pk) return null;
    const all = this.reports.get(entry.address);
    if (!all) return null;
    const since = this.review(entry.address)?.at ?? -1;
    let n = 0;
    for (const [pk, at] of all) {
      if (pk !== this.pk && isBlocked(pk)) continue;
      if (isModerator(this.space, pk)) return 'moderator';
      if (at > since && (pk === this.pk || this.counts(pk))) n++;
    }
    return n >= COLLAPSE_REPORTS ? 'reports' : null;
  }

  /**
   * For a moderator: how many reports on an entry wait for a review (made after a moderator last reviewed
   * it, by people who are not moderators, however new their account, but not by someone banned); none once a
   * moderator reported it.
   * @param {string} address
   */
  pending(address) {
    const reports = this.reports.get(address);
    if (reports && [...reports.keys()].some((pk) => isModerator(this.space, pk))) return 0;
    const since = this.review(address)?.at ?? -1;
    const heard = (pk) => !isModerator(this.space, pk) && !this.standing?.banned(pk, this.space);
    let n = 0;
    for (const [pk, at] of reports || []) if (at > since && heard(pk)) n++;
    for (const [pk, m] of this.markReports.get(address) || []) if (m.at > since && heard(pk)) n++;
    return n;
  }

  /** A moderator finds an entry fine: the reports on it so far no longer wait, fold or mark (the feed's own marks: FeedData.mark). */
  async settle(entry) {
    const { address, pubkey } = entry;
    const at = Math.max(now(), this.lastAt(address) + 1);
    const tags = [...markTags('none'), ['a', address], ['p', pubkey], ['k', String(this.kind)], spaceTag(this.space, null)];
    await this.net.sync.publish(sign({ kind: KINDS.LABEL, created_at: at, tags, content: '' }, this.identity.sk), { wait: 'one' });
  }

  /** The newest report or mark on an entry: a moderator's mark is stamped after it, so it reviews everything seen (nothing is kept that is dated far ahead). */
  lastAt(address) {
    let at = 0;
    for (const t of this.reports.get(address)?.values() || []) at = Math.max(at, t);
    for (const map of [this.markReports, this.marks]) for (const m of map.get(address)?.values() || []) at = Math.max(at, m.at);
    return at;
  }
}
