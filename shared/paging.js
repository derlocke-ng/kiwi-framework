// Reading a relay further back. A relay answers a question with its newest few
// hundred events and does not say that there are more, so whoever writes five
// hundred events of a kind hides everything of that kind that came before.
// Where that matters (a list a person scrolls through, the reports on a post,
// what moderators said) the older ones are asked for page by page:
//
// - each relay by itself. Merged answers hide each other's gaps: one relay's
//   page may end last week, another's an hour ago.
// - from the oldest event the relay handed over, whatever becomes of it on the
//   screen. Going by the oldest one shown, a page of nothing but events of
//   someone who is blocked was asked for again and again, or ended the list.
// - stepping over a second in which more was written than a page holds: asked
//   again, the relay would answer with the same page for good.
// - taking only the relay's own word for "that is all" (`strict`): a relay that
//   is slow or refuses the question has not said that there is nothing.
import { matchFilters } from './nostr.mjs';

/** Fewer events than this in an answer, and fewer than asked for: the relay has no more (every relay hands over that many at once). */
export const FULL = 50;
/** The most events asked for at once. */
export const PAGE_MAX = 500;

const openUrls = (pool) => (pool.openUrls ? pool.openUrls() : pool.urls || []);

/**
 * One page of what a relay holds for a filter, from `until` back.
 * @returns {Promise<{ events: any[], until: number, done: boolean }>}  until: where the next page begins
 */
async function page(pool, url, filter, limit, until, ms) {
  const answer = await pool.fetchFrom(url, [{ ...filter, limit, ...(until ? { until } : {}) }], { ms, strict: true });
  // (a relay that does not know `until` answers with its newest again: nothing in that is older)
  const events = answer.filter((ev) => matchFilters([filter], ev) && (!until || ev.created_at <= until));
  if (events.length < Math.min(limit, FULL)) return { events, until: 0, done: true };
  let oldest = Number.POSITIVE_INFINITY;
  for (const ev of events) oldest = Math.min(oldest, ev.created_at);
  if (until && oldest >= until) {
    if (limit < PAGE_MAX) return page(pool, url, filter, PAGE_MAX, until, ms);
    oldest = until - 1;
  }
  return { events, until: oldest, done: oldest <= 0 };
}

/**
 * Everything one relay holds for a filter, from the newest (or `until`) back to `back`, at most `pages` pages;
 * `onpage(events)` gets each. Rejects when the relay does not answer.
 * @param {any} pool
 * @param {string} url
 * @param {any} filter
 * @param {{ onpage: (events: any[]) => any, pages?: number, limit?: number, until?: number, back?: number, ms?: number, stopped?: () => boolean }} options
 * @returns {Promise<number>}  0 when it was read to the end; else where the rest begins (`until`)
 */
export async function readBack(pool, url, filter, { onpage, pages = 10, limit = PAGE_MAX, until = 0, back = 0, ms = 8000, stopped = () => false }) {
  let at = until;
  for (let i = 0; i < pages; i++) {
    const got = await page(pool, url, filter, limit, at, ms);
    if (stopped()) return at || 1;
    await onpage(got.events);
    if (got.done || got.until < back) return 0;
    at = got.until;
  }
  return at;
}

/**
 * The same from every relay that is connected now; one that does not answer is left out.
 * @returns {Promise<{ events: any[], whole: boolean }>}  whole: every one of them (one at least) was read to the end
 */
export async function readAll(pool, filter, { pages = 10, limit = PAGE_MAX, back = 0, ms = 8000, stopped = () => false } = {}) {
  const events = new Map();
  const urls = openUrls(pool);
  const rest = await Promise.all(
    urls.map((url) => readBack(pool, url, filter, { onpage: (list) => list.forEach((ev) => events.set(ev.id, ev)), pages, limit, back, ms, stopped }).catch(() => -1)),
  );
  return { events: [...events.values()], whole: rest.length > 0 && rest.every((r) => r === 0) };
}

/** A list a person scrolls through: the next page from every relay, each from where it was. */
export class Pages {
  /**
   * @param {any} pool
   * @param {any[]} filters  each read by itself
   * @param {{ ms?: number }} [options]
   */
  constructor(pool, filters, { ms = 6000 } = {}) {
    this.pool = pool;
    this.filters = filters;
    this.ms = ms;
    this.asking = null; // the page under way
    this.relays = new Map(); // url -> [{ until, done, failed }], one for each filter
  }

  at(url) {
    if (!this.relays.has(url))
      this.relays.set(
        url,
        this.filters.map(() => ({ until: 0, done: false, failed: 0 })),
      );
    return this.relays.get(url);
  }

  /** Has every relay connected now (one at least) said that there is no more? */
  get done() {
    const urls = openUrls(this.pool);
    return urls.length > 0 && urls.every((url) => this.at(url).every((c) => c.done));
  }

  /** The date down to which all of them have been read (one that has stopped answering aside): older events may be missing here. */
  get covered() {
    let at = 0;
    for (const url of openUrls(this.pool)) for (const c of this.at(url)) if (!c.done && c.failed < 2) at = Math.max(at, c.until || Number.POSITIVE_INFINITY);
    return at;
  }

  /**
   * One page more, `limit` events from each relay, which `onpage(events)` gets. A relay that does not answer is asked
   * for the same page the next time. One page at a time: asked again meanwhile, it is the one under way. Resolves with
   * whether any of them answered.
   * @param {number} limit
   * @param {(events: any[]) => any} onpage
   */
  next(limit, onpage) {
    this.asking ||= this.ask(limit, onpage).finally(() => {
      this.asking = null;
    });
    return this.asking;
  }

  async ask(limit, onpage) {
    let answered = false;
    const ask = async (url, filter, cursor) => {
      try {
        const got = await page(this.pool, url, filter, Math.min(PAGE_MAX, limit), cursor.until, this.ms);
        cursor.until = got.until;
        cursor.done = got.done;
        cursor.failed = 0;
        answered = true;
        await onpage(got.events);
      } catch {
        cursor.failed++; // it did not answer: this page again, the next time
      }
    };
    await Promise.all(openUrls(this.pool).flatMap((url) => this.at(url).map((c, i) => (c.done ? null : ask(url, this.filters[i], c)))));
    return answered;
  }
}
