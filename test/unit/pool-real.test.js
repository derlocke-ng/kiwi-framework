// The real pool on real sockets, against the test relay: what a stand-in for a relay cannot show. nostr-tools calls a
// question's `onclose` when we close it ourselves, right after the answer, and 0.38.2's first form of fetchFrom took
// that for a relay that had broken off: every complete answer was "no answer", and an idle feed asked on and on.
import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { startRelay } from '../../scripts/nostr-relay.mjs';
import { sign } from '../../shared/events.js';
import { bytesToHex, generateSecretKey, matchFilters } from '../../shared/nostr.mjs';

globalThis.WebSocket = WebSocket;
globalThis.localStorage ||= { getItem: () => null, setItem() {}, removeItem() {} };
const { RelayPool, ScopedPool } = await import('../../shared/relays.js');
const { Pages, readAll, readBack } = await import('../../shared/paging.js');

const sk = bytesToHex(generateSecretKey());
const T = 1_700_000_000;
const posts = (n) => Array.from({ length: n }, (_, i) => sign({ kind: 1, created_at: T + i, tags: [], content: `post ${i}` }, sk));
const F = { kinds: [1] };

async function pooled(url, t) {
  const pool = new RelayPool([url]);
  const [key] = pool.urls;
  for (let i = 0; i < 200 && !pool.relays.get(key)?.relay.connected; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(pool.relays.get(key).relay.connected, 'connected');
  t.after(() => pool.close());
  return { pool, key };
}

test('a complete answer is an answer, also for whoever takes nothing else (strict)', async (t) => {
  const relay = await startRelay({ cap: 100 });
  t.after(() => relay.close());
  for (const ev of posts(230)) relay.store.add(ev);
  const { pool, key } = await pooled(relay.url, t);
  assert.equal((await pool.fetchFrom(key, [F], { strict: true })).length, 100);
  assert.equal((await pool.fetchFrom(key, [{ kinds: [7] }], { strict: true })).length, 0, 'nothing is an answer too');
  // read back past the relay's limit, and through a page's own view of the pool
  const seen = new Set();
  assert.equal(await readBack(pool, key, F, { onpage: (list) => list.forEach((ev) => seen.add(ev.id)) }), 0);
  assert.equal(seen.size, 230);
  const page = new ScopedPool(pool, 'hub');
  assert.deepEqual(await readAll(page, F).then((r) => [r.events.length, r.whole]), [230, true]);
  // a list whose first answer is all there is does not ask twice
  const pages = new Pages(page, [{ kinds: [7] }]);
  await pages.next(40, () => {});
  assert.equal(pages.done, true);
});

test('a relay that says nothing, or refuses the question, has not said that this is all', async (t) => {
  const events = posts(3);
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.on('listening', r));
  t.after(() => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  });
  wss.on('connection', (ws) =>
    ws.on('message', (m) => {
      const [what, id, filter] = JSON.parse(String(m));
      if (what !== 'REQ') return;
      for (const ev of events) if (matchFilters([filter], ev)) ws.send(JSON.stringify(['EVENT', id, ev]));
      if (filter.limit === 1) ws.send(JSON.stringify(['CLOSED', id, 'rate-limited: slow down']));
    }),
  );
  const { pool, key } = await pooled(`ws://127.0.0.1:${wss.address().port}`, t);
  await assert.rejects(pool.fetchFrom(key, [F], { ms: 300, strict: true }), /no answer/);
  await assert.rejects(pool.fetchFrom(key, [{ ...F, limit: 1 }], { ms: 5000, strict: true }), /no answer/);
  assert.equal((await pool.fetchFrom(key, [F], { ms: 300 })).length, 3, 'who asks loosely gets what came');
  const all = await readAll(pool, F, { ms: 300 });
  assert.equal(all.whole, false);
});
