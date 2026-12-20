// Who is in a group (shared/groups.js, 0.35), against what a member's device can do with the keys it holds: post as
// the group with its secret, seal with any read key it was given, re-seal another group's events. A removed member's
// posts and fresh joins count for nothing and never earn the next key; a join dated a year ahead does not outlive a
// removal; a host's "group closed" copied into another group closes nothing; an old removal copied back after the
// person was let in again leaves them in; an older info put back on the relays does not turn the timer off. Each of
// these held on 0.34.3 (the scan's findings, shown on the repository's own code before the fix).
import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const { LocalStore } = await import('../../shared/store.js');
const { DirectMessages } = await import('../../shared/chat.js');
const { Groups } = await import('../../shared/groups.js');
const { KINDS, seal, open, sign, makeAddressable, now } = await import('../../shared/events.js');
const { bytesToHex, generateSecretKey, getPublicKey, matchFilters, hexToBytes } = await import('../../shared/nostr.mjs');

const mem = new Map();
globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await tick(15);
  }
  assert.fail(`timed out: ${what}`);
}
function relay() {
  const events = [];
  const subs = new Set();
  return {
    events,
    publish(ev) {
      if (!events.some((e) => e.id === ev.id)) events.push(ev);
      for (const s of subs) if (matchFilters(s.filters, ev)) s.onevent(ev, 'wss://r');
    },
    subscribe(filters, h) {
      const s = { filters, onevent: h.onevent };
      subs.add(s);
      for (const ev of [...events].reverse()) if (matchFilters(filters, ev)) h.onevent(ev, 'wss://r');
      setTimeout(() => h.oneose?.('wss://r'), 5);
      return { close: () => subs.delete(s) };
    },
  };
}
let dbs = 0;
async function device(r, identity = null) {
  const sk = identity?.sk || bytesToHex(generateSecretKey());
  const id = { sk, pk: getPublicKey(hexToBytes(sk)), alias: identity?.alias || '' };
  const dbName = identity?.db || `members-${++dbs}`;
  const db = await LocalStore.open(dbName);
  const pool = { subscribe: (f, h) => r.subscribe(f, h), urlsOf: () => [], guestUrls: () => [], networkOf: () => 'hub' };
  const sync = {
    publish: async (ev) => {
      await db.put(ev, 'hub');
      r.publish(ev);
    },
    watch() {},
  };
  const net = { db, pool, sync };
  const dm = new DirectMessages(id, net, {});
  const groups = new Groups(id, net, { inbox: dm });
  groups.friendCheck = () => true;
  await dm.start();
  await groups.start();
  return { id, db, dbName, dm, groups, stop: () => (dm.stop(), groups.stop()) };
}
async function letIn(host, d, pub) {
  const { invite } = host.groups.entry(pub);
  await d.groups.knock({ pub, host: host.id.pk, invite, name: 'g', myName: d.id.alias });
  await until(() => host.groups.allRequests().some((x) => x.pk === d.id.pk), `${d.id.alias} at the door`);
  await host.groups.admit(pub, d.id.pk);
  await until(() => host.groups.members(pub).some((m) => m.pk === d.id.pk) && d.groups.entry(pub), `${d.id.alias} is in`);
}
/** What a modified client does with keys it kept: an inner event signed by `sk`, sealed with `k`, the outer signed with `w`. */
async function forge(r, { w, k, sk, kind, content, created_at, tags = [] }) {
  const inner = sign({ kind, content, tags, ...(created_at ? { created_at } : {}) }, sk);
  const ev = sign({ kind, content: await seal(hexToBytes(k), inner), tags: [] }, w);
  r.publish(ev);
  return inner;
}
const texts = async (d, pub) => (await d.db.messages(pub)).filter((m) => !m.system).map((m) => m.text);

test('a removed member’s new posts and fresh join count for nothing, and the next key does not reach them', async () => {
  const r = relay();
  const A = await device(r, { alias: 'Ada' });
  const C = await device(r, { alias: 'Cy' });
  const D = await device(r, { alias: 'Di' });
  const X = await device(r, { alias: 'Xan' });
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, D, X]) await letIn(A, d, pub);
  const kept = { ...X.groups.entry(pub) }; // what a modified client keeps
  await A.groups.kick(pub, X.id.pk);
  await until(() => !X.groups.entry(pub) && C.groups.entry(pub).k !== kept.k, 'X is out and C has the new key');
  await tick(1100);
  await forge(r, { w: kept.w, k: kept.k, sk: X.id.sk, kind: KINDS.GROUP_MESSAGE, content: 'still here, after the kick', tags: [['h', pub]] });
  await forge(r, { w: kept.w, k: kept.k, sk: X.id.sk, kind: KINDS.GROUP_JOIN, content: JSON.stringify({ name: 'Xan' }), tags: [['h', pub]] });
  await A.groups.say(pub, 'after the removal');
  await until(async () => (await texts(C, pub)).includes('after the removal'), 'C reads the host');
  await tick(300);
  assert.equal((await texts(C, pub)).includes('still here, after the kick'), false, 'the removed member’s post is not shown');
  assert.equal(A.groups.members(pub).some((m) => m.pk === X.id.pk), false, 'nor are they counted in again on the host’s device');
  await tick(1100);
  await D.groups.leave(pub); // someone leaves: the host gives a new key to everyone still in
  await until(() => C.groups.entry(pub).k === A.groups.entry(pub).k && C.groups.entry(pub).keys.length === 2, 'C has the next key');
  await tick(500);
  assert.equal(X.groups.invites().some((i) => i.pub === pub), false, 'X is not handed it');
  for (const d of [A, C, D, X]) d.stop();
});

test('a join dated a year ahead does not outlive a removal, on the page that removed and on the host’s next page', async () => {
  const r = relay();
  const host = { sk: bytesToHex(generateSecretKey()), alias: 'Ada' };
  const A = await device(r, host);
  const C = await device(r, { alias: 'Cy' });
  const X = await device(r, { alias: 'Xan' });
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  await letIn(A, C, pub);
  await letIn(A, X, pub);
  const g = X.groups.entry(pub);
  await forge(r, { w: g.w, k: g.k, sk: X.id.sk, kind: KINDS.GROUP_JOIN, content: JSON.stringify({ name: 'Xan' }), created_at: now() + 365 * 86400, tags: [['h', pub]] });
  await tick(200);
  await A.groups.kick(pub, X.id.pk);
  await until(() => !X.groups.entry(pub), 'X is out');
  await until(() => !C.groups.members(pub).some((m) => m.pk === X.id.pk), 'and off the list on another member’s page');
  assert.equal(A.groups.members(pub).some((m) => m.pk === X.id.pk), false);
  A.stop();
  await tick(300);
  const A2 = await device(r, { ...host, db: A.dbName });
  await until(() => A2.groups.members(pub).length === 2, 'the group on the host’s next page, Ada and Cy');
  assert.equal(A2.groups.members(pub).some((m) => m.pk === X.id.pk), false, 'X stays out there too');
  for (const d of [A2, C, X]) d.stop();
});

test('a host’s “group closed” copied into another group of the same host closes nothing', async () => {
  const r = relay();
  const A = await device(r, { alias: 'Ada' });
  const M = await device(r, { alias: 'Mo' });
  const V = await device(r, { alias: 'Vi' });
  const g2 = await A.groups.create('Two', { myName: 'Ada' });
  await letIn(A, M, g2);
  await letIn(A, V, g2);
  await tick(1100);
  const g1 = await A.groups.create('One', { myName: 'Ada' });
  await letIn(A, M, g1);
  const k1 = M.groups.entry(g1).k;
  const two = { ...M.groups.entry(g2) };
  await tick(1100);
  await A.groups.close(g1);
  await until(() => !M.groups.entry(g1), 'One closed');
  const closeEv = r.events.filter((e) => e.pubkey === g1 && e.kind === KINDS.GROUP_INFO).sort((a, b) => b.created_at - a.created_at)[0];
  const inner = await open(hexToBytes(k1), closeEv.content);
  assert.equal(JSON.parse(inner.content).closed, true);
  r.publish(makeAddressable(KINDS.GROUP_INFO, 'info', await seal(hexToBytes(two.k), inner), two.w));
  // the same with an info that names no group (as a host before 0.35 wrote it): not taken in a group that names itself
  const untagged = sign({ kind: KINDS.GROUP_INFO, content: JSON.stringify({ name: 'Two', host: A.id.pk, closed: true }), tags: [] }, A.id.sk);
  r.publish(makeAddressable(KINDS.GROUP_INFO, 'info', await seal(hexToBytes(two.k), untagged), two.w));
  await A.groups.say(g2, 'still open');
  await until(async () => (await texts(V, g2)).includes('still open'), 'Vi reads the host in Two');
  await tick(300);
  assert.ok(V.groups.entry(g2) && A.groups.entry(g2), 'Two is open on the host’s and on Vi’s devices');
  for (const d of [A, M, V]) d.stop();
});

test('someone removed and let in again stays in when an old removal is copied back; what they say counts again', async () => {
  const r = relay();
  const A = await device(r, { alias: 'Ada' });
  const M = await device(r, { alias: 'Mo' });
  const V = await device(r, { alias: 'Vi' });
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  await letIn(A, M, pub);
  await letIn(A, V, pub);
  const k0 = M.groups.entry(pub).k;
  await A.groups.kick(pub, V.id.pk);
  await until(() => !V.groups.entry(pub), 'Vi is out');
  await tick(1100);
  await letIn(A, V, pub); // let in again: with the key made after the removal
  await until(() => M.groups.members(pub).some((m) => m.pk === V.id.pk), 'Vi is in again on Mo’s device');
  await V.groups.say(pub, 'back again');
  await until(async () => (await texts(M, pub)).includes('back again'), 'Mo reads Vi');
  // Mo copies the old removal back, sealed with the present key
  const kickEv = r.events.find((e) => e.pubkey === pub && e.kind === KINDS.GROUP_KICK);
  const inner = await open(hexToBytes(k0), kickEv.content);
  const { w, k } = M.groups.entry(pub);
  r.publish(sign({ kind: KINDS.GROUP_KICK, content: await seal(hexToBytes(k), inner), tags: [] }, w));
  await tick(500);
  assert.ok(V.groups.entry(pub), 'Vi keeps the group');
  assert.ok(A.groups.members(pub).some((m) => m.pk === V.id.pk), 'and the host counts Vi in');
  for (const d of [A, M, V]) d.stop();
});

test('an older info put back on the relays does not turn the host’s timer off on a member’s next page', async () => {
  const r = relay();
  const C0 = { sk: bytesToHex(generateSecretKey()), alias: 'Cy' };
  const A = await device(r, { alias: 'Ada' });
  const C = await device(r, C0);
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  await letIn(A, C, pub);
  const { w, k } = C.groups.entry(pub);
  const first = r.events.filter((e) => e.pubkey === pub && e.kind === KINDS.GROUP_INFO).sort((a, b) => a.created_at - b.created_at)[0];
  const old = await open(hexToBytes(k), first.content);
  await tick(1100);
  await A.groups.setTimer(pub, 3600);
  await until(() => C.groups.timerOf(pub) === 3600, 'the timer on Cy’s device');
  await tick(1100);
  // whoever holds the group's secret puts the first info back, as the newest on the relays and in the store
  r.publish(makeAddressable(KINDS.GROUP_INFO, 'info', await seal(hexToBytes(k), old), w));
  await tick(300);
  C.stop();
  const C2 = await device(r, { ...C0, db: C.dbName });
  await until(() => C2.groups.entry(pub), 'the group on Cy’s next page');
  await tick(300);
  assert.equal(C2.groups.timerOf(pub), 3600, 'the timer stays');
  for (const d of [A, C2]) d.stop();
});
