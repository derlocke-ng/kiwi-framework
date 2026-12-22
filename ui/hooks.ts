// React over the data layer. Nothing here knows about pages: a hook
// subscribes to one source (the Kiwi runtime, the relay pool, the outbox)
// and returns a version or a value, so components re-render exactly when
// something they show has changed.
import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { t, tErr } from '../shared/i18n.js';
import { whole } from '../shared/peers.js';
import { AccountSettings } from '../shared/settings.js';
import type { Identity, Kiwi } from './kiwi';
import { toast } from './toast';

export const KiwiContext = createContext<Kiwi | null>(null);

export function useKiwi(): Kiwi {
  const kiwi = useContext(KiwiContext);
  if (!kiwi) throw new Error('useKiwi() needs a <KiwiContext.Provider>');
  return kiwi;
}

/** A counter that grows on every event from `subscribe`; the component then reads live values. */
export function useTick(subscribe: (cb: () => void) => () => void): number {
  const ref = useRef(0);
  const sub = useCallback(
    (cb: () => void) =>
      subscribe(() => {
        ref.current++;
        cb();
      }),
    [subscribe],
  );
  const get = () => ref.current;
  return useSyncExternalStore(sub, get, get);
}

/** Identity, language, theme, suite settings, people and blocks: anything the runtime announces. */
export function useKiwiTick(): number {
  const kiwi = useKiwi();
  const sub = useCallback((cb: () => void) => kiwi.onChange(cb), [kiwi]);
  return useTick(sub);
}

export function useIdentity(): Identity {
  const kiwi = useKiwi();
  useKiwiTick();
  return kiwi.identity();
}

/** The translator, bound to the current language: a component that calls it re-renders on a switch. */
export function useT(): typeof t {
  useKiwiTick();
  return t;
}

/** The relay pool and the outbox: connection changes, acknowledgements, errors. */
export function useNetTick(): number {
  const { net } = useKiwi();
  const sub = useCallback(
    (cb: () => void) => {
      const off1 = net.pool.onStatus(cb);
      const off2 = net.sync?.onChange(cb) || (() => {});
      return () => {
        off1();
        off2();
      };
    },
    [net],
  );
  return useTick(sub);
}

/** How many of this device's changes no relay has yet. */
export function useUnsynced(): number {
  const { net } = useKiwi();
  const tick = useNetTick();
  const [n, setN] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `tick` is the trigger: recount on every network change
  useEffect(() => {
    let alive = true;
    Promise.resolve(net.sync ? net.sync.unsynced() : 0).then((v: number) => {
      if (alive) setN(v || 0);
    });
    return () => {
      alive = false;
    };
  }, [net, tick]);
  return n;
}

/** Per relay, how many events wait for it. */
export function useOutboxWaiting(): Record<string, number> {
  const { net } = useKiwi();
  const tick = useNetTick();
  const [waiting, setWaiting] = useState<Record<string, number>>({});
  // biome-ignore lint/correctness/useExhaustiveDependencies: `tick` is the trigger: re-read the outbox on every network change
  useEffect(() => {
    let alive = true;
    Promise.resolve(net.sync?.outbox()).then((box: { waiting?: Record<string, number> } | undefined) => {
      if (alive) setWaiting(box?.waiting || {});
    });
    return () => {
      alive = false;
    };
  }, [net, tick]);
  return waiting;
}

/** NIP-11 information (name, countries) for the saved relays, as it arrives. */
export function useRelayInfos(): Map<string, any> {
  const { net } = useKiwi();
  const [infos, setInfos] = useState<Map<string, any>>(() => new Map());
  useEffect(() => {
    let alive = true;
    for (const url of whole(net.pool).urls) {
      Promise.resolve(net.pool.info(url)).then((info: any) => {
        if (alive && info) setInfos((m) => new Map(m).set(url, info));
      });
    }
    return () => {
      alive = false;
    };
  }, [net]);
  return infos;
}

/** The account's People (friends, requests, circles, shares), re-rendering on every change. */
export function usePeople(): any {
  const kiwi = useKiwi();
  useKiwiTick();
  const people = kiwi.people;
  const sub = useCallback((cb: () => void) => (people ? people.onChange(cb) : () => {}), [people]);
  useTick(sub);
  return people;
}

/**
 * Whose photos load from their own servers by themselves: this person's and their friends'. Anyone else's, on a
 * server this person does not use, wait for a tap (MediaImage, FileCard): that server learns who looked and when.
 */
export function useTrusts(): (pk: string) => boolean {
  const id = useIdentity();
  const people = usePeople();
  return (pk: string) => Boolean(pk) && (pk === id?.pk || Boolean(people?.isFriend(pk)));
}

/** The private-message inbox (shared/chat.js), re-rendering on every message, read mark or forgotten conversation. */
export function useMessages(): any {
  const kiwi = useKiwi();
  useKiwiTick();
  const messages = kiwi.messages;
  const sub = useCallback((cb: () => void) => (messages ? messages.onChange(cb) : () => {}), [messages]);
  useTick(sub);
  return messages;
}

/** The groups the person is in (shared/groups.js), re-rendering on every change. */
export function useGroups(): any {
  const kiwi = useKiwi();
  useKiwiTick();
  const groups = kiwi.groups;
  const sub = useCallback((cb: () => void) => (groups ? groups.onChange(cb) : () => {}), [groups]);
  useTick(sub);
  return groups;
}

/** Who can read what I post, and the keys others gave me (shared/audiences.js), re-rendering when a key arrives. */
export function useAudiences(): any {
  const kiwi = useKiwi();
  useKiwiTick();
  return kiwi.audiences;
}

/** The space this page's mount serves, as the relays describe it (shared/spaces.js); null for a mount on no space. */
export function useSpace(): any | null {
  const kiwi = useKiwi();
  useKiwiTick();
  return kiwi.space();
}

export function useBlocks(): any {
  const kiwi = useKiwi();
  useKiwiTick();
  const blocks = kiwi.blocks;
  const sub = useCallback((cb: () => void) => (blocks ? blocks.onChange(cb) : () => {}), [blocks]);
  useTick(sub);
  return blocks;
}

/** Whose likes and reports count here, and who is banned (shared/standing.js), re-rendering when that changes. */
export function useStanding(): any {
  const kiwi = useKiwi();
  useKiwiTick();
  const standing = kiwi.standing;
  const sub = useCallback((cb: () => void) => (standing ? standing.onChange(cb) : () => {}), [standing]);
  useTick(sub);
  return standing;
}

/** Is someone hidden on this page: blocked by this person, or banned from the page's space? Never the person themselves. */
export function useHidden(): (pk: string) => boolean {
  const me = useIdentity()?.pk;
  const blocks = useBlocks();
  const standing = useStanding();
  const space = useSpace();
  return (pk: string) => pk !== me && Boolean(blocks?.isBlocked(pk) || standing?.banned(pk, space));
}

/** A value kept in React state and mirrored to a setter when it changes (controlled inputs over plain functions). */
export function useLocal<T>(initial: () => T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(initial);
  return [v, setV];
}

/**
 * An app's own settings, encrypted in the account (kind 30791, d = namespace),
 * so they follow it to every device; null until loaded. get(key, fallback),
 * set({ key: value }) and re-renders on every change, from any device.
 */
export function useAppSettings(namespace: string): any | null {
  const kiwi = useKiwi();
  const identity = useIdentity();
  const [settings, setSettings] = useState<any>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: they belong to the identity, by its key
  useEffect(() => {
    const s = new AccountSettings(identity, kiwi.hubNet, namespace); // the account's, on the hub's own network, whatever network the page's content is on
    let live = true;
    s.start()
      .then(() => live && setSettings(s))
      .catch((err: unknown) => toast(tErr(err), 'error'));
    return () => {
      live = false;
      s.stop();
      setSettings(null);
    };
  }, [identity.pk, kiwi, namespace]);
  useTick(useCallback((fn: () => void) => (settings ? settings.onChange(fn) : () => {}), [settings]));
  return settings;
}
