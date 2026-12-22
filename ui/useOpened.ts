// Sealed events opened with the keys this device has, as React state: each
// event is opened once, and what did not open is tried again whenever the
// runtime announces a change (a key that arrives through the audiences among
// them). So is what opened and could not be checked yet (`unchecked`: a signed
// post whose writer's key is not here): the key may come after the post, and
// then it is marked, or goes when the signature does not hold. The feed's
// entries and comments and the market's listings use it.
//
//   const opened = useOpened(events, (ev) => data.openEntry(ev));
//   events.map((ev) => opened.get(ev.id)).filter(Boolean)
import { useEffect, useRef, useState } from 'react';
import { useKiwiTick } from './hooks';

/**
 * @param events  the events to open (anything with an id)
 * @param open    the opener: resolves with what the event says, or null when it does not open (yet)
 * @param key     what `open` depends on besides the event (a parent's key id): a new value opens everything again
 */
export function useOpened<T>(events: { id: string }[], open: (ev: any) => Promise<T | null>, key = ''): Map<string, T | null> {
  const tick = useKiwiTick();
  const [opened, setOpened] = useState<Map<string, T | null>>(() => new Map());
  const asked = useRef(new Map<string, string>()); // event id -> the tick and key it was last asked at
  const turn = useRef(0);
  const answered = useRef(new Map<string, number>()); // event id -> the turn of the newest answer: a slower, older one says nothing
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `tick` retries what did not open (a key may have arrived); `key` is what `open` depends on
  useEffect(() => {
    const at = `${tick}|${key}`;
    for (const ev of events) {
      const have = opened.get(ev.id) as { unchecked?: boolean } | null | undefined;
      if ((have && !have.unchecked) || asked.current.get(ev.id) === at) continue;
      asked.current.set(ev.id, at);
      turn.current += 1;
      const mine = turn.current;
      // the answer is kept whenever it comes, as long as the page is there: a render in between must not lose it
      // (an event that cannot even be read is one that does not open: left without an answer, the list waited for it for good)
      const answer = Promise.resolve()
        .then(() => open(ev))
        .catch(() => null);
      answer.then((r) => {
        if (!mounted.current || (answered.current.get(ev.id) || 0) > mine) return;
        answered.current.set(ev.id, mine);
        setOpened((m) => {
          if (m.has(ev.id) && m.get(ev.id) === r) return m;
          const next = new Map(m);
          next.set(ev.id, r);
          return next;
        });
      });
    }
  }, [events, tick, key]);
  return opened;
}
