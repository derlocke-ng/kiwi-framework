// Relays as public ones are, and devices on them, in memory: each question is answered with the newest `cap` events of
// each filter and without a word that there is more; replaceable events are replaced; dates too far ahead refused where
// `maxAhead` says so. For the tests of what a flood can hide (floods.test.js, paging.test.js).
import { addressOf, now, supersedes } from '../../shared/events.js';
import { bytesToHex, generateSecretKey, getPublicKey, hexToBytes, matchFilters } from '../../shared/nostr.mjs';

export const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));
export const person = () => {
  const sk = bytesToHex(generateSecretKey());
  return { sk, pk: getPublicKey(hexToBytes(sk)) };
};
const newest = (a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1);

/** Events in memory, one version an address. put() says whether it was taken. */
function holder() {
  const events = new Map();
  const at = new Map();
  const put = (ev) => {
    if (events.has(ev.id)) return false;
    const address = addressOf(ev);
    if (address) {
      const held = at.get(address);
      if (held && !supersedes(ev, held)) return false;
      if (held) events.delete(held.id);
      at.set(address, ev);
    }
    events.set(ev.id, ev);
    return true;
  };
  const query = (f) => [...events.values()].filter((e) => matchFilters([f], e)).sort(newest);
  return { events, put, query };
}

export function relay({ cap = 500, maxAhead = Number.POSITIVE_INFINITY } = {}) {
  const held = holder();
  const subs = new Set();
  const asked = [];
  return {
    ...held,
    subs,
    asked,
    put: (ev) => {
      if (ev.created_at > now() + maxAhead) throw new Error('invalid: created_at too late');
      if (held.put(ev)) for (const s of subs) if (matchFilters(s.filters, ev)) s.onevent(ev);
    },
    answer: (filters) => {
      asked.push(...filters);
      const out = new Map();
      for (const f of filters) for (const e of held.query(f).slice(0, Math.min(cap, f.limit ?? cap))) out.set(e.id, e);
      return [...out.values()].sort(newest);
    },
  };
}

/** A device's store, pool and sync on these relays. */
export function device(relays) {
  const list = [].concat(relays);
  const urls = list.map((_, i) => `wss://r${i}.example`);
  const held = holder();
  const meta = new Map();
  const listeners = new Set();
  const db = {
    put: async (ev) => {
      if (!held.put(ev)) return 'ignored';
      for (const fn of listeners) fn(ev, 'hub');
      return 'stored';
    },
    query: async (filters) => {
      const out = new Map();
      for (const f of [].concat(filters)) for (const e of held.query(f)) out.set(e.id, e);
      return [...out.values()].sort(newest);
    },
    subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    getMeta: async (k) => meta.get(k) ?? null,
    setMeta: async (k, v) => void meta.set(k, v),
  };
  const pool = {
    urls,
    online: true,
    answers: true,
    subscribe: (filters, h) => {
      const mine = list.map((r, i) => {
        const s = { filters, onevent: (ev) => h.onevent(ev, urls[i]) };
        r.subs.add(s);
        setTimeout(() => {
          for (const ev of r.answer(filters)) s.onevent(ev);
          h.oneose?.(urls[i]);
          h.onanswer?.(urls[i]);
        }, 1);
        return s;
      });
      return { close: () => list.forEach((r, i) => r.subs.delete(mine[i])) };
    },
    fetch: async (filters) => {
      await wait(1);
      return list.flatMap((r) => r.answer(filters));
    },
    fetchFrom: async (url, filters) => {
      await wait(1);
      return list[urls.indexOf(url)].answer(filters);
    },
  };
  const refused = [];
  const sync = {
    watch() {},
    publish: async (ev) => {
      await db.put(ev);
      for (const r of list)
        try {
          r.put(ev);
        } catch (err) {
          refused.push(err.message);
        }
    },
  };
  return { db, pool, sync, refused };
}
