// What other people write must not take a page down (0.38.1): a post, a comment, a note, a name in a room. Every one
// of these did until then: a date that is none, an object where a text belongs, a list nested thousands deep.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const mem = new Map();
globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
globalThis.addEventListener ??= () => {}; // a room says goodbye when its page goes
globalThis.removeEventListener ??= () => {};
mem.set('devboard.pow', '1'); // a low proof of work, so the test mines in no time

const { plainData, readJson, writtenAt } = await import('../../shared/util.js');
const { fmtDate, fmtDateTime, isoTime, relTime } = await import('../../shared/i18n.js');
const { KINDS, now, open, seal, sign } = await import('../../shared/events.js');
const { minePow } = await import('../../shared/pow.js');
const { bytesToHex, generateSecretKey, getPublicKey, hexToBytes } = await import('../../shared/nostr.mjs');
const { cleanDiary, cleanEntry } = await import('../../apps/feed/data/feed.js');
const { cleanListing } = await import('../../apps/market/data/market.js');
const { Notices } = await import('../../apps/notices/data/notices.js');
const { Room } = await import('../../shared/p2p.js');

test('JSON from others is data: no toString of its own, no __proto__, nothing nested without end', async () => {
  const v = readJson('{"text":{"toString":1,"valueOf":2,"a":"b"},"list":[{"toString":null}],"__proto__":{"admin":true},"n":1}');
  assert.equal(String(v.text), '[object Object]');
  assert.equal(String(v.list), '[object Object]');
  assert.equal(v.admin, undefined);
  assert.equal(Object.getPrototypeOf(v), Object.prototype);
  assert.equal(v.n, 1);
  let deep = 1;
  for (let i = 0; i < 3000; i++) deep = [deep];
  assert.doesNotThrow(() => String(plainData(deep)));
  // what is sealed comes out the same way
  const key = new Uint8Array(32).fill(7);
  const out = await open(key, await seal(key, JSON.parse('{"text":{"toString":1}}')));
  assert.doesNotThrow(() => String(out.text));
  assert.throws(() => readJson('no json'));
});

test('dates others write: a real one, not from years ahead; and no date takes a page down', () => {
  const t = Date.now();
  assert.equal(writtenAt(t - 1000), t - 1000);
  assert.equal(writtenAt(String(t - 1000)), t - 1000);
  assert.equal(writtenAt(t + 60_000), t + 60_000, 'a clock a minute fast');
  for (const bad of ['Infinity', Infinity, NaN, 1e300, t + 86_400_000, -5, 0, null, undefined, {}, [], 'soon']) assert.equal(writtenAt(bad), 0, String(bad));
  for (const bad of [Infinity, -Infinity, NaN, 1e300, 9e15]) {
    assert.equal(relTime(bad), '');
    assert.equal(fmtDate(bad), '');
    assert.equal(fmtDateTime(bad), '');
    assert.equal(isoTime(bad), undefined);
  }
  assert.ok(relTime(t - 3 * 86_400_000).length > 0);
});

test('entries, diaries and listings with a date that is none, or far ahead, count from when they arrived', () => {
  const year = Date.now() + 365 * 86_400_000;
  for (const at of ['Infinity', year]) {
    assert.equal(cleanEntry({ text: 'hi', at }).at, 0);
    const d = cleanDiary({ title: 'Diary', at, last: at });
    assert.equal(d.at, 0);
    assert.equal(d.last, 0);
    assert.equal(cleanListing({ title: 'Seeds', category: 'seeds', from: 'DE', at }).at, 0);
  }
});

test('a note that cannot be read keeps no board from opening', async () => {
  const t = now();
  const note = async (title, data) => {
    const sk = bytesToHex(generateSecretKey());
    const template = { pubkey: getPublicKey(hexToBytes(sk)), kind: KINDS.DEVBOARD_POST, created_at: t - 60, tags: [['d', title], ['expiration', String(t + 86_400)]], content: data };
    return sign(await minePow(template, 1), sk);
  };
  const held = [
    await note('a', '{"type":"hiring","title":"bad","text":{"toString":1}}'),
    await note('b', `{"type":"hiring","title":"bad tags","tags":[{"toString":1},${'['.repeat(3000)}${']'.repeat(3000)}]}`),
    await note('c', '{"type":"hiring","title":"good"}'),
  ];
  const net = { db: { subscribe: () => () => {}, query: async () => held }, pool: { subscribe: () => ({ close() {} }) }, sync: { watch() {} } };
  const n = await new Notices(net, { pk: 'a'.repeat(64) }).start();
  const shown = n.visible(() => false).map((p) => p.data?.title ?? p.title);
  assert.ok(shown.includes('good'), shown.join());
  n.stop();
});

test('a room: names are words, and only the other end of a channel ends it', async () => {
  const room = new Room({ pool: { publish: async () => {}, subscribe: () => ({ close() {} }) } }, { secret: 'a-room-secret-for-tests', role: 'peer' });
  await room.join().catch(() => {});
  try {
    const met = [];
    room.on('peer', (p) => met.push(p));
    const say = (info) => room.onPresence(getPublicKey(generateSecretKey()), { t: Date.now(), ...info });
    say({ role: { a: 1 }, name: { toString: 1 }, meta: 'x' });
    say({ role: 'sender', name: 'n'.repeat(500), meta: { big: 'x'.repeat(5000) } });
    say({ role: 'sender', name: 'Ada', meta: { hand: true } });
    say({ t: 'never', name: 'no time' });
    assert.deepEqual(
      met.map((p) => [p.role, p.name?.length ?? null, p.meta]),
      [
        [undefined, null, {}],
        ['sender', 80, {}],
        ['sender', 3, { hand: true }],
      ],
    );
    const closed = [];
    const honest = getPublicKey(generateSecretKey());
    room.channels.set('c1', { peer: honest, close: (why) => closed.push(why) });
    const bye = (from) => room.onMail(from, { type: 'bye', to: room.peerId, t: Date.now(), cid: 'c1' });
    bye(getPublicKey(generateSecretKey()));
    assert.deepEqual(closed, [], 'someone else in the room');
    bye(honest);
    assert.deepEqual(closed, ['bye']);
    room.channels.clear();
  } finally {
    await room.leave?.();
  }
});
