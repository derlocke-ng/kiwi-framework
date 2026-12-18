// Audiences (shared/audiences.js): keys derived per audience and epoch, the current key handed to the
// members who lack it, a new epoch when someone leaves, keys given to me kept per author and checked.
// Since 0.34 the keys come from the second secret: one new epoch for an audience from before, a device without
// the secret that cannot derive them, one more epoch when the last reader who got the key in a plain wrap has a
// post-quantum key, and the keys of a second secret that gave way, kept for every device.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};
const { announceRoot, newRoot } = await import('../../shared/account.js');
const { Audiences, audienceKey, audienceKey2 } = await import('../../shared/audiences.js');
const { KINDS, keyId, seal, open } = await import('../../shared/events.js');
const { bytesToHex, generateSecretKey, getPublicKey, hexToBytes, matchFilters } = await import('../../shared/nostr.mjs');

const person = () => {
  const sk = bytesToHex(generateSecretKey());
  return { sk, pk: getPublicKey(hexToBytes(sk)) };
};

/** The hub's network for the settings, answered by hand; an inbox that records what it was asked to send. */
function world({ friends = [], circles = [], blocked = [] } = {}) {
  const events = [];
  const listeners = new Set();
  const subs = [];
  const db = {
    put: async (ev) => {
      events.push(ev);
      for (const fn of listeners) fn(ev, 'hub');
    },
    query: async (filters) => events.filter((e) => matchFilters(filters, e)),
    subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
  };
  const net = { db, pool: { online: true, subscribe: (_f, h) => (subs.push(h), { close() {} }) }, sync: { publish: async (ev) => db.put(ev) } };
  const sent = [];
  const handlers = new Map();
  const inbox = {
    onRumor: (kind, fn) => (handlers.set(kind, fn), () => handlers.delete(kind)),
    sendRumor: async (pk, kind, body, options) => sent.push({ pk, kind, body, options }),
    deliver: (rumor) => handlers.get(rumor.kind)?.(rumor),
  };
  const people = {
    list: friends,
    circles,
    listeners: new Set(),
    friends() {
      return this.list.map((pk) => ({ pk }));
    },
    isFriend(pk) {
      return this.list.includes(pk);
    },
    membersOf(id) {
      return this.circles.find((c) => c.id === id)?.members || [];
    },
    onChange(fn) {
      this.listeners.add(fn);
      return () => this.listeners.delete(fn);
    },
  };
  return {
    net,
    sent,
    inbox,
    people,
    isBlocked: (pk) => blocked.includes(pk),
    relay: (ev) => subs.forEach((h) => h.onevent?.(ev)),
    eose: () => subs.forEach((h) => h.oneose?.('wss://r')),
  };
}

async function started(me, w) {
  const a = new Audiences(me, w.net, { inbox: w.inbox, people: w.people, isBlocked: w.isBlocked });
  const ready = a.start();
  await ready;
  w.eose();
  await a.settings.synced;
  return a;
}

test('keys are derived per audience and epoch, the same on every device, and named by their hash', () => {
  const me = person();
  const k1 = audienceKey(me.sk, 'friends', 1);
  assert.deepEqual(audienceKey(me.sk, 'friends', 1), k1, 'deterministic');
  assert.notDeepEqual(audienceKey(me.sk, 'friends', 2), k1, 'another epoch, another key');
  assert.notDeepEqual(audienceKey(me.sk, 'me', 1), k1, 'another audience, another key');
  assert.notDeepEqual(audienceKey(person().sk, 'friends', 1), k1, 'another person, another key');
  assert.match(keyId(k1), /^[0-9a-f]{16}$/);
});

test('the first post to friends starts epoch 1 and hands its key to every friend once; a new friend gets it later', async () => {
  mem.clear();
  const me = person();
  const [b, c, d] = [person(), person(), person()];
  const w = world({ friends: [b.pk, c.pk] });
  const a = await started(me, w);
  const cur = await a.current('friends');
  assert.equal(cur.epoch, 1);
  assert.equal(cur.kid, keyId(cur.k));
  assert.deepEqual(w.sent.map((s) => s.pk).sort(), [b.pk, c.pk].sort(), 'to each friend');
  assert.ok(w.sent.every((s) => s.kind === KINDS.AUDIENCE_KEY && s.body.kid === cur.kid && s.body.k === bytesToHex(cur.k)));
  assert.ok(w.sent.every((s) => s.options.self === false && s.options.wait === false), 'not to my own devices; stored and owed, not awaited');
  await a.current('friends');
  assert.equal(w.sent.length, 2, 'nobody gets it twice');
  w.people.list = [b.pk, c.pk, d.pk];
  await a.reconcileAll();
  assert.deepEqual(
    w.sent.slice(2).map((s) => s.pk),
    [d.pk],
    'a new friend gets the current key, and reads what was posted under it',
  );
  assert.equal(a.epoch('friends'), 1, 'no new epoch for someone joining');
  a.stop();
});

test('someone leaving starts a new epoch, whose key goes to those still in; I keep every key I used', async () => {
  mem.clear();
  const me = person();
  const [b, c] = [person(), person()];
  const w = world({ friends: [b.pk, c.pk] });
  const a = await started(me, w);
  const first = await a.current('friends');
  w.people.list = [b.pk]; // c is unfriended
  const second = await a.current('friends');
  assert.equal(second.epoch, 2);
  assert.notEqual(second.kid, first.kid);
  assert.deepEqual(
    w.sent.slice(2).map((s) => s.pk),
    [b.pk],
    'only b gets the new key',
  );
  assert.deepEqual(a.key(me.pk, first.kid), first.k, 'my old posts still open for me');
  assert.deepEqual(a.key(me.pk, second.kid), second.k);
  assert.equal(a.audienceOf(second.kid), 'friends');
  a.stop();
});

test('a circle is an audience of its own; blocking someone takes them out like unfriending', async () => {
  mem.clear();
  const me = person();
  const [b, c] = [person(), person()];
  const blocked = [];
  const w = world({ friends: [b.pk, c.pk], circles: [{ id: 'grow', members: [b.pk, c.pk] }], blocked });
  const a = await started(me, w);
  const circle = await a.current('c:grow');
  assert.equal(a.audienceOf(circle.kid), 'c:grow');
  assert.equal(w.sent.length, 2);
  blocked.push(c.pk);
  const next = await a.current('c:grow');
  assert.equal(next.epoch, 2, 'a blocked member is out');
  assert.deepEqual(w.sent.at(-1).pk, b.pk);
  const mine = await a.current('me');
  assert.equal(w.sent.length, 3, '"only me" goes to nobody');
  assert.equal(a.audienceOf(mine.kid), 'me');
  await assert.rejects(a.current('everyone'), /no such audience/);
  a.stop();
});

test('keys given to me are checked and kept per author; strangers’ and my own copies are handled', async () => {
  mem.clear();
  const me = person();
  const [x, y] = [person(), person()];
  const w = world({ friends: [x.pk], blocked: [y.pk] });
  const a = await started(me, w);
  const k = audienceKey(x.sk, 'friends', 1);
  const kid = keyId(k);
  w.inbox.deliver({ kind: KINDS.AUDIENCE_KEY, pubkey: x.pk, content: JSON.stringify({ kid, k: bytesToHex(k) }) });
  await a.taking;
  assert.deepEqual(a.key(x.pk, kid), k);
  assert.ok(a.hasKeysFrom(x.pk));
  const sealed = await seal(k, { text: 'hi' });
  assert.deepEqual(await open(a.key(x.pk, kid), sealed), { text: 'hi' }, 'and it opens what x sealed');
  // a key that is not what it says
  const other = audienceKey(x.sk, 'friends', 2);
  w.inbox.deliver({ kind: KINDS.AUDIENCE_KEY, pubkey: x.pk, content: JSON.stringify({ kid: '0000000000000000', k: bytesToHex(other) }) });
  // from someone blocked, from myself, garbage
  w.inbox.deliver({ kind: KINDS.AUDIENCE_KEY, pubkey: y.pk, content: JSON.stringify({ k: bytesToHex(audienceKey(y.sk, 'friends', 1)) }) });
  w.inbox.deliver({ kind: KINDS.AUDIENCE_KEY, pubkey: me.pk, content: JSON.stringify({ k: bytesToHex(other) }) });
  w.inbox.deliver({ kind: KINDS.AUDIENCE_KEY, pubkey: x.pk, content: 'not json' });
  await a.taking;
  assert.equal(a.key(x.pk, keyId(other)), null, 'a mislabelled key is dropped');
  assert.equal(a.hasKeysFrom(y.pk), false, 'nothing from someone blocked');
  assert.deepEqual(Object.keys(a.settings.get(`got:${x.pk}`)), [kid]);
  // only the last twelve per author
  for (let e = 2; e <= 15; e++) {
    const ke = audienceKey(x.sk, 'friends', e);
    w.inbox.deliver({ kind: KINDS.AUDIENCE_KEY, pubkey: x.pk, content: JSON.stringify({ k: bytesToHex(ke) }) });
  }
  await a.taking;
  assert.equal(Object.keys(a.settings.get(`got:${x.pk}`)).length, 12);
  assert.equal(a.key(x.pk, kid), null, 'the oldest went');
  assert.ok(a.key(x.pk, keyId(audienceKey(x.sk, 'friends', 15))), 'the newest stayed');
  a.stop();
});

test('keys that arrive before the settings are read wait for them', async () => {
  mem.clear();
  const me = person();
  const x = person();
  const w = world();
  const a = new Audiences(me, w.net, { inbox: w.inbox, people: w.people, isBlocked: w.isBlocked });
  const k = audienceKey(x.sk, 'me', 1);
  w.inbox.deliver({ kind: KINDS.AUDIENCE_KEY, pubkey: x.pk, content: JSON.stringify({ k: bytesToHex(k) }) }); // the inbox replays before start()
  await a.start();
  w.eose();
  await a.taking;
  assert.deepEqual(a.key(x.pk, keyId(k)), k);
  a.stop();
});

// ---- the second secret (0.34) ----

test('with the second secret an audience’s key comes from it, from its first epoch; a device without the secret cannot make it', async () => {
  mem.clear();
  const me = { ...person(), root: newRoot() };
  const b = person();
  const w = world({ friends: [b.pk] });
  const a = await started(me, w);
  const cur = await a.current('friends');
  assert.equal(cur.epoch, 1);
  assert.equal(a.rootFrom('friends'), 1, 'the settings say from which epoch on');
  assert.deepEqual(cur.k, audienceKey2(me.root, 'friends', 1));
  assert.notDeepEqual(cur.k, audienceKey(me.sk, 'friends', 1), 'not the key the nostr secret key gives');
  assert.notDeepEqual(audienceKey2(newRoot(), 'friends', 1), cur.k, 'another secret, another key');
  assert.notDeepEqual(audienceKey2(me.root, 'friends', 2), cur.k);
  assert.notDeepEqual(audienceKey2(me.root, 'me', 1), cur.k);
  assert.deepEqual(a.key(me.pk, cur.kid), cur.k);
  assert.equal(w.sent[0].body.k, bytesToHex(cur.k), 'which is what the friend gets');
  // the same key on a device that was signed in before the account had its second secret
  const phone = await started({ sk: me.sk, pk: me.pk }, w);
  assert.equal(phone.key(me.pk, cur.kid), null);
  await assert.rejects(phone.current('friends'), (err) => err.code === 'audience.needsSecret');
  assert.equal(w.sent.length, 1, 'and hands nothing out');
  for (const x of [a, phone]) x.stop();
});

test('an audience from before gets one new epoch, the first whose key comes from the second secret; what was posted before still opens', async () => {
  mem.clear();
  const me = person();
  const [b, c] = [person(), person()];
  const w = world({ friends: [b.pk, c.pk] });
  const a = await started(me, w);
  const before = await a.current('friends');
  assert.deepEqual(before.k, audienceKey(me.sk, 'friends', 1), 'as 0.33 derived it');
  assert.equal(a.rootFrom('friends'), 0);
  // the second secret arrives (the password entered, a device key's first sync)
  const root = newRoot();
  announceRoot(me.pk, root);
  await a.settings.settling;
  await a.reconcileAll();
  assert.equal(a.epoch('friends'), 2);
  assert.equal(a.rootFrom('friends'), 2);
  const after = await a.current('friends');
  assert.equal(after.epoch, 2, 'one new epoch, not one per look');
  assert.deepEqual(after.k, audienceKey2(root, 'friends', 2));
  assert.deepEqual(w.sent.slice(2).map((s) => s.pk).sort(), [b.pk, c.pk].sort(), 'its key goes to every member');
  assert.ok(w.sent.slice(2).every((s) => s.body.kid === after.kid));
  assert.deepEqual(a.key(me.pk, before.kid), before.k, 'the first epoch is still derived the old way');
  assert.deepEqual(a.key(me.pk, after.kid), after.k);
  await a.reconcileAll();
  assert.equal(w.sent.length, 4, 'and nothing more goes out');
  // a friend added after that reads what was posted before it too: the new epoch began for no one's leaving, so
  // the friend is given the key from before and the new one, the older first
  const d = person();
  w.people.list = [b.pk, c.pk, d.pk];
  await a.reconcileAll();
  assert.deepEqual(w.sent.slice(4).map((s) => [s.pk, s.body.kid]), [[d.pk, before.kid], [d.pk, after.kid]]);
  assert.equal(a.epoch('friends'), 2, 'no new epoch for someone joining');
  assert.equal(a.settings.get('m:friends'), 1, 'the membership began with the first epoch');
  // someone leaves: the membership begins anew, and who comes after that is given nothing from before
  w.people.list = [b.pk, d.pk];
  const third = await a.current('friends');
  assert.equal(third.epoch, 3);
  assert.equal(a.settings.get('m:friends'), 3);
  assert.deepEqual(w.sent.slice(6).map((s) => [s.pk, s.body.kid]).sort(), [[b.pk, third.kid], [d.pk, third.kid]].sort(), 'those still in get the new key alone');
  const e = person();
  w.people.list = [b.pk, d.pk, e.pk];
  await a.reconcileAll();
  assert.deepEqual(w.sent.slice(8).map((s) => [s.pk, s.body.kid]), [[e.pk, third.kid]], 'not the keys of what the one who left could read');
  // the next page, with the secret from the start, derives the same
  const again = await started({ ...me, root }, w);
  assert.deepEqual((await again.current('friends')).k, third.k);
  assert.deepEqual(again.key(me.pk, before.kid), before.k);
  assert.deepEqual(again.key(me.pk, after.kid), after.k);
  for (const x of [a, again]) x.stop();
});

test('a key that went out in a plain wrap: remembered, and one more epoch starts the day everyone who got it that way has a post-quantum key', async () => {
  mem.clear();
  const me = { ...person(), root: newRoot() };
  const [b, c] = [person(), person()];
  const w = world({ friends: [b.pk, c.pk] });
  const keyed = new Set([b.pk]); // b has updated, c has not
  w.inbox.pq = { known: (pk) => keyed.has(pk) };
  w.inbox.sendRumor = async (pk, kind, body, options) => {
    w.sent.push({ pk, kind, body, options });
    return { pq: keyed.has(pk), signed: keyed.has(pk) };
  };
  const a = await started(me, w);
  const first = await a.current('friends');
  assert.deepEqual(a.settings.get('to:friends').plain, [c.pk]);
  assert.equal(a.settings.get('to:friends').kid, first.kid);
  assert.deepEqual(a.sealing('friends'), { moved: true, readers: 2, plain: 1 });
  await a.reconcileAll();
  assert.equal(a.epoch('friends'), 1, 'as long as c has no key, another epoch would go out the same way');
  keyed.add(c.pk); // c updates
  await a.reconcileAll();
  assert.equal(a.epoch('friends'), 2);
  const second = await a.current('friends');
  assert.deepEqual(w.sent.slice(2).map((s) => s.pk).sort(), [b.pk, c.pk].sort());
  assert.ok(w.sent.slice(2).every((s) => s.body.kid === second.kid));
  assert.equal(a.settings.get('to:friends').plain, undefined, 'nobody got this one in a plain wrap');
  assert.deepEqual(a.sealing('friends'), { moved: true, readers: 2, plain: 0 });
  await a.reconcileAll();
  assert.equal(a.epoch('friends'), 2);
  assert.equal(w.sent.length, 4);
  // a friend added after that is given both keys: nobody left, so what was posted under the first is theirs to read
  const d = person();
  keyed.add(d.pk);
  w.people.list = [b.pk, c.pk, d.pk];
  await a.reconcileAll();
  assert.deepEqual(w.sent.slice(4).map((s) => [s.pk, s.body.kid]), [[d.pk, first.kid], [d.pk, second.kid]]);
  assert.equal(a.epoch('friends'), 2);
  a.stop();
});

test('a second secret that gave way: the keys it gave are kept for every device, and the members get the key that counts', async () => {
  mem.clear();
  const me = person();
  const b = person();
  const w = world({ friends: [b.pk] });
  const mine = newRoot(); // the secret this device made itself
  const accounts = newRoot(); // the one the account holds
  const x = await started({ ...me, root: mine }, w);
  const posted = await x.current('friends'); // something was posted under this key
  assert.deepEqual(posted.k, audienceKey2(mine, 'friends', 1));
  x.stop();
  // the account's secret takes its place on this device (shared/account.js adoptRoot keeps the old one)
  const y = await started({ ...me, root: accounts, prevRoots: [mine] }, w);
  await y.settings.settling;
  await y.reconcileAll();
  assert.deepEqual(y.key(me.pk, posted.kid), posted.k, 'this device still opens what it posted');
  assert.equal(y.settings.get('kept')[posted.kid].k, bytesToHex(posted.k), 'and keeps the key in the settings');
  const now = await y.current('friends');
  assert.deepEqual(now.k, audienceKey2(accounts, 'friends', 1), 'the same epoch, the key of the secret that counts');
  assert.equal(w.sent.at(-1).body.kid, now.kid, 'which the member gets, having had the other');
  assert.equal(w.sent.length, 2);
  // a device that only ever had the account's secret opens both
  const z = await started({ ...me, root: accounts }, w);
  assert.deepEqual(z.key(me.pk, posted.kid), posted.k);
  assert.deepEqual(z.key(me.pk, now.kid), now.k);
  assert.equal(z.audienceOf(posted.kid), 'friends');
  for (const d of [y, z]) d.stop();
});

// ---- a device that has just signed in (0.34.1) ----

test('a device that has just signed in: the keys an author gave me long ago are not written over by the few that arrive first', async () => {
  mem.clear();
  const me = person();
  const x = person();
  const w1 = world({ friends: [x.pk] });
  const a1 = await started(me, w1);
  // over the months x gave me three keys (someone left x's friends twice)
  const old = [1, 2, 3].map((e) => audienceKey(x.sk, 'friends', e));
  for (const k of old) w1.inbox.deliver({ kind: KINDS.AUDIENCE_KEY, pubkey: x.pk, content: JSON.stringify({ k: bytesToHex(k) }) });
  await a1.taking;
  assert.equal(Object.keys(a1.settings.get(`got:${x.pk}`)).length, 3);
  const settings = (await w1.net.db.query([{ kinds: [KINDS.SETTINGS] }])).at(-1); // the account's settings as the relays hold them
  a1.stop();

  // another device signs in: nothing in its browser, and the relay hands its inbox the wraps of the last 30 days,
  // among them x's newest key, before it has said anything about the settings
  mem.clear();
  const w2 = world({ friends: [x.pk] });
  const a2 = new Audiences(me, w2.net, { inbox: w2.inbox, people: w2.people, isBlocked: w2.isBlocked });
  await a2.start();
  const recent = audienceKey(x.sk, 'friends', 4);
  w2.inbox.deliver({ kind: KINDS.AUDIENCE_KEY, pubkey: x.pk, content: JSON.stringify({ k: bytesToHex(recent) }) });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(a2.key(x.pk, keyId(recent)), null, 'not taken before the account’s keys are here');
  assert.equal((await w2.net.db.query([{ kinds: [KINDS.SETTINGS] }])).length, 0, 'and nothing written');
  w2.relay(settings);
  w2.eose();
  await a2.taking;
  for (const k of [...old, recent]) assert.deepEqual(a2.key(x.pk, keyId(k)), k, 'every key x ever gave me opens, and the new one');
  assert.equal(Object.keys(a2.settings.get(`got:${x.pk}`)).length, 4);
  a2.stop();
});
