// Whoever has gone from a group still holds the secret of the address it has left, and relays delete an event when its
// author asks (NIP-09, kind 5): what was said there could be taken away from every device that had not fetched it yet
// (shared/groups.js, `mend`, 0.38.1). A device of the host's looks whether it is still there and says what is missing
// once more where the group is now, each message sealed with the key it had, so nobody reads more than before.
import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const { LocalStore } = await import('../../shared/store.js');
const { DirectMessages } = await import('../../shared/chat.js');
const { Groups } = await import('../../shared/groups.js');
const { newRoot } = await import('../../shared/account.js');
const { KINDS, seal, sign, now } = await import('../../shared/events.js');
const { bytesToHex, generateSecretKey, getPublicKey, matchFilters, hexToBytes } = await import('../../shared/nostr.mjs');

const mem = new Map();
globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await tick(15);
  }
  assert.fail(`timed out: ${what}`);
}
/** A relay in memory that deletes what its author asks it to; `silent`: it answers one-off questions with nothing. */
function relay() {
  const subs = new Set();
  const r = {
    events: [],
    silent: false,
    publish(ev) {
      if (r.events.some((e) => e.id === ev.id)) return;
      if (ev.kind === KINDS.DELETE) {
        const ids = new Set(ev.tags.filter((t) => t[0] === 'e').map((t) => t[1]));
        r.events = r.events.filter((e) => !(e.pubkey === ev.pubkey && ids.has(e.id)));
      }
      r.events.push(ev);
      for (const s of subs) if (matchFilters(s.filters, ev)) s.onevent(ev, 'wss://r');
    },
    subscribe(filters, h) {
      const s = { filters, onevent: h.onevent };
      subs.add(s);
      for (const ev of [...r.events].reverse()) if (matchFilters(filters, ev)) h.onevent(ev, 'wss://r');
      setTimeout(() => h.oneose?.('wss://r'), 5);
      return { close: () => subs.delete(s) };
    },
    fetch: async (filters) => (r.silent ? [] : r.events.filter((e) => matchFilters(filters, e))),
  };
  return r;
}
let dbs = 0;
async function device(r, who) {
  const id = { sk: who.sk, pk: getPublicKey(hexToBytes(who.sk)), alias: who.alias, ...(who.root ? { root: who.root } : {}) };
  const db = await LocalStore.open(`past-${++dbs}`);
  const pool = { subscribe: (f, h) => r.subscribe(f, h), fetch: (f) => r.fetch(f), fetchFrom: (_url, f) => r.fetch(f), urlsOf: () => ['wss://r'], guestUrls: () => [], networkOf: () => 'hub' };
  const sync = {
    publish: async (ev) => {
      await db.put(ev, 'hub');
      r.publish(ev);
    },
    watch() {},
  };
  const net = { db, pool, sync };
  const d = { id, db, notices: [] };
  d.dm = new DirectMessages(id, net, {});
  d.groups = new Groups(id, net, { inbox: d.dm });
  d.groups.friendCheck = () => true;
  d.groups.askAfter = 200;
  d.groups.onMessage((m) => d.notices.push(m.text));
  d.stop = () => (d.dm.stop(), d.groups.stop());
  await d.dm.start();
  await d.groups.start();
  return d;
}
const person = (alias, more = {}) => ({ sk: bytesToHex(generateSecretKey()), alias, ...more });
async function letIn(host, d, pub) {
  const { invite } = host.groups.entry(pub);
  await d.groups.knock({ pub, host: host.id.pk, invite, name: 'g', myName: d.id.alias });
  await until(() => host.groups.allRequests().some((x) => x.pk === d.id.pk), `${d.id.alias} at the door`);
  await host.groups.admit(pub, d.id.pk);
  await until(() => host.groups.members(pub).some((m) => m.pk === d.id.pk) && d.groups.entry(pub), `${d.id.alias} is in`);
}
const shown = async (d, pub) => (await d.dm.messages(pub)).filter((m) => !m.system && !m.deleted);
const texts = async (d, pub) => (await shown(d, pub)).map((m) => m.text);
const addressOf = (d, pub) => getPublicKey(hexToBytes(d.groups.entry(pub).w));
const at = (r, address, kind) => r.events.filter((e) => e.pubkey === address && (!kind || e.kind === kind));
/** Everything at an address is taken away by whoever holds its secret. */
function wipe(r, w) {
  const pk = getPublicKey(hexToBytes(w));
  r.publish(sign({ kind: KINDS.DELETE, content: '', tags: at(r, pk).map((e) => ['e', e.id]) }, w));
  assert.equal(at(r, pk).filter((e) => e.kind !== KINDS.DELETE).length, 0, 'the relay has deleted it');
}
/** Another day: the host's device looks again. */
async function look(d, pub) {
  for (const k of [...mem.keys()]) if (k.startsWith('groups.mend.') || k.startsWith('wjs.groups.mend.')) mem.delete(k);
  assert.equal([...mem.keys()].some((k) => k.includes('groups.mend')), false);
  await d.groups.tend(pub);
  await d.groups.minding; // in a line of its own, so no removal waits for it
}
/** The same person on a device that has nothing yet; the page of theirs open so far goes first (here they share a localStorage). */
async function anew(r, who, open) {
  open.stop();
  await open.groups.queue;
  await tick(50);
  const pk = getPublicKey(hexToBytes(who.sk)).slice(0, 16);
  for (const k of [...mem.keys()]) if (k.includes(pk)) mem.delete(k);
  return device(r, who);
}

test('what someone gone had deleted from the relays is said again where they cannot reach it', async () => {
  const r = relay();
  const [ada, cy, xan, nia] = [person('Ada', { root: newRoot() }), person('Cy'), person('Xan'), person('Nia')];
  const [A, C, X] = [await device(r, ada), await device(r, cy), await device(r, xan)];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X]) await letIn(A, d, pub);
  await C.groups.say(pub, 'from Cy');
  await X.groups.say(pub, 'from Xan');
  await C.groups.say(pub, 'taken back');
  await until(async () => (await texts(A, pub)).length === 3 && (await texts(C, pub)).length === 3, 'three messages');
  const message = async (d, text) => (await shown(d, pub)).find((m) => m.text === text);
  await A.groups.react(pub, await message(A, 'from Cy'), '👍');
  await C.groups.remove(pub, await message(C, 'taken back'));
  await until(async () => (await texts(A, pub)).length === 2, 'one is taken back');
  const kept = { ...X.groups.entry(pub) };
  await A.groups.kick(pub, X.id.pk);
  await until(() => !X.groups.entry(pub) && C.groups.entry(pub).k !== kept.k, 'X is out');

  await look(A, pub);
  assert.equal(at(r, addressOf(A, pub), KINDS.GROUP_PAST).length, 0, 'while the relay has it all, nothing is said twice');

  wipe(r, kept.w);
  r.silent = true;
  await look(A, pub);
  assert.equal(at(r, addressOf(A, pub), KINDS.GROUP_PAST).length, 0, 'a relay that says nothing has not said it is gone');
  r.silent = false;

  // someone let in after the removal, before it is said again
  const N = await device(r, nia);
  await letIn(A, N, pub);
  await look(A, pub);
  const said = at(r, addressOf(A, pub), KINDS.GROUP_PAST);
  assert.equal(said.length, 1, 'all of it in one event');
  await until(() => C.groups.seen.has(said[0].id), 'C has read it');
  assert.deepEqual((await texts(C, pub)).sort(), ['from Cy', 'from Xan'], 'who had it all has it once');

  const C2 = await anew(r, cy, C);
  await until(async () => (await texts(C2, pub)).length === 2, 'a device that signs in now has the history');
  await tick(300);
  assert.deepEqual((await texts(C2, pub)).sort(), ['from Cy', 'from Xan']);
  assert.equal((await message(C2, 'from Xan')).name, 'Xan', 'with the writer’s name');
  assert.equal((await message(C2, 'from Xan')).from, X.id.pk);
  assert.equal((await message(C2, 'from Cy')).reactions?.length, 1, 'and what people did with it');
  assert.equal(
    (await C2.db.messages(pub)).some((m) => m.text === 'taken back'),
    false,
    'what its writer took back stays gone',
  );
  await tick(200);
  assert.deepEqual(await texts(N, pub), [], 'someone let in later reads nothing from before their time');
  await A.groups.say(pub, 'to everyone');
  await until(async () => (await texts(N, pub)).includes('to everyone'), 'only from then on');

  await look(A, pub);
  assert.equal(at(r, addressOf(A, pub), KINDS.GROUP_PAST).length, 1, 'once is enough');
  assert.deepEqual((await texts(C2, pub)).sort(), ['from Cy', 'from Xan', 'to everyone']);
  for (const d of [A, C, C2, X, N]) d.stop();
});

test('it goes with the group when that moves again', async () => {
  const r = relay();
  const [ada, cy, xan, yul] = [person('Ada', { root: newRoot() }), person('Cy'), person('Xan'), person('Yul')];
  const [A, C, X, Y] = [await device(r, ada), await device(r, cy), await device(r, xan), await device(r, yul)];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X, Y]) await letIn(A, d, pub);
  await C.groups.say(pub, 'the first days');
  await until(async () => (await texts(A, pub)).length === 1, 'A has it');
  const first = { ...X.groups.entry(pub) };
  await A.groups.kick(pub, X.id.pk);
  await until(() => Y.groups.entry(pub).k !== first.k && C.groups.entry(pub).k !== first.k, 'the group has moved');
  wipe(r, first.w);
  await look(A, pub);
  await until(async () => at(r, addressOf(A, pub), KINDS.GROUP_PAST).length === 1, 'said again');
  await C.groups.say(pub, 'later');
  await until(async () => (await texts(A, pub)).length === 2, 'A has that too');
  await tick(200);
  const second = { ...Y.groups.entry(pub) };
  await A.groups.kick(pub, Y.id.pk);
  await until(() => C.groups.entry(pub).k !== second.k, 'moved once more');
  wipe(r, second.w);
  await look(A, pub);
  await until(() => at(r, addressOf(A, pub), KINDS.GROUP_PAST).length === 2, 'one event for each key it was said under');
  const { open } = await import('../../shared/events.js');
  const again = await Promise.all(at(r, addressOf(A, pub), KINDS.GROUP_PAST).map((ev) => open(hexToBytes(first.k), ev.content).catch(() => open(hexToBytes(second.k), ev.content))));
  assert.deepEqual(again.map((inner) => JSON.parse(inner.content).events.map((e) => e.content)).sort(), [['later'], ['the first days']], 'each message once');
  const C2 = await anew(r, cy, C);
  await until(async () => (await texts(C2, pub)).length === 2, 'both are there for a new device');
  assert.deepEqual((await texts(C2, pub)).sort(), ['later', 'the first days']);
  for (const d of [A, C, C2, X, Y]) d.stop();
});

test('only the host says things again, and only what their writers signed', async () => {
  const r = relay();
  const [ada, cy, mal] = [person('Ada', { root: newRoot() }), person('Cy'), person('Mal')];
  const [A, C, M] = [await device(r, ada), await device(r, cy), await device(r, mal)];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, M]) await letIn(A, d, pub);
  const g = M.groups.entry(pub);
  const address = addressOf(M, pub);
  const real = (sk, content, tags = [['h', pub]]) => sign({ kind: KINDS.GROUP_MESSAGE, content, tags, created_at: now() - 60 }, sk);
  const say = async (sk, events) => {
    const inner = sign({ kind: KINDS.GROUP_PAST, content: JSON.stringify({ names: {}, events }), tags: [['h', pub], ['at', address]] }, sk);
    r.publish(sign({ kind: KINDS.GROUP_PAST, content: await seal(hexToBytes(g.k), inner), tags: [] }, g.w));
  };
  await say(mal.sk, [real(mal.sk, 'said by a member')]);
  const forged = { ...real(mal.sk, 'not what was signed'), pubkey: C.id.pk };
  await say(ada.sk, [forged, { ...real(cy.sk, 'signed'), content: 'changed' }, real(cy.sk, 'from another group', [['h', 'f'.repeat(64)]]), null, 7, { id: 'x' }, real(cy.sk, 'really from Cy')]);
  await until(async () => (await texts(A, pub)).includes('really from Cy') && (await texts(C, pub)).includes('really from Cy'), 'the one that holds');
  await tick(200);
  for (const d of [A, C]) assert.deepEqual(await texts(d, pub), ['really from Cy']);
  for (const d of [A, C, M]) d.stop();
});
