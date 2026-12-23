// Events for a feed, a market or a board, as React state: what this device
// already holds at once, then what the relays send, newest first. Replaceable
// and addressable events count once (the newest version). The events of people
// who are blocked, or banned from the page's space, are left out. loadMore() shows the next page and asks the relays for
// older events (shared/paging.js: each relay by itself, back from the oldest it handed over, whatever is shown of it).
//
//   const feed = useEvents({ filters: [{ kinds: [1], '#t': ['seeds'] }], pageSize: 20 });
//   <Feed items={feed.events} hasMore={feed.hasMore} loading={feed.loading} onLoadMore={feed.loadMore} … />
//
// What is left of a page can be nothing: posts that do not open, of people who are blocked, sold by someone who may not
// sell. useFilled() asks for the next page then, a few times and for more each time, before it leaves it to the button.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { addressOf, isEphemeralKind, now, supersedes } from '../shared/events.js';
import { matchFilters } from '../shared/nostr.mjs';
import { PAGE_MAX, Pages } from '../shared/paging.js';
import { useBlocks, useHidden, useKiwi, useSpace, useStanding } from './hooks';

export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}
export type Filter = Record<string, unknown>;

export interface EventsOptions {
  filters: Filter[];
  pageSize?: number;
  /** Drop events the app does not want (no proof of work, a tombstone, the wrong space). */
  accept?: (event: NostrEvent) => boolean;
  /** Leave the events of blocked and banned people out (default). */
  hideBlocked?: boolean;
}

export interface Events {
  events: NostrEvent[];
  hasMore: boolean;
  loading: boolean;
  /** The next page; `count`: how many events of it (a page by default). */
  loadMore: (count?: number) => void;
  /** What the list is of: another one means another list. */
  key: string;
}

const FIRST_ANSWER = 4000; // stop showing "loading" when no relay answers by then
const AHEAD = 600; // s: an event dated further ahead than clocks differ would stand at the top until that day; it waits
const FILL_TRIES = 6; // pages asked for by themselves when nothing of the last ones shows, each twice as long

export function useEvents({ filters, pageSize = 20, accept, hideBlocked = true }: EventsOptions): Events {
  const { net } = useKiwi();
  const blocks = useBlocks();
  const standing = useStanding();
  const space = useSpace();
  const hidden = useHidden();
  const key = JSON.stringify(filters);
  const store = useRef(new Map<string, NostrEvent>());
  const [version, setVersion] = useState(0);
  const [visible, setVisible] = useState(pageSize);
  const [loading, setLoading] = useState(true);
  const [reachedEnd, setReachedEnd] = useState(false);
  const pages = useRef<Pages | null>(null);
  const acceptRef = useRef(accept);
  acceptRef.current = accept;

  const add = useCallback((ev: NostrEvent) => {
    if (isEphemeralKind(ev.kind) || (acceptRef.current && !acceptRef.current(ev))) return false;
    const k = addressOf(ev) ?? ev.id;
    const cur = store.current.get(k);
    if (cur && (cur.id === ev.id || !supersedes(ev, cur))) return false;
    store.current.set(k, ev);
    return true;
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for `filters`
  useEffect(() => {
    store.current = new Map();
    setVersion((v) => v + 1);
    setVisible(pageSize);
    setLoading(true);
    setReachedEnd(false);
    let alive = true;
    let answered = false;
    pages.current = new Pages(net.pool, filters);
    const bump = () => alive && setVersion((v) => v + 1);
    // 1. what this device holds
    net.db.query(filters).then((list: NostrEvent[]) => {
      // an answer for filters this list no longer shows (they changed while the store was asked) must not land in it
      if (!alive) return;
      let changed = false;
      for (const ev of list) changed = add(ev) || changed;
      if (changed) bump();
    });
    // 2. everything stored from now on that matches: relay arrivals and this device's own posts
    const offStore = net.db.subscribe((ev: NostrEvent) => {
      if (matchFilters(filters, ev) && add(ev)) bump();
    });
    // 3. the relays: the newest page, then live. Whether there is more is what the relays sent, not what is stored by
    // then: storing is asynchronous, and on a busy device the page was not stored 50 ms after the relay's answer, so
    // the feed said "that's everything" after its first page (the widgets suite, once under load). A first page that is
    // not full says nothing yet, for it is the first relay's alone: the list asks on (useFilled, loadMore).
    const done = () => {
      if (answered || !alive) return;
      answered = true;
      setLoading(false);
    };
    const sub = net.pool.subscribe(
      filters.map((f) => ({ limit: pageSize, ...f })),
      {
        onevent: (ev: NostrEvent) => {
          net.db.put(ev);
        },
        oneose: () => setTimeout(done, 50),
      },
    );
    const timer = setTimeout(done, FIRST_ANSWER);
    return () => {
      alive = false;
      clearTimeout(timer);
      offStore();
      sub.close();
    };
  }, [key, net, pageSize, add]);

  // the block list is one object that changes inside: what it holds is the dependency, so a block hides at once
  const blocked = hideBlocked && blocks ? (blocks.list() as { pubkey: string }[]).map((b) => b.pubkey).join() : '';
  const banned = hideBlocked && space && standing ? (standing.bannedFrom(space) as { pk: string }[]).map((b) => b.pk).join() : '';
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version`, `blocked` and `banned` changes re-read the store
  const sorted = useMemo(() => {
    const latest = now() + AHEAD;
    const list = [...store.current.values()].filter((ev) => ev.created_at <= latest && !(hideBlocked && hidden(ev.pubkey)));
    return list.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
  }, [version, blocked, banned, hideBlocked]);

  const loadMore = useCallback(
    (count: number = pageSize) => {
      const want = visible + count;
      setVisible(want);
      const asking = pages.current;
      if (!asking || reachedEnd || !net.pool.online) return;
      // enough here already, and nothing newer than that left on a relay that this device never got (it was away)
      if (sorted.length >= want && asking.covered <= sorted[want - 1].created_at) return;
      setLoading(true);
      // twice as many: the first page is asked for again (the subscription's answers are merged: they do not say what
      // each relay sent), and what came before is stored once more for nothing
      asking
        .next(Math.min(PAGE_MAX, Math.max(count, pageSize) * 2), async (list: NostrEvent[]) => {
          for (const ev of list) await net.db.put(ev);
        })
        .catch(() => false)
        .then(() => {
          if (pages.current !== asking) return; // other filters by now
          if (asking.done) setReachedEnd(true);
          setLoading(false);
        });
    },
    [visible, pageSize, sorted, reachedEnd, net],
  );

  // a first page that is not full: once more, each relay by itself, to know whether that is all
  const checked = useRef('');
  useEffect(() => {
    if (loading || reachedEnd || sorted.length >= visible || checked.current === key) return;
    checked.current = key;
    loadMore(0);
  }, [loading, reachedEnd, sorted.length, visible, key, loadMore]);

  return { events: sorted.slice(0, visible), hasMore: sorted.length > visible || !reachedEnd, loading, loadMore, key };
}

export interface Filled {
  hasMore: boolean;
  loading: boolean;
  /** Nothing of the last pages could be shown: what comes next is the person's to ask for (the button). */
  stalled: boolean;
  loadMore: () => void;
}

/**
 * A list whose items are what is left of its events: asks on by itself until a page of them shows, there is no more, or
 * the last few pages held nothing for this person (whoever fills a space with rubbish must not keep every reader's
 * device asking for it).
 * @param list      what useEvents gave
 * @param shown     how many of its events are shown
 * @param opening   some of them are being opened still
 * @param pageSize  how many make a page
 */
export function useFilled(list: Events, shown: number, opening: boolean, pageSize = 20): Filled {
  const [want, setWant] = useState(pageSize);
  const [tries, setTries] = useState(0);
  const best = useRef(0); // the most that has been shown
  const [key, setKey] = useState(list.key);
  if (key !== list.key) {
    setKey(list.key);
    setWant(pageSize);
    setTries(0);
    best.current = 0;
  }
  const short = shown < want && list.hasMore;
  const busy = list.loading || opening;
  const stalled = short && !busy && tries >= FILL_TRIES;
  const { loadMore } = list;
  useEffect(() => {
    if (!short || busy) return;
    if (shown > best.current) {
      best.current = shown;
      if (tries) return setTries(0);
    }
    if (tries >= FILL_TRIES) return;
    setTries(tries + 1);
    loadMore(Math.min(PAGE_MAX, pageSize * 2 ** tries));
  }, [short, busy, shown, tries, loadMore, pageSize]);
  const more = useCallback(() => {
    best.current = shown;
    setTries(0);
    setWant(shown + pageSize);
  }, [shown, pageSize]);
  return { hasMore: list.hasMore, loading: busy || (short && !stalled), stalled, loadMore: more };
}
