// Account settings are one event per namespace and the newest wins, so a change waits for the relays'
// first answer and goes out on top of the newest event: a device that just started never puts back its old
// copy over what another device changed. A change made on a page that went away is published by the next.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};
const { AccountSettings } = await import('../../shared/settings.js');
const { KINDS, makeAddressable, open, seal } = await import('../../shared/events.js');
const { selfKey } = await import('../../shared/account.js');
const { bytesToHex, generateSecretKey, getPublicKey, matchFilters } = await import('../../shared/nostr.mjs');

const sk = bytesToHex(generateSecretKey());
const pk = getPublicKey(Buffer.from(sk, 'hex'));
const id = { sk, pk };

/** A device: its store, a relay subscription the test answers by hand, and what it published. */
function device() {
  const events = [];
  const listeners = new Set();
  const published = [];
  const subs = [];
  const db = {
    put: async (ev) => {
      events.push(ev);
      for (const fn of listeners) fn(ev, 'hub');
    },
    query: async (filters) => events.filter((e) => matchFilters(filters, e)),
    subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
  };
  const pool = { online: true, subscribe: (_f, handlers) => (subs.push(handlers), { close() {} }) };
  const sync = { publish: async (ev) => (published.push(ev), db.put(ev)) };
  return { net: { db, pool, sync }, published, relay: (ev) => subs.forEach((h) => h.onevent(ev)), eose: () => subs.forEach((h) => h.oneose?.('wss://r')) };
}

const event = async (data, at) => ({ ...makeAddressable(KINDS.SETTINGS, 'suite', await seal(selfKey(sk), data), sk), created_at: at });
const read = async (ev) => open(selfKey(sk), ev.content);
const until = async (fn) => {
  for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 20));
};

test('a change made before the relays answered goes out on top of the newest event, not over it', async () => {
  mem.clear();
  mem.set(`wjs.settings.suite.${pk.slice(0, 16)}`, JSON.stringify({ appOrder: ['loadout'], u: 1 })); // this device's old copy
  const B = device();
  const s = await new AccountSettings(id, B.net, 'suite').start();
  const writing = s.set({ devices: { b: { name: 'B', seen: 2 } } }); // the device records itself as it starts
  assert.deepEqual(s.get('devices'), { b: { name: 'B', seen: 2 } }, 'shown at once');
  assert.equal(B.published.length, 0, 'not published before the relays answered');
  const fromA = await event({ appOrder: ['pongjs', 'loadout'], u: 5 }, Math.floor(Date.now() / 1000));
  B.relay(fromA); // the other device's change arrives
  B.net.db.put(fromA);
  B.eose();
  await writing;
  assert.equal(B.published.length, 1);
  const sent = await read(B.published[0]);
  assert.deepEqual(sent.appOrder, ['pongjs', 'loadout'], 'the other device’s change is kept');
  assert.deepEqual(sent.devices, { b: { name: 'B', seen: 2 } }, 'and this one’s is added');
  assert.deepEqual(s.get('appOrder'), ['pongjs', 'loadout']);
});

test('a change made on a page that went away before it was published goes out from the next page', async () => {
  mem.clear();
  const first = device();
  const s1 = await new AccountSettings(id, first.net, 'suite').start();
  s1.set({ lang: 'de' }); // the page goes away before the relays answer
  const next = device();
  const s2 = await new AccountSettings(id, next.net, 'suite').start();
  assert.equal(s2.get('lang'), 'de', 'the next page shows it');
  next.eose();
  await until(() => next.published.length > 0);
  assert.equal((await read(next.published[0])).lang, 'de', 'and publishes it');
});

test('two changes one after the other: the second is not lost when the page goes away while the first is being stored', async () => {
  mem.clear();
  const patchKey = `wjs.settings.suite.${pk.slice(0, 16)}.patch`;
  const A = device();
  // a store that takes its time: the test says when each publish is done
  const held = [];
  A.net.sync.publish = (ev) => new Promise((resolve) => held.push(() => (A.published.push(ev), A.net.db.put(ev).then(resolve))));
  const s = await new AccountSettings(id, A.net, 'suite').start();
  A.eose();
  await s.synced;
  s.set({ devices: { a: { name: 'A', seen: 1 } } }).catch(() => {}); // the device records itself the moment the relays answered
  await until(() => held.length === 1);
  s.set({ alias: 'ada', accountPk: 'f'.repeat(64) }).catch(() => {}); // and a moment later the account is named (a sign-in does both)
  assert.deepEqual(Object.keys(JSON.parse(mem.get(patchKey))).sort(), ['accountPk', 'alias', 'devices'], 'what no stored event carries yet is all in localStorage');
  held.shift()(); // the first is stored
  await until(() => held.length === 1); // the second is on its way, one after the other
  assert.deepEqual(Object.keys(JSON.parse(mem.get(patchKey))).sort(), ['accountPk', 'alias'], 'the second change is still there: it is not stored yet');
  assert.deepEqual(Object.keys(await read(A.published[0])).sort(), ['devices', 'u']);
  // the page goes away here (the second publish never ends); the next page finds the change and publishes it
  const next = device();
  next.relay(A.published[0]);
  await next.net.db.put(A.published[0]);
  const s2 = await new AccountSettings(id, next.net, 'suite').start();
  assert.equal(s2.get('alias'), 'ada', 'shown at once');
  next.eose();
  await until(() => next.published.length === 1);
  const sent = await read(next.published[0]);
  assert.equal(sent.alias, 'ada', 'the account’s name reaches the settings after all');
  assert.deepEqual(sent.devices, { a: { name: 'A', seen: 1 } }, 'on top of what the first page stored');
  await until(() => !mem.has(patchKey));
  assert.equal(mem.has(patchKey), false, 'nothing waits any more');
});

test('a change whose publish fails waits again, and goes out with the next one', async () => {
  mem.clear();
  const patchKey = `wjs.settings.suite.${pk.slice(0, 16)}.patch`;
  const A = device();
  const real = A.net.sync.publish;
  let fail = true;
  A.net.sync.publish = async (ev) => {
    if (fail) throw new Error('the store is full');
    return real(ev);
  };
  const s = await new AccountSettings(id, A.net, 'suite').start();
  A.eose();
  await assert.rejects(s.set({ lang: 'de' }), /store is full/);
  assert.equal(s.get('lang'), 'de', 'still shown');
  assert.deepEqual(JSON.parse(mem.get(patchKey)), { lang: 'de' }, 'and still waiting');
  fail = false;
  await s.set({ theme: 'dark' });
  assert.equal(A.published.length, 1);
  const sent = await read(A.published[0]);
  assert.deepEqual({ lang: sent.lang, theme: sent.theme }, { lang: 'de', theme: 'dark' });
  assert.equal(mem.has(patchKey), false);
});

test('a slow store: the relays’ answer counts once their events are stored and read, so a change does not go out over them', async () => {
  mem.clear();
  const B = device();
  const put = B.net.db.put;
  B.net.db.put = async (ev) => {
    await new Promise((r) => setTimeout(r, 200)); // a busy device: the store takes its time
    return put(ev);
  };
  const s = await new AccountSettings(id, B.net, 'suite').start();
  const writing = s.set({ devices: { b: { name: 'B', seen: 2 } } }); // a device signing in records itself
  const account = await event({ alias: 'ada', accountPk: 'f'.repeat(64), u: 5 }, Math.floor(Date.now() / 1000));
  B.relay(account);
  B.eose(); // the relay is done at once; the store is not
  await writing;
  const sent = await read(B.published.at(-1));
  assert.equal(sent.alias, 'ada', 'the account’s name stays in the newest version');
  assert.deepEqual(sent.devices, { b: { name: 'B', seen: 2 } });
});

// ---- the second form (0.33): sealed with a key from the person's second secret, at <namespace>/2 ----

const { announceRoot, newRoot, selfKey2 } = await import('../../shared/account.js');
const { migrateStray, secondForm } = await import('../../shared/settings.js');
const root = newRoot();
const rooted = { sk, pk, root };
const dOf = (ev) => ev.tags.find((t) => t[0] === 'd')[1];
const first = async (data, at, d = 'suite') => ({ ...makeAddressable(KINDS.SETTINGS, d, await seal(selfKey(sk), data), sk), created_at: at });
const second = async (data, at, d = 'suite', r = root) => ({ ...makeAddressable(KINDS.SETTINGS, secondForm(d), await seal(selfKey2(r), data), sk), created_at: at });
const read2 = async (ev, r = root) => open(selfKey2(r), ev.content);
const nowS = () => Math.floor(Date.now() / 1000);

test('with the second secret, what the first form holds moves to the second once the relays answered, and the first gets a tombstone', async () => {
  mem.clear();
  const A = device();
  const s = await new AccountSettings(rooted, A.net, 'suite').start();
  const old = await first({ appOrder: ['pongjs', 'loadout'], alias: 'ada', u: 5 }, nowS() - 60);
  A.relay(old);
  assert.equal(A.published.length, 0, 'nothing moves before the relays answered');
  A.eose();
  await until(() => A.published.length >= 2);
  await s.settling;
  assert.deepEqual(A.published.map(dOf), ['suite/2', 'suite'], 'the second form first, then the tombstone at the old address');
  const moved = await read2(A.published[0]);
  assert.deepEqual(moved.appOrder, ['pongjs', 'loadout']);
  assert.equal(moved.alias, 'ada');
  await assert.rejects(open(selfKey(sk), A.published[0].content), 'the nostr key’s own key does not open the second form');
  assert.deepEqual(Object.keys(await read(A.published[1])).sort(), ['moved', 'u'], 'the tombstone holds nothing of the settings');
  assert.equal((await read(A.published[1])).moved, 2);
  assert.ok(A.published[1].created_at >= old.created_at, 'and takes the old event’s place on a relay');
  assert.equal(s.get('alias'), 'ada');
  // a change from here on goes to the second form only
  await s.set({ lang: 'de' });
  assert.deepEqual(A.published.slice(2).map(dOf), ['suite/2']);
  assert.equal((await read2(A.published[2])).alias, 'ada');
  assert.equal((await read2(A.published[2])).lang, 'de');
  s.stop();
});

test('a device without the second secret is told the settings moved, writes nothing, and goes on once the secret is there', async () => {
  mem.clear();
  mem.set(`wjs.settings.suite.${pk.slice(0, 16)}`, JSON.stringify({ alias: 'ada', u: 5 })); // what it knew
  const B = device();
  const s = await new AccountSettings(id, B.net, 'suite').start();
  let told = 0;
  s.onChange(() => told++);
  B.relay(await first({ moved: 2, u: 9 }, nowS() - 10));
  B.relay(await second({ alias: 'ada', lang: 'fr', u: 8 }, nowS() - 11));
  B.eose();
  await s.synced;
  assert.equal(s.moved, true);
  assert.equal(s.blocked, true);
  assert.ok(told > 0, 'the page hears of it');
  assert.equal(s.get('alias'), 'ada', 'what it knew stays on screen');
  assert.equal(s.get('moved'), undefined, 'the tombstone is not content');
  await s.set({ theme: 'dark' });
  assert.equal(B.published.length, 0, 'no write: it would go to the old address, or over what it cannot read');
  announceRoot(pk, root); // the password was entered on this device
  await until(() => B.published.length >= 1);
  assert.equal(s.blocked, false);
  assert.equal(s.get('lang'), 'fr', 'the second form is read now');
  const sent = await read2(B.published[0]);
  assert.deepEqual([sent.alias, sent.lang, sent.theme], ['ada', 'fr', 'dark'], 'and the change that waited went out on top of it');
  assert.equal(dOf(B.published[0]), 'suite/2');
  assert.equal(B.published.length, 1, 'no second tombstone');
  s.stop();
});

test('the second form is the one read whatever the dates; a late write to the first form is buried again', async () => {
  mem.clear();
  const A = device();
  const s = await new AccountSettings(rooted, A.net, 'suite').start();
  A.relay(await second({ alias: 'ada', u: 5 }, nowS() - 100));
  A.relay(await first({ moved: 2, u: 6 }, nowS() - 99));
  A.eose();
  await s.synced;
  await s.settling;
  assert.equal(A.published.length, 0, 'nothing to move');
  // a device that had not heard of the move writes its old copy to the first form, later than everything
  A.relay(await first({ alias: 'old name', u: 50 }, nowS() - 5));
  await until(() => A.published.length >= 1);
  await s.settling;
  assert.equal(s.get('alias'), 'ada', 'not read');
  assert.equal(dOf(A.published[0]), 'suite');
  assert.equal((await read(A.published[0])).moved, 2, 'and a tombstone takes its place');
  s.stop();
});

test('settings sealed with another second secret: this device says so and writes nothing over them', async () => {
  mem.clear();
  const other = newRoot();
  const B = device();
  const s = await new AccountSettings(rooted, B.net, 'suite').start();
  B.relay(await second({ alias: 'ada', u: 5 }, nowS() - 10, 'suite', other));
  B.eose();
  await s.synced;
  assert.equal(s.locked, true);
  assert.equal(s.blocked, true);
  await s.set({ theme: 'dark' });
  assert.equal(B.published.length, 0);
  announceRoot(pk, other); // the account's own second secret arrives (the password was entered)
  await until(() => B.published.length >= 1);
  assert.equal(s.locked, false);
  assert.equal((await read2(B.published[0], other)).alias, 'ada');
  assert.equal((await read2(B.published[0], other)).theme, 'dark');
  s.stop();
});

test('every namespace moves, also those no page has open; one that a page has open moves itself', async () => {
  mem.clear();
  const events = [await first({ audience: 'friends', u: 3 }, nowS() - 50, 'feed'), await first({ breachCheck: true, u: 4 }, nowS() - 40, 'vault'), await first({ lang: 'de', u: 2 }, nowS() - 30, 'suite')];
  const A = device();
  // a relay that answers by itself, as a real one does
  A.net.pool.fetch = async (filters) => events.filter((e) => matchFilters(filters, e));
  A.net.pool.subscribe = (filters, h) => {
    setTimeout(() => {
      for (const e of events) if (matchFilters(filters, e)) h.onevent(e);
      h.oneose?.('wss://r');
    }, 5);
    return { close() {} };
  };
  const suite = await new AccountSettings(rooted, A.net, 'suite').start();
  const strays = await migrateStray(rooted, A.net);
  assert.deepEqual(strays.sort(), ['feed', 'vault'], 'the open one is left to its page');
  await suite.synced;
  await suite.settling;
  const by = (d) => A.published.filter((e) => dOf(e) === d);
  for (const d of ['feed', 'vault', 'suite']) {
    assert.equal(by(`${d}/2`).length, 1, `${d} is in the second form`);
    assert.equal((await read(by(d).at(-1))).moved, 2, `${d} has its tombstone`);
  }
  assert.equal((await read2(by('feed/2')[0])).audience, 'friends');
  assert.equal((await read2(by('vault/2')[0])).breachCheck, true);
  assert.deepEqual(await migrateStray(id, A.net), [], 'without the second secret nothing moves');
  suite.stop();
});

// ---- two second secrets for one key (two devices each made one): the account's counts ----

const { adoptRoot, onRoot, previousRoots } = await import('../../shared/account.js');
const { reclaimLocked } = await import('../../shared/settings.js');

test('a device that gives up its own second secret keeps it as a previous one, reads what it sealed with it and seals it again', async () => {
  mem.clear();
  const mineWas = newRoot();
  const accounts = newRoot();
  mem.set('wjs.identity', JSON.stringify({ sk, pk, root: mineWas }));
  const A = device();
  const s = await new AccountSettings({ sk, pk, root: mineWas }, A.net, 'suite').start();
  A.eose();
  await s.set({ lang: 'de' });
  assert.equal(A.published.length, 1);
  assert.equal((await read2(A.published[0], mineWas)).lang, 'de', 'sealed with the secret this device made');
  // the password is entered: the account's entry holds another secret, which takes this one's place
  const heard = [];
  const off = onRoot((...args) => heard.push(args));
  const next = adoptRoot(accounts);
  off();
  assert.equal(next.root, accounts);
  assert.deepEqual(previousRoots(next), [mineWas], 'the one it gave up is kept beside the key');
  assert.deepEqual(previousRoots(JSON.parse(mem.get('wjs.identity'))), [mineWas]);
  assert.deepEqual(heard, [[pk, accounts, [mineWas]]]);
  await until(() => A.published.length >= 2);
  await s.settling;
  assert.equal(s.locked, false);
  assert.equal(dOf(A.published[1]), 'suite/2');
  assert.equal((await read2(A.published[1], accounts)).lang, 'de', 'sealed again with the account’s');
  await assert.rejects(read2(A.published[1], mineWas));
  assert.equal(s.get('lang'), 'de');
  s.stop();
  // the same on that device's next page, which starts with both
  mem.delete(`wjs.settings.suite.${pk.slice(0, 16)}`);
  const B = device();
  const s2 = await new AccountSettings(next, B.net, 'suite').start();
  B.relay(await second({ lang: 'fr', u: Date.now() + 5 }, nowS() + 5, 'suite', mineWas)); // another event under the old secret
  B.eose();
  await until(() => B.published.length >= 1);
  assert.equal(s2.locked, false);
  assert.equal(s2.get('lang'), 'fr');
  assert.equal((await read2(B.published[0], accounts)).lang, 'fr');
  s2.stop();
});

test('settings sealed with a secret no device has any more: this device’s copy goes over them only when the person says so', async () => {
  mem.clear();
  mem.set(`wjs.settings.suite.${pk.slice(0, 16)}`, JSON.stringify({ alias: 'ada', u: 5 })); // what this device knew
  const gone = newRoot();
  const B = device();
  const s = await new AccountSettings(rooted, B.net, 'suite').start();
  B.relay(await second({ alias: 'ada', lang: 'fr', u: 9 }, nowS() - 10, 'suite', gone));
  B.eose();
  await s.synced;
  assert.equal(s.locked, true);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(B.published.length, 0, 'nothing happens by itself');
  await reclaimLocked('f'.repeat(64));
  assert.equal(B.published.length, 0, 'nor for another key');
  await reclaimLocked(pk);
  assert.equal(s.locked, false);
  assert.equal(B.published.length, 1);
  assert.equal(dOf(B.published[0]), 'suite/2');
  assert.equal((await read2(B.published[0])).alias, 'ada', 'what this device had, sealed with the secret that counts');
  s.stop();
});
