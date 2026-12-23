// What the group tests share: a relay in memory with the limits and the slowness of real ones, and people's devices on it.
import 'fake-indexeddb/auto';
export const { LocalStore } = await import('../../shared/store.js');
export const { DirectMessages } = await import('../../shared/chat.js');
export const { Groups } = await import('../../shared/groups.js');
export const { newRoot } = await import('../../shared/account.js');
export const { KINDS, open, seal, sign, now, makeAddressable, keyId } = await import('../../shared/events.js');
export const { bytesToHex, generateSecretKey, getPublicKey, matchFilters, hexToBytes } = await import('../../shared/nostr.mjs');
export const mem = new Map();
globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
export const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
export async function until(fn, what, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await tick(15);
  }
  throw new Error('timed out: ' + what);
}
export const reaches = (fn, ms) => until(fn, '', ms).then(() => true, () => false);
/**
 * A relay in memory. `limit`: the most events one filter is answered with (the newest), as every public relay has it;
 * `delay`: ms to it and back; `eoseFor(filters)`: ms until it says that this is all.
 */
export function relay({ limit = Infinity, delay = 0, eoseFor = () => 5 } = {}) {
  const events = [];
  const subs = new Set();
  const later = (fn) => (delay ? setTimeout(fn, delay) : fn());
  const stored = (filters) => {
    const out = new Map();
    for (const f of filters)
      for (const ev of events.filter((e) => matchFilters([f], e)).sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1)).slice(0, Math.min(f.limit ?? limit, limit))) out.set(ev.id, ev);
    return [...out.values()];
  };
  return {
    events, asked: [],
    publish(ev) {
      later(() => {
        if (events.some((e) => e.id === ev.id)) return;
        if (ev.kind >= 30000 && ev.kind < 40000) {
          const d = (e) => e.tags.find((t) => t[0] === 'd')?.[1] ?? '';
          const i = events.findIndex((e) => e.kind === ev.kind && e.pubkey === ev.pubkey && d(e) === d(ev));
          if (i >= 0) {
            const c = events[i];
            if (c.created_at > ev.created_at || (c.created_at === ev.created_at && c.id < ev.id)) return;
            events.splice(i, 1);
          }
        }
        events.push(ev);
        for (const s of subs) if (matchFilters(s.filters, ev)) s.onevent(ev, 'wss://r');
      });
    },
    subscribe(filters, h) {
      this.asked.push(...filters);
      const s = { filters, onevent: (e, u) => !s.closed && h.onevent(e, u) };
      later(() => {
        if (s.closed) return;
        subs.add(s);
        for (const ev of stored(filters)) h.onevent(ev, 'wss://r');
        setTimeout(() => !s.closed && h.oneose?.('wss://r'), eoseFor(filters));
      });
      return { close: () => ((s.closed = true), subs.delete(s)) };
    },
    async fetch(filters) {
      this.asked.push(...filters);
      if (delay) await tick(delay);
      return stored(filters);
    },
  };
}
let dbs = 0;
/**
 * A person's device. localStorage is one per process here, so devices of one person share what they keep in it (which
 * wraps and events they have read) unless newBrowser() clears it in between. `offline`: what the device publishes
 * stays on it until online().
 */
export async function device(r, identity = null, { beforeStart = null, askAfter = 200, wait = true } = {}) {
  const sk = identity?.sk || bytesToHex(generateSecretKey());
  const id = { sk, pk: getPublicKey(hexToBytes(sk)), alias: identity?.alias || '', ...(identity?.root ? { root: identity.root } : {}) };
  const dbName = identity?.db || `net-${++dbs}`;
  const db = await LocalStore.open(dbName);
  const d = { id, db, dbName, offline: false, notices: [], gone: [] };
  const held = [];
  const pool = { subscribe: (f, h) => r.subscribe(f, h), fetch: (f) => r.fetch(f), fetchFrom: (_url, f) => r.fetch(f), urlsOf: () => ['wss://r'], guestUrls: () => [], networkOf: () => 'hub' };
  const sync = {
    publish: async (ev, o = {}) => {
      await db.put(ev, 'hub');
      if (d.offline) {
        held.push(ev);
        if (o.wait === 'one') throw new Error('offline');
      } else r.publish(ev);
    },
    watch() {}, unwatch() {},
  };
  const net = { db, pool, sync };
  d.net = net;
  d.dm = new DirectMessages(id, net, {});
  d.groups = new Groups(id, net, { inbox: d.dm });
  d.groups.friendCheck = () => true;
  d.groups.askAfter = askAfter;
  d.groups.onMessage((m) => d.notices.push(m.text));
  d.groups.onGone((g) => d.gone.push(g.why));
  d.online = () => ((d.offline = false), held.splice(0).forEach((ev) => r.publish(ev)));
  d.stop = () => (d.dm.stop(), d.groups.stop());
  beforeStart?.(d);
  d.started = d.dm.start().then(() => d.groups.start());
  if (wait) await d.started;
  return d;
}
/** Forget what a person's devices keep in localStorage: their next device is a new one. */
export function newBrowser(pk) {
  for (const k of [...mem.keys()]) if (k.includes(pk.slice(0, 16))) mem.delete(k);
}
export async function letIn(host, d, pub) {
  const { invite } = host.groups.entry(pub);
  await d.groups.knock({ pub, host: host.id.pk, invite, name: 'g', myName: d.id.alias });
  await until(() => host.groups.allRequests().some((x) => x.pk === d.id.pk), `${d.id.alias} at the door`);
  await host.groups.admit(pub, d.id.pk);
  await until(() => host.groups.members(pub).some((m) => m.pk === d.id.pk) && d.groups.entry(pub), `${d.id.alias} is in`);
}
/** What a modified client does with keys it holds. */
export async function forge(r, { w, k, sk, kind = KINDS.GROUP_MESSAGE, content = '', created_at, tags = [], outerTags = [], innerKind = kind }) {
  const inner = sign({ kind: innerKind, content, tags, ...(created_at ? { created_at } : {}) }, sk);
  const ev = sign({ kind, content: await seal(hexToBytes(k), inner), tags: outerTags }, w);
  r.publish(ev);
  return { inner, ev };
}
export const texts = async (d, pub) => (await d.db.messages(pub, { limit: 5000 })).filter((m) => !m.system).map((m) => m.text);
export const names = (d, pub) => d.groups.members(pub).map((m) => m.name || m.pk.slice(0, 6)).sort().join(', ');
export const addr = (d, pub) => (d.groups.entry(pub) ? getPublicKey(hexToBytes(d.groups.entry(pub).w)) : null);
export const sk = () => bytesToHex(generateSecretKey());
const rq = (r) => new Promise((a, b) => ((r.onsuccess = () => a(r.result)), (r.onerror = () => b(r.error))));
/** A copy of a device's store under a new name. */
export async function copyStore(db, name) {
  const to = await LocalStore.open(name);
  for (const s of ['events', 'outbox', 'meta', 'chat', 'nets']) {
    const rows = await rq(db.db.transaction(s).objectStore(s).getAll());
    const os = to.db.transaction(s, 'readwrite').objectStore(s);
    for (const row of rows) os.put(row);
    await rq(os.count());
  }
  to.close();
  return name;
}
