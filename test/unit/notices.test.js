// DevBoard's notes (apps/notices/data/notices.js): which are shown. A note dated ahead of this device's clock waits for
// its time (0.34.3: until then a note dated years ahead stayed up for years, its lifetime counted from that date).
import assert from 'node:assert/strict';
import { test } from 'node:test';

const mem = new Map();
globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
mem.set('devboard.pow', '1'); // a low proof of work, so the test mines in no time

const { Notices, LIMITS } = await import('../../apps/notices/data/notices.js');
const { KINDS, now, sign } = await import('../../shared/events.js');
const { minePow } = await import('../../shared/pow.js');
const { bytesToHex, generateSecretKey, getPublicKey, hexToBytes } = await import('../../shared/nostr.mjs');

const note = async (created_at, title) => {
  const sk = bytesToHex(generateSecretKey());
  const template = {
    pubkey: getPublicKey(hexToBytes(sk)),
    kind: KINDS.DEVBOARD_POST,
    created_at,
    tags: [['d', title], ['expiration', String(created_at + 7 * 86_400)]],
    content: JSON.stringify({ type: 'hiring', title }),
  };
  return sign(await minePow(template, 1), sk);
};

test('a note dated far ahead is not shown until its time; one a few minutes ahead is', async () => {
  const net = { db: { subscribe: () => () => {}, query: async () => [] }, pool: { subscribe: () => ({ close() {} }) }, sync: { watch() {} } };
  const n = new Notices(net, { pk: 'a'.repeat(64) });
  const t = now();
  n.receive(await note(t - 60, 'today'));
  n.receive(await note(t + 300, 'clock a little fast'));
  n.receive(await note(t + 5 * 365 * 86_400, 'five years ahead'));
  const shown = n.visible(() => false).map((p) => p.data?.title ?? p.title);
  assert.deepEqual(shown.sort(), ['clock a little fast', 'today']);
  assert.ok(LIMITS.maxDays > 0);
});
