// A group moves when someone goes (shared/groups.js, 0.38). Until then a person who had left or been removed still held
// the group's own key: they could post messages dated before their removal, which every member's device took as said in
// time, and fill the group's address with events everyone in it downloaded. Now the group gets a new address and new
// keys with every person that goes, and the host says which of the old address's events are real.
import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const { LocalStore } = await import('../../shared/store.js');
const { DirectMessages } = await import('../../shared/chat.js');
const { Groups } = await import('../../shared/groups.js');
const { newRoot } = await import('../../shared/account.js');
const { KINDS, open, seal, sign, now } = await import('../../shared/events.js');
const { bytesToHex, generateSecretKey, getPublicKey, matchFilters, hexToBytes } = await import('../../shared/nostr.mjs');

const mem = new Map();
globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await tick(15);
  }
  assert.fail(`timed out: ${what}`);
}
/** A relay in memory; `asked`: every filter a device subscribed or fetched with. */
function relay() {
  const events = [];
  const subs = new Set();
  return {
    events,
    asked: [],
    publish(ev) {
      if (events.some((e) => e.id === ev.id)) return;
      events.push(ev);
      for (const s of subs) if (matchFilters(s.filters, ev)) s.onevent(ev, 'wss://r');
    },
    subscribe(filters, h) {
      this.asked.push(...filters);
      const s = { filters, onevent: h.onevent };
      subs.add(s);
      for (const ev of [...events].reverse()) if (matchFilters(filters, ev)) h.onevent(ev, 'wss://r');
      setTimeout(() => h.oneose?.('wss://r'), 5);
      return { close: () => subs.delete(s) };
    },
    async fetch(filters) {
      this.asked.push(...filters);
      return events.filter((e) => matchFilters(filters, e));
    },
  };
}
let dbs = 0;
/** A person's device; `offline`: what it publishes stays on it until `online()`. */
async function device(r, identity = null) {
  const sk = identity?.sk || bytesToHex(generateSecretKey());
  const id = { sk, pk: getPublicKey(hexToBytes(sk)), alias: identity?.alias || '', ...(identity?.root ? { root: identity.root } : {}) };
  const dbName = identity?.db || `move-${++dbs}`;
  const db = await LocalStore.open(dbName);
  const pool = { subscribe: (f, h) => r.subscribe(f, h), fetch: (f) => r.fetch(f), urlsOf: () => [], guestUrls: () => [], networkOf: () => 'hub' };
  const held = [];
  const d = { id, db, dbName, offline: false, notices: [] };
  const sync = {
    publish: async (ev) => {
      await db.put(ev, 'hub');
      if (d.offline) held.push(ev);
      else r.publish(ev);
    },
    watch() {},
  };
  const net = { db, pool, sync };
  d.dm = new DirectMessages(id, net, {});
  d.groups = new Groups(id, net, { inbox: d.dm });
  d.groups.friendCheck = () => true;
  d.groups.askAfter = 200;
  d.groups.onMessage((m) => d.notices.push(m.text));
  d.online = () => {
    d.offline = false;
    for (const ev of held.splice(0)) r.publish(ev);
  };
  d.stop = () => (d.dm.stop(), d.groups.stop());
  await d.dm.start();
  await d.groups.start();
  return d;
}
async function letIn(host, d, pub) {
  const { invite } = host.groups.entry(pub);
  await d.groups.knock({ pub, host: host.id.pk, invite, name: 'g', myName: d.id.alias });
  await until(() => host.groups.allRequests().some((x) => x.pk === d.id.pk), `${d.id.alias} at the door`);
  await host.groups.admit(pub, d.id.pk);
  await until(() => host.groups.members(pub).some((m) => m.pk === d.id.pk) && d.groups.entry(pub), `${d.id.alias} is in`);
}
/** What a modified client does with the keys it kept. */
async function forge(r, { w, k, sk, kind = KINDS.GROUP_MESSAGE, content, created_at, tags = [] }) {
  const inner = sign({ kind, content, tags, ...(created_at ? { created_at } : {}) }, sk);
  const ev = sign({ kind, content: await seal(hexToBytes(k), inner), tags: [], ...(created_at ? { created_at } : {}) }, w);
  r.publish(ev);
  return ev;
}
const texts = async (d, pub) => (await d.db.messages(pub)).filter((m) => !m.system).map((m) => m.text);
const addressOfGroup = (d, pub) => getPublicKey(hexToBytes(d.groups.entry(pub).w));

test('someone removed cannot slip in messages dated before their removal, nor reach the group at all', async () => {
  const r = relay();
  const host = { sk: bytesToHex(generateSecretKey()), alias: 'Ada', root: newRoot() };
  const cy = { sk: bytesToHex(generateSecretKey()), alias: 'Cy' };
  const A = await device(r, host);
  const C = await device(r, cy);
  const X = await device(r, { alias: 'Xan' });
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X]) await letIn(A, d, pub);
  await X.groups.say(pub, 'said in time');
  await until(async () => (await texts(C, pub)).includes('said in time') && (await texts(A, pub)).includes('said in time'), 'a message from before');
  const kept = { ...X.groups.entry(pub) };
  const old = addressOfGroup(A, pub);
  await A.groups.kick(pub, X.id.pk);
  await until(() => !X.groups.entry(pub) && C.groups.entry(pub).k !== kept.k, 'X is out, C has the new keys');

  assert.equal(C.groups.entry(pub).pub, pub, 'to the people in it the group is the same one: its link, its pin, its history');
  assert.notEqual(addressOfGroup(C, pub), old, 'but it lives at another address');
  assert.equal(addressOfGroup(A, pub), addressOfGroup(C, pub));

  await forge(r, { w: kept.w, k: kept.k, sk: X.id.sk, content: 'I never said this was fine', created_at: now() - 3600, tags: [['h', pub]] });
  await A.groups.say(pub, 'after the removal');
  await until(async () => (await texts(C, pub)).includes('after the removal'), 'C reads the host');
  await tick(300);
  for (const d of [A, C]) {
    assert.equal((await texts(d, pub)).includes('I never said this was fine'), false, `a backdated message is not shown to ${d.id.alias}`);
    assert.ok((await texts(d, pub)).includes('said in time'), 'what they said while they were in stays');
  }

  // the members' devices do not even ask for the old address any more: flooding it reaches nobody
  r.asked.length = 0;
  const flood = [];
  for (let i = 0; i < 30; i++) flood.push(await forge(r, { w: kept.w, k: kept.k, sk: X.id.sk, content: `flood ${i}`, created_at: now() - 60, tags: [['h', pub]] }));
  await tick(200);
  for (const d of [A, C]) for (const ev of flood) assert.equal(await d.db.get(ev.id), null, 'nothing of it arrives');

  // a device that signs in anew reads the old messages too, by the host's list alone
  for (const k of [...mem.keys()]) if (k.includes(C.id.pk.slice(0, 16))) mem.delete(k);
  const C2 = await device(r, cy);
  await until(async () => (await texts(C2, pub)).includes('said in time') && (await texts(C2, pub)).includes('after the removal'), 'the new device has the history');
  await tick(300);
  const there = await texts(C2, pub);
  assert.equal(there.some((x) => x.startsWith('flood') || x.startsWith('I never')), false, 'and nothing that was slipped in');
  for (const ev of flood) assert.equal(await C2.db.get(ev.id), null, 'nor was it downloaded');
  assert.deepEqual(C2.groups.members(pub).map((m) => m.name).sort(), ['Ada', 'Cy'], 'the members as the host says');
  assert.equal((await C2.db.messages(pub)).find((m) => m.text === 'said in time').name, 'Xan', 'an old message keeps its writer’s name');
  for (const d of [A, C, C2, X]) d.stop();
});

test('someone who left cannot come back in by the old keys either; two of the host’s devices move the group to one place', async () => {
  const r = relay();
  const host = { sk: bytesToHex(generateSecretKey()), alias: 'Ada', root: newRoot() };
  const A = await device(r, host);
  const A2 = await device(r, host);
  const C = await device(r, { alias: 'Cy' });
  const X = await device(r, { alias: 'Xan' });
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X]) await letIn(A, d, pub);
  await until(() => A2.groups.members(pub).length === 3, 'the host’s second device knows the group');
  const kept = { ...X.groups.entry(pub) };
  await X.groups.leave(pub);
  await until(() => C.groups.entry(pub).k !== kept.k && A2.groups.entry(pub).k === C.groups.entry(pub).k && A.groups.entry(pub).k === C.groups.entry(pub).k, 'moved, everywhere');
  await tick(1200);
  assert.equal(addressOfGroup(A, pub), addressOfGroup(A2, pub));
  assert.equal(addressOfGroup(C, pub), addressOfGroup(A, pub));
  await forge(r, { w: kept.w, k: kept.k, sk: X.id.sk, content: 'as if from before', created_at: now() - 600, tags: [['h', pub]] });
  await C.groups.say(pub, 'only us now');
  await until(async () => (await texts(A, pub)).includes('only us now') && (await texts(A2, pub)).includes('only us now'), 'both read Cy');
  await tick(200);
  for (const d of [A, A2, C]) assert.equal((await texts(d, pub)).includes('as if from before'), false);
  assert.equal(A.groups.members(pub).length, 2);
  for (const d of [A, A2, C, X]) d.stop();
});

test('a message written while the group moved is not lost; a slipped-in one a device had taken is dropped again', async () => {
  const r = relay();
  const A = await device(r, { alias: 'Ada', root: newRoot() });
  const C = await device(r, { alias: 'Cy' });
  const D = await device(r, { alias: 'Di' });
  const X = await device(r, { alias: 'Xan' });
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, D, X]) await letIn(A, d, pub);
  const kept = { ...X.groups.entry(pub) };
  C.offline = true;
  await C.groups.say(pub, 'written on the train');
  // X's message reaches Di alone, before the group has moved for Di: the host never saw it
  const late = sign({ kind: KINDS.GROUP_MESSAGE, content: 'only Di got this', tags: [['h', pub]], created_at: now() - 30 }, X.id.sk);
  await D.db.put(sign({ kind: KINDS.GROUP_MESSAGE, content: await seal(hexToBytes(kept.k), late), tags: [] }, kept.w), 'hub');
  await until(async () => (await texts(D, pub)).includes('only Di got this'), 'Di has it for now');
  await A.groups.kick(pub, X.id.pk);
  await until(() => D.groups.entry(pub).k !== kept.k, 'Di has the new keys');
  await until(async () => !(await texts(D, pub)).includes('only Di got this'), 'what the host does not vouch for goes');
  C.online();
  await until(async () => (await texts(A, pub)).includes('written on the train') && (await texts(D, pub)).includes('written on the train'), 'Cy’s message reaches the others at the new address');
  assert.equal((await texts(C, pub)).filter((x) => x === 'written on the train').length, 1, 'once on Cy’s own device');
  for (const d of [A, C, D, X]) d.stop();
});

test('a member who missed the new keys asks for them and gets them; someone removed does not', async () => {
  const r = relay();
  const A = await device(r, { alias: 'Ada', root: newRoot() });
  const C = await device(r, { alias: 'Cy' });
  const X = await device(r, { alias: 'Xan' });
  const pub = await A.groups.create('Crew', { myName: 'Ada', open: true });
  for (const d of [C, X]) {
    await d.groups.knock({ pub, host: A.id.pk, invite: A.groups.entry(pub).invite, name: 'g', myName: d.id.alias });
    await until(() => A.groups.members(pub).some((m) => m.pk === d.id.pk) && d.groups.entry(pub), `${d.id.alias} walks in: the door is open`);
  }
  const { invite } = A.groups.entry(pub);
  // the keys for Cy never leave the host's device (as with a hub that has not updated, or a page closed too soon)
  const send = A.groups.sendKeys.bind(A.groups);
  A.groups.sendKeys = async (pk, g) => (pk === C.id.pk ? null : send(pk, g));
  const before = C.groups.entry(pub).k;
  await A.groups.kick(pub, X.id.pk);
  A.groups.sendKeys = send;
  await until(() => C.groups.entry(pub).k !== before, 'Cy’s device noticed that the group moved, asked, and has the keys');
  await C.groups.say(pub, 'here again');
  await until(async () => (await texts(A, pub)).includes('here again'), 'and is back in the talk');

  // the door is open to anyone with the link, but not to someone the host put out: they wait for the host's yes
  await until(() => !X.groups.entry(pub), 'Xan is out');
  await tick(1100);
  await X.groups.knock({ pub, host: A.id.pk, invite, name: 'g', myName: 'Xan' });
  await until(() => A.groups.allRequests().some((q) => q.pk === X.id.pk), 'Xan has to ask');
  assert.equal(X.groups.entry(pub), null, 'and is not let in by the link alone');
  await A.groups.admit(pub, X.id.pk);
  await until(() => X.groups.entry(pub) && A.groups.members(pub).some((m) => m.pk === X.id.pk), 'the host’s yes lets them in again');
  await A.groups.say(pub, 'welcome back');
  await until(async () => (await texts(X, pub)).includes('welcome back'), 'and they read what is said from now on');
  for (const d of [A, C, X]) d.stop();
});

test('a group someone had left before this version moves once; keys for someone else’s group do not stand in for it', async () => {
  const r = relay();
  const host = { sk: bytesToHex(generateSecretKey()), alias: 'Ada', root: newRoot() };
  const A = await device(r, host);
  const C = await device(r, { alias: 'Cy' });
  const M = await device(r, { alias: 'Mal' });
  const V = await device(r, { alias: 'Vi' });
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  await letIn(A, C, pub);
  const first = addressOfGroup(A, pub);
  // as 0.37 left it: someone gone long ago, answered with a new read key at the same address
  await A.groups.update(pub, { out: { [M.id.pk.slice(0, 16)]: now() - 9000 }, kn: 2 });
  A.stop();
  const A2 = await device(r, { ...host, db: A.dbName });
  await until(() => addressOfGroup(C, pub) !== first, 'moved on the host’s next page');
  const second = addressOfGroup(C, pub);
  A2.stop();
  const A3 = await device(r, { ...host, db: A.dbName });
  await A3.groups.idle();
  await tick(1300);
  assert.equal(addressOfGroup(A3, pub), second, 'once');

  // Vi knocks at Ada's group; Mal, who knows the group's name, answers in Ada's place with keys of their own
  await V.groups.knock({ pub, host: A3.id.pk, invite: A3.groups.entry(pub).invite, name: 'Crew', myName: 'Vi' });
  const w = bytesToHex(generateSecretKey());
  await M.dm.sendRumor(V.id.pk, KINDS.GROUP_KEYS, { pub, at: getPublicKey(hexToBytes(w)), w, k: bytesToHex(generateSecretKey()), host: M.id.pk, name: 'Crew', invite: '', n: 9 });
  await tick(400);
  assert.equal(V.groups.entry(pub), null, 'Vi is not in Mal’s group');
  await until(() => A3.groups.allRequests().some((q) => q.pk === V.id.pk), 'Vi at Ada’s door');
  await A3.groups.admit(pub, V.id.pk);
  await until(() => V.groups.entry(pub)?.host === A3.id.pk, 'Ada’s answer lets Vi in');
  for (const d of [A3, C, M, V]) d.stop();
});

test('a member cannot bring someone removed back by copying what they signed, nor speak for them', async () => {
  const r = relay();
  const A = await device(r, { alias: 'Ada', root: newRoot() });
  const C = await device(r, { alias: 'Cy' });
  const M = await device(r, { alias: 'Mal' });
  const X = await device(r, { alias: 'Xan' });
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, M, X]) await letIn(A, d, pub);
  const k0 = M.groups.entry(pub).k;
  const innerOf = async (kind, from, k, at) => {
    for (const ev of r.events.filter((e) => e.kind === kind && e.pubkey === at)) {
      const inner = await open(hexToBytes(k), ev.content).catch(() => null);
      if (inner?.pubkey === from) return inner;
    }
    return null;
  };
  const oldJoin = await innerOf(KINDS.GROUP_JOIN, X.id.pk, k0, pub);
  const oldInfo = await innerOf(KINDS.GROUP_INFO, A.id.pk, k0, pub);
  assert.ok(oldJoin && oldInfo);
  await A.groups.kick(pub, X.id.pk);
  await until(() => M.groups.entry(pub).k !== k0 && C.groups.entry(pub).k !== k0, 'moved');
  const { w, k } = M.groups.entry(pub);
  const at = addressOfGroup(M, pub);
  const post = async (inner) => r.publish(sign({ kind: inner.kind, content: await seal(hexToBytes(k), inner), tags: [] }, w));
  await post(oldJoin); // as it was
  await post(sign({ kind: KINDS.GROUP_JOIN, content: '{"name":"Xan"}', tags: [['h', pub], ['at', at]] }, X.id.sk)); // or a new one, signed by Xan for Mal
  await post(sign({ kind: KINDS.GROUP_MESSAGE, content: 'Xan speaking through Mal', tags: [['h', pub]], created_at: now() - 5000 }, X.id.sk));
  await A.groups.say(pub, 'moving on');
  await until(async () => (await texts(C, pub)).includes('moving on'), 'C reads the host');
  await tick(200);
  assert.equal(A.groups.members(pub).some((m) => m.pk === X.id.pk), false, 'the host does not count Xan in');
  await A.groups.kick(pub, M.id.pk);
  await until(() => C.groups.entry(pub).k !== k, 'moved again, without Mal');
  await until(() => C.groups.members(pub).length === 2, 'Ada and Cy are left');
  await tick(200);
  assert.equal(X.groups.entry(pub), null);
  assert.equal(X.groups.invites().length, 0, 'and nothing was handed to Xan');
  for (const d of [A, C, M, X]) d.stop();
});

test('a member posting for someone who is gone is not shown', async () => {
  const r = relay();
  const A = await device(r, { alias: 'Ada', root: newRoot() });
  const C = await device(r, { alias: 'Cy' });
  const M = await device(r, { alias: 'Mal' });
  const X = await device(r, { alias: 'Xan' });
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, M, X]) await letIn(A, d, pub);
  const k0 = C.groups.entry(pub).k;
  await A.groups.kick(pub, X.id.pk);
  await until(() => M.groups.entry(pub).k !== k0 && C.groups.entry(pub).k !== k0, 'moved');
  const { w, k } = M.groups.entry(pub);
  await forge(r, { w, k, sk: X.id.sk, content: 'through Mal', created_at: now() - 5000, tags: [['h', pub]] });
  await M.groups.say(pub, 'as Mal');
  await until(async () => (await texts(C, pub)).includes('as Mal') && (await texts(A, pub)).includes('as Mal'), 'Mal speaks as Mal');
  await tick(200);
  for (const d of [A, C]) assert.equal((await texts(d, pub)).includes('through Mal'), false);
  for (const d of [A, C, M, X]) d.stop();
});

test('someone who leaves in the moment the group moves is gone all the same, and is not invited back', async () => {
  const r = relay();
  const A = await device(r, { alias: 'Ada', root: newRoot() });
  const C = await device(r, { alias: 'Cy' });
  const X = await device(r, { alias: 'Xan' });
  const Y = await device(r, { alias: 'Yve' });
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X, Y]) await letIn(A, d, pub);
  await tick(1100);
  Y.offline = true;
  await Y.groups.leave(pub); // said at the address the group is about to leave, and not heard in time
  await tick(1100);
  await A.groups.kick(pub, X.id.pk);
  const handed = A.groups.entry(pub).k;
  Y.online();
  await until(() => A.groups.members(pub).length === 2 && A.groups.entry(pub).k !== handed && C.groups.entry(pub).k === A.groups.entry(pub).k, 'Yve is out, and the group moved on from the keys they were handed');
  assert.equal(Y.groups.entry(pub), null);
  assert.equal(Y.groups.invites().length, 0, 'keys for members are no invitation to someone who left');
  for (const d of [A, C, X, Y]) d.stop();
});

test('what a device has long had stays when someone goes, also when the host never knew it; the hidden word at the old address does not strand a member', async () => {
  const r = relay();
  const A = await device(r, { alias: 'Ada', root: newRoot() });
  const C = await device(r, { alias: 'Cy' });
  const X = await device(r, { alias: 'Xan' });
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X]) await letIn(A, d, pub);
  const { w, k } = X.groups.entry(pub);
  const inner = sign({ kind: KINDS.GROUP_MESSAGE, content: 'from last year', tags: [['h', pub]], created_at: now() - 9000 }, X.id.sk);
  await C.db.put(sign({ kind: KINDS.GROUP_MESSAGE, content: await seal(hexToBytes(k), inner), tags: [] }, w), 'hub');
  await until(async () => (await texts(C, pub)).includes('from last year'), 'Cy has it');
  await C.db.putMessage({ ...(await C.db.getMessage(inner.id)), seq: Date.now() - 9_000_000 }); // and has had it since then
  // the keys for Cy get lost, and Xan takes the host's word off the old address before Cy sees it
  const send = A.groups.sendKeys.bind(A.groups);
  A.groups.sendKeys = async (pk, g, o) => (pk === C.id.pk ? null : send(pk, g, o));
  const publish = r.publish.bind(r);
  r.publish = (ev) => (ev.pubkey === pub && ev.kind === KINDS.GROUP_INFO ? undefined : publish(ev));
  await A.groups.kick(pub, X.id.pk);
  A.groups.sendKeys = send;
  await until(() => C.groups.entry(pub).k === A.groups.entry(pub).k, 'Cy saw the removal, had no keys, asked, and has them');
  await until(() => C.groups.members(pub).length === 2, 'and knows who is in');
  await tick(900);
  assert.ok((await texts(C, pub)).includes('from last year'), 'an old message is not lost over it');
  for (const d of [A, C, X]) d.stop();
});

// The order in Groups.move: the word at the new address, the entry, the keys to everyone, the word at the old address.
// The host's page may be closed after each of them; the next page has to finish it, or members are left behind.
for (const withRoot of [true, false])
  for (const [where, hang] of [
    ['before the entry is written', (g) => (g.update = ((update) => (pub, patch) => (patch.due ? new Promise(() => {}) : update.call(g, pub, patch)))(g.update))],
    ['before the keys are handed out', (g) => (g.handOut = () => new Promise(() => {}))],
    ['with some of the keys handed out', (g) => (g.sendKeys = ((send, n) => (...a) => (n++ ? new Promise(() => {}) : send.apply(g, a)))(g.sendKeys, 0))],
  ])
    test(`the host's page is closed in the middle of a move, ${where} (${withRoot ? 'with' : 'without'} a second secret): the next page finishes it`, async () => {
      const r = relay();
      const host = { sk: bytesToHex(generateSecretKey()), alias: 'Ada', ...(withRoot ? { root: newRoot() } : {}) };
      const A = await device(r, host);
      const [B, C, X] = [await device(r, { alias: 'Bo' }), await device(r, { alias: 'Cy' }), await device(r, { alias: 'Xan' })];
      const pub = await A.groups.create('Crew', { myName: 'Ada' });
      for (const d of [B, C, X]) await letIn(A, d, pub);
      await X.groups.say(pub, 'said in time');
      await until(async () => (await texts(A, pub)).includes('said in time') && (await texts(B, pub)).includes('said in time'), 'a message from before');
      const kept = { ...X.groups.entry(pub) };
      hang(A.groups);
      A.groups.kick(pub, X.id.pk).catch(() => {}); // never comes back: the page is gone
      await tick(250);
      A.stop();

      const A2 = await device(r, { ...host, db: A.dbName });
      const settled = (d) => d.groups.entry(pub)?.k !== kept.k && d.groups.entry(pub)?.w !== kept.w && d.groups.entry(pub)?.k === A2.groups.entry(pub).k;
      await until(() => settled(A2) && settled(B) && settled(C), 'everyone still in has the new keys');
      await until(() => !A2.groups.entry(pub).due?.length && !A2.groups.entry(pub).was, 'nothing left to do');
      assert.equal(addressOfGroup(B, pub), addressOfGroup(A2, pub));
      await A2.groups.say(pub, 'the host again');
      await B.groups.say(pub, 'still here');
      for (const d of [A2, B, C]) await until(async () => (await texts(d, pub)).filter((x) => ['said in time', 'the host again', 'still here'].includes(x)).length === 3, `${d.id.alias} reads everything`);
      await forge(r, { w: kept.w, k: kept.k, sk: X.id.sk, content: 'slipped in', created_at: now() - 3600, tags: [['h', pub]] });
      await tick(200);
      for (const d of [A2, B, C]) assert.equal((await texts(d, pub)).includes('slipped in'), false);
      assert.deepEqual(B.groups.members(pub).map((m) => m.name).sort(), ['Ada', 'Bo', 'Cy']);
      for (const d of [A2, B, C, X]) d.stop();
    });
