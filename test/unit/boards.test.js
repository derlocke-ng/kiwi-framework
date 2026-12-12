import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRoute, parseBoardInput, shareLink, boardHash, isPub } from '../../apps/boards/data/links.js';

const PUB = 'a1'.repeat(32);
const KEY = 'b2'.repeat(32);
const PRIV = 'c3'.repeat(32);
const BASE = 'https://example.github.io/weaponized-js/loadout/';

test('recognises nostr public keys (64 hex characters)', () => {
  assert.ok(isPub(PUB));
  assert.ok(!isPub(PUB + 'a'));
  assert.ok(!isPub(PUB.toUpperCase()));
  assert.ok(!isPub('npub1' + PUB));
});

test('parses routes', () => {
  assert.deepEqual(parseRoute(''), { name: 'home' });
  assert.deepEqual(parseRoute('#/'), { name: 'home' });
  assert.deepEqual(parseRoute('#/account'), { name: 'account' });
  assert.deepEqual(parseRoute('#/nope'), { name: 'notfound' });
  assert.deepEqual(parseRoute(`#/b/${PUB}`), { name: 'board', pub: PUB, w: null, k: null, relays: [] });
  assert.deepEqual(parseRoute(`#/b/${PUB}?k=${KEY}`), { name: 'board', pub: PUB, w: null, k: KEY, relays: [] });
  assert.deepEqual(parseRoute(`#/b/${PUB}?w=${PRIV}`), { name: 'board', pub: PUB, w: PRIV, k: null, relays: [] });
  assert.deepEqual(parseRoute(`#/b/${PUB}?w=${PRIV}&r=relay.example&r=localhost%3A7777`).relays, ['wss://relay.example', 'ws://localhost:7777'], 'hints: wss implied, ws for localhost');
});

test('ignores malformed secrets', () => {
  assert.deepEqual(parseRoute(`#/b/${PUB}?k=short&w=${PRIV}x`), { name: 'board', pub: PUB, w: null, k: null, relays: [] });
  assert.deepEqual(parseRoute(`#/b/${PUB}?r=https%3A%2F%2Fnot-a-relay&r=`).relays, [], 'a hint that is not a relay is dropped');
  assert.equal(parseRoute('#/b/not-a-key').name, 'notfound');
});

test('parses pasted links and bare addresses', () => {
  assert.equal(parseBoardInput(`${BASE}#/b/${PUB}?w=${PRIV}`).w, PRIV);
  assert.equal(parseBoardInput(`/b/${PUB}`).pub, PUB);
  assert.equal(parseBoardInput(`b/${PUB}?k=${KEY}`).k, KEY);
  assert.equal(parseBoardInput(`  ${PUB} `).pub, PUB);
  assert.equal(parseBoardInput('https://example.com/'), null);
  assert.equal(parseBoardInput(''), null);
});

test('builds share links', () => {
  const board = { pub: PUB, w: PRIV, k: KEY };
  assert.equal(shareLink(BASE, board, 'edit'), `${BASE}#/b/${PUB}?w=${PRIV}`);
  assert.equal(shareLink(BASE, board, 'view'), `${BASE}#/b/${PUB}?k=${KEY}`);
  assert.throws(() => shareLink(BASE, { pub: PUB, k: KEY }, 'edit'), /edit key/);
  assert.throws(() => shareLink(BASE, { pub: PUB }, 'view'), /read key/);
  assert.deepEqual(parseRoute(boardHash(board)), { name: 'board', pub: PUB, w: PRIV, k: null, relays: [] });
  const hinted = shareLink(BASE, board, 'edit', ['wss://a.example', 'ws://localhost:7000', 'wss://b.example', 'wss://c.example']);
  assert.equal(hinted, `${BASE}#/b/${PUB}?w=${PRIV}&r=a.example&r=localhost%3A7000&r=b.example`, 'at most three hints, without the scheme');
  assert.deepEqual(parseBoardInput(hinted).relays, ['wss://a.example', 'ws://localhost:7000', 'wss://b.example']);
});

test('the start page order: pinned first, then boards not sorted yet (newest first), then the sorted ones', async () => {
  const { Wallet } = await import('../../apps/boards/data/wallet.js');
  const published = [];
  const net = { db: null, pool: null, sync: { publish: async (ev) => published.push(ev), watch() {}, unwatch() {} } };
  const sk = '11'.repeat(32);
  const w = new Wallet({ sk, pk: 'aa'.repeat(32) }, net);
  const at = (pub, added, extra = {}) => w.entries.set(pub, { pub, added, ...extra });
  at('a', 1);
  at('b', 2);
  at('c', 3, { pinned: true });
  at('d', 4, { o: 1 });
  at('e', 5, { o: 0 });
  assert.deepEqual(w.list().map((e) => e.pub), ['c', 'b', 'a', 'e', 'd']);
  // the first move numbers the whole group as shown; later moves only touch the moved board
  await w.reorder(['b', 'e', 'a', 'd'], 'e');
  assert.deepEqual(w.list().map((e) => e.pub), ['c', 'b', 'e', 'a', 'd']);
  const before = published.length;
  await w.reorder(['b', 'a', 'e', 'd'], 'a');
  assert.equal(published.length, before + 1, 'one board, one event');
  assert.deepEqual(w.list().map((e) => e.pub), ['c', 'b', 'a', 'e', 'd']);
});

test('the wallet moves to the second secret: entries re-sealed in slots only that secret names, tombstones in the old ones', async () => {
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  try {
    const { Wallet } = await import('../../apps/boards/data/wallet.js');
    const { announceRoot, newRoot, selfKey, selfKey2 } = await import('../../shared/account.js');
    const { KINDS, makeAddressable, open, seal } = await import('../../shared/events.js');
    const { bytesToHex, generateSecretKey, getPublicKey, matchFilters } = await import('../../shared/nostr.mjs');
    const sk = bytesToHex(generateSecretKey());
    const pk = getPublicKey(Buffer.from(sk, 'hex'));
    const root = newRoot();
    const relay = []; // what the relay holds
    const device = () => {
      const events = [];
      const listeners = new Set();
      const published = [];
      const db = {
        put: async (ev) => {
          events.push(ev);
          for (const fn of listeners) fn(ev, 'hub');
        },
        query: async (filters) => events.filter((e) => matchFilters(filters, e)),
        subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
      };
      const pool = {
        subscribe: (filters, h) => {
          setTimeout(() => {
            for (const e of relay) if (matchFilters(filters, e)) h.onevent(e);
            h.oneose?.('wss://r');
          }, 5);
          return { close() {} };
        },
      };
      const sync = { publish: async (ev) => (published.push(ev), relay.push(ev), db.put(ev)), watch() {}, unwatch() {} };
      return { net: { db, pool, sync }, published };
    };
    const until = async (fn) => {
      for (let i = 0; i < 150 && !fn(); i++) await new Promise((r) => setTimeout(r, 20));
    };
    const dOf = (ev) => ev.tags.find((t) => t[0] === 'd')[1];
    // before 0.33: two boards kept in the first form
    const before = device();
    const w0 = new Wallet({ sk, pk }, before.net);
    await w0.start();
    await w0.upsert({ pub: PUB, w: PRIV, k: KEY, title: 'Packing', type: 'check' });
    await w0.upsert({ pub: 'cd'.repeat(32), k: KEY, title: 'Read only', type: 'note' });
    w0.stop();
    assert.deepEqual(before.published.map(dOf), [w0.slot(PUB), w0.slot('cd'.repeat(32))], 'slots anyone could compute from the board’s address');

    // a device with the second secret
    mem.clear();
    const A = device();
    const w = new Wallet({ sk, pk, root }, A.net);
    await w.start();
    await until(() => A.published.length >= 4);
    await w.moving;
    assert.equal(A.published.length, 4, 'each entry once in the second form, each old slot a tombstone');
    const slots2 = [w.slot2(PUB), w.slot2('cd'.repeat(32))];
    assert.deepEqual(A.published.filter((e) => slots2.includes(dOf(e))).length, 2);
    assert.notEqual(w.slot2(PUB), w.slot(PUB));
    const moved = A.published.find((e) => dOf(e) === w.slot2(PUB));
    assert.equal((await open(selfKey2(root), moved.content)).w, PRIV, 'the edit key came along');
    await assert.rejects(open(selfKey(sk), moved.content), 'and the nostr key’s own key does not open it');
    for (const old of A.published.filter((e) => !slots2.includes(dOf(e)))) assert.equal((await open(selfKey(sk), old.content)).moved, 2);
    assert.deepEqual(w.list().map((e) => e.title).sort(), ['Packing', 'Read only']);
    await w.upsert({ pub: PUB, title: 'Packing list' });
    assert.equal(dOf(A.published.at(-1)), w.slot2(PUB), 'a change goes to the second form');
    w.stop();

    // a device without the second secret: it keeps what it knew, reads nothing new, and catches up when the secret arrives
    mem.clear();
    mem.set(`loadout.wallet.${pk.slice(0, 16)}`, JSON.stringify({ [PUB]: { pub: PUB, w: PRIV, k: KEY, title: 'Packing', type: 'check', u: 1 } }));
    const B = device();
    const wb = new Wallet({ sk, pk }, B.net);
    await wb.start();
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(wb.list().map((e) => e.title), ['Packing'], 'the tombstones remove nothing, the second form is not readable here');
    assert.equal(B.published.length, 0);
    announceRoot(pk, root);
    await until(() => wb.list().length === 2);
    assert.deepEqual(wb.list().map((e) => e.title).sort(), ['Packing list', 'Read only']);
    assert.equal(B.published.length, 0, 'nothing left to move');
    wb.stop();
    assert.ok(seal && KINDS && makeAddressable);
  } finally {
    delete globalThis.localStorage;
  }
});
