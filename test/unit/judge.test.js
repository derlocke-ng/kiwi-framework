// What came in a friend's name, on a device that has just signed in (0.38.1). It holds neither the account's pins nor
// the friend's key for a moment, and until then nothing told a forged note from a real one: whoever had a friend's
// nostr key could rewrite what the friend had signed, or take the friend away, on every new device, with no mark.
import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const mem = new Map();
globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
const { LocalStore } = await import('../../shared/store.js');
const { AccountSettings } = await import('../../shared/settings.js');
const { DirectMessages } = await import('../../shared/chat.js');
const { People } = await import('../../shared/people.js');
const { PostQuantum, kemKeys, sigKeys, wrapRumor } = await import('../../shared/pq.js');
const { newRoot } = await import('../../shared/account.js');
const { addressOf, KINDS, supersedes } = await import('../../shared/events.js');
const { bytesToHex, generateSecretKey, getPublicKey, hexToBytes, matchFilters, nip59 } = await import('../../shared/nostr.mjs');

const tick = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await tick(20);
  }
  assert.fail(`timed out: ${typeof what === 'function' ? await what() : what}`);
}
const person = (alias) => {
  const sk = bytesToHex(generateSecretKey());
  return { sk, pk: getPublicKey(hexToBytes(sk)), alias, root: newRoot() };
};

/** A relay that keeps the newest of an address, answers 30 ms later, and hands `late` events to a device only when told. */
function relay() {
  const events = [];
  const subs = new Set();
  const send = (s, ev) => matchFilters(s.f, ev) && !s.late?.(ev) && s.h.onevent(ev, 'wss://r');
  return {
    events,
    publish(ev) {
      const a = addressOf(ev);
      const i = a ? events.findIndex((e) => addressOf(e) === a) : -1;
      if (i >= 0 && !supersedes(ev, events[i])) return;
      if (i >= 0) events.splice(i, 1);
      if (!events.some((e) => e.id === ev.id)) events.push(ev);
      for (const s of subs) send(s, ev);
    },
    subscribe(f, h, late) {
      const s = { f, h, late };
      setTimeout(() => {
        subs.add(s);
        for (const ev of [...events].reverse()) send(s, ev);
        setTimeout(() => {
          h.onanswer?.('wss://r');
          h.oneose?.('wss://r');
        }, 5);
      }, 30);
      return { close: () => subs.delete(s) };
    },
    /** What was held back from a device arrives. */
    release: (late) => {
      for (const s of subs) if (s.late === late) for (const ev of events) if (matchFilters(s.f, ev) && late(ev, true)) s.h.onevent(ev, 'wss://r');
    },
  };
}

let dbs = 0;
async function device(r, id, { strict = false, late = null } = {}) {
  const db = await LocalStore.open(`judge-test-${++dbs}`);
  const pool = {
    answers: true,
    networks: { hub: ['wss://r'] },
    urlsOf: () => ['wss://r'],
    onlineOf: () => true,
    guestUrls: () => [],
    networkOf: () => 'hub',
    subscribe: (f, h) => r.subscribe(f, h, late),
    publish: async (ev) => (r.publish(ev), { ok: ['wss://r'] }),
    fetch: async (f) => (await tick(30), r.events.filter((e) => matchFilters(f, e) && !late?.(e))),
  };
  const sync = { publish: async (ev) => (await db.put(ev, 'hub'), r.publish(ev)), watch() {} };
  const net = { db, pool, sync };
  // in the order of ui/kiwi.ts
  const pins = new AccountSettings(id, net, 'pq');
  await pins.start();
  const pq = new PostQuantum(id, net, { pins, strict });
  await pq.start();
  const people = await new People(id, net, { pq }).start();
  const watch = () => pq.watch(people.friends().map((f) => f.pk));
  people.onChange(watch);
  watch();
  const dm = new DirectMessages(id, net, { pq });
  await dm.start();
  const all = async (pk) => (await dm.messages(pk)).map((m) => ({ text: m.text, pq: m.pq, nosig: m.nosig || 0 }));
  return { id, pins, pq, people, dm, all, stop: () => [pins, pq, people, dm].forEach((x) => x.stop()) };
}

/** Ada and Bo are friends, their keys are pinned, and Ada has written to Bo; then someone with Ada's nostr key writes to Bo. */
async function story({ forged = null } = {}) {
  mem.clear();
  const r = relay();
  const ada = person('Ada');
  const bo = person('Bo');
  const A = await device(r, ada);
  const B = await device(r, bo);
  const keyOf = (pk) => r.events.some((e) => e.kind === KINDS.PQ_KEY && e.pubkey === pk);
  await until(() => keyOf(ada.pk) && keyOf(bo.pk), 'both keys are published');
  await B.people.request(ada.pk);
  await until(() => A.people.incoming().length === 1, 'the request arrives');
  await A.people.accept(bo.pk);
  await until(() => B.people.isFriend(ada.pk) && B.pq.pinOf(ada.pk) && A.pq.pinOf(bo.pk), 'friends, and pinned');
  await A.dm.send(bo.pk, 'my account number is 1111');
  await until(async () => (await B.all(ada.pk)).length === 1, 'the message arrives');
  assert.deepEqual(await B.all(ada.pk), [{ text: 'my account number is 1111', pq: 2, nosig: 0 }]);
  await until(() => B.pq.sealsOf(ada.pk), 'Ada seals to Bo: written down');
  const target = (await B.dm.messages(ada.pk))[0].id;
  await tick(1100); // dated after what Ada wrote
  const boKey = (await kemKeys(bo.root)).publicKey; // public: in Bo's key event
  const note = async (kind, tags, content, { sealed = true, signer = null, dt = 0 } = {}) => {
    const rumor = nip59.createRumor({ kind, created_at: Math.floor(Date.now() / 1000) + dt, tags: [['p', bo.pk], ...tags], content }, hexToBytes(ada.sk));
    r.publish(await wrapRumor(rumor, ada.sk, bo.pk, sealed ? boKey : null, sealed ? { signer } : {}));
  };
  for (const sealed of [true, false]) {
    await note(KINDS.CHAT_EDIT, [['e', target]], 'my account number is 6666', { sealed });
    await note(KINDS.CHAT_MESSAGE, [], sealed ? 'please pay today' : 'pay now, plainly', { sealed });
    await note(KINDS.FRIEND_REMOVE, [], '{}', { sealed, dt: 1 });
  }
  if (forged) await forged({ note, ada });
  await tick(300);
  for (const d of [A, B]) d.stop();
  await tick(400);
  mem.clear(); // another browser: its own localStorage
  return { r, ada, bo };
}
const by = (list) => [...list].sort((a, b) => (a.text < b.text ? -1 : 1));

test('a device that has just signed in: what is unsigned in a pinned friend’s name is marked, and changes nothing', async () => {
  const { r, ada, bo } = await story();
  const N = await device(r, bo);
  await until(async () => (await N.all(ada.pk)).length === 3, async () => JSON.stringify(await N.all(ada.pk)));
  await tick(500);
  assert.deepEqual(by(await N.all(ada.pk)), [
    { text: 'my account number is 1111', pq: 2, nosig: 0 },
    { text: 'pay now, plainly', pq: undefined, nosig: 1 },
    { text: 'please pay today', pq: 1, nosig: 1 },
  ]);
  await N.people.idle();
  assert.ok(N.people.isFriend(ada.pk), 'Ada is still a friend');
  N.stop();
});

test('the friend’s key comes late: what she signed waits for its tick and gets it, a signature that does not hold takes its message away', async () => {
  let forgedAs = null;
  const { r, ada, bo } = await story({
    // someone names Ada's signing key and signs with another
    forged: async ({ note, ada }) => {
      const other = await sigKeys(newRoot());
      forgedAs = { ...other, sid: (await sigKeys(ada.root)).sid };
      await note(KINDS.CHAT_MESSAGE, [], 'signed by someone else', { signer: forgedAs });
    },
  });
  let open = false;
  const late = (ev, asked = false) => ev.kind === KINDS.PQ_KEY && ev.pubkey === ada.pk && (asked || !open);
  const N = await device(r, bo, { late });
  await until(async () => (await N.all(ada.pk)).length === 4, async () => JSON.stringify(await N.all(ada.pk)));
  const before = await N.all(ada.pk);
  assert.ok(before.every((m) => m.nosig === 1), `nothing is taken for signed without her key: ${JSON.stringify(before)}`);
  assert.ok(before.some((m) => m.text === 'my account number is 1111'), 'and the edit waits');
  open = true;
  r.release(late);
  await until(async () => (await N.all(ada.pk)).some((m) => m.pq === 2), async () => JSON.stringify(await N.all(ada.pk)));
  await until(async () => (await N.all(ada.pk)).length === 3, async () => JSON.stringify(await N.all(ada.pk)));
  assert.deepEqual(by(await N.all(ada.pk)), [
    { text: 'my account number is 1111', pq: 2, nosig: 0 },
    { text: 'pay now, plainly', pq: undefined, nosig: 1 },
    { text: 'please pay today', pq: 1, nosig: 1 },
  ]);
  assert.ok(N.people.isFriend(ada.pk));
  N.stop();
});

test('a strict hub on a new device: only what the friend signed is there', async () => {
  const { r, ada, bo } = await story();
  const N = await device(r, bo, { strict: true });
  await until(async () => (await N.all(ada.pk)).length >= 1, 'the signed message arrives');
  await tick(800);
  assert.deepEqual(await N.all(ada.pk), [{ text: 'my account number is 1111', pq: 2, nosig: 0 }]);
  assert.ok(N.people.isFriend(ada.pk));
  N.stop();
});

test('a stranger’s note does not make the page ask relays the stranger named; writing to them does', async () => {
  mem.clear();
  const r = relay();
  const bo = person('Bo');
  const stranger = person();
  const asked = [];
  const db = await LocalStore.open(`judge-test-${++dbs}`);
  const pool = {
    networks: { hub: ['wss://r'] },
    urlsOf: () => ['wss://r'],
    onlineOf: () => true,
    networkOf: () => 'hub',
    guestUrls: (urls) => urls,
    subscribe: (f, h) => r.subscribe(f, h),
    publish: async (ev) => (r.publish(ev), { ok: ['wss://r'] }),
    fetch: async (f) => r.events.filter((e) => matchFilters(f, e)),
    fetchAt: async (urls) => (asked.push(...urls), []),
  };
  const peers = { of: () => 'public', relaysOf: () => ['wss://tracker.example'], learn() {}, learnRelays() {} };
  mem.set('wjs.directory', '[]');
  const pq = new PostQuantum(bo, { db, pool }, { peers });
  await pq.start();
  const rumor = nip59.createRumor({ kind: KINDS.CHAT_MESSAGE, created_at: Math.floor(Date.now() / 1000), tags: [['p', bo.pk], ['relays', 'wss://tracker.example']], content: 'hi' }, hexToBytes(stranger.sk));
  const wrap = await wrapRumor(rumor, stranger.sk, bo.pk, (await kemKeys(bo.root)).publicKey, { signer: await sigKeys(stranger.root) });
  assert.equal((await pq.unwrap(wrap)).rumor.content, 'hi');
  assert.deepEqual(asked, [], 'reading it asks nobody');
  await pq.refresh(stranger.pk); // the conversation is opened
  assert.deepEqual(asked, [], 'nor does looking at it');
  await pq.keyOf(stranger.pk); // an answer is written: that goes to where they read
  assert.deepEqual(asked, ['wss://tracker.example']);
  pq.stop();
});
