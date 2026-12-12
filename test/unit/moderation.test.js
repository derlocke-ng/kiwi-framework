import test from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { bytesToHex } from '@noble/hashes/utils.js';
import { BlockList, buildBlockList, readBlockList, buildReport, REPORT_TYPES } from '../../shared/moderation.js';
import { KINDS } from '../../shared/events.js';

const key = () => bytesToHex(generateSecretKey());

test('a block list is a private NIP-51 mute list only its owner can read', async () => {
  const sk = key();
  const other = bytesToHex(generateSecretKey());
  const victim = getPublicKey(generateSecretKey());
  const event = buildBlockList([{ pubkey: victim, reason: 'spam' }], sk);
  assert.equal(event.kind, KINDS.MUTE_LIST);
  assert.ok(verifyEvent(event));
  assert.deepEqual(event.tags, [], 'nothing public');
  assert.ok(!event.content.includes(victim), 'the pubkey is not visible');
  assert.deepEqual(await readBlockList(event, sk), [{ pubkey: victim, reason: 'spam' }]);
  assert.deepEqual(await readBlockList(event, other), [], 'another key reads nothing');
});

test('reports follow NIP-56', () => {
  const sk = key();
  const who = getPublicKey(generateSecretKey());
  const r = buildReport({ pubkey: who, eventId: 'a'.repeat(64), type: 'spam', text: 'bot' }, sk);
  assert.equal(r.kind, KINDS.REPORT);
  assert.deepEqual(r.tags, [['p', who, 'spam'], ['e', 'a'.repeat(64), 'spam']]);
  assert.equal(r.content, 'bot');
  assert.equal(buildReport({ pubkey: who, type: 'nonsense' }, sk).tags[0][2], 'other');
  assert.ok(REPORT_TYPES.includes('illegal'));
});

test('someone shows as blocked once the list is stored, not before; two blocks in a row both count', async () => {
  const sk = key();
  const pk = getPublicKey(Buffer.from(sk, 'hex'));
  const a = getPublicKey(generateSecretKey());
  const b = getPublicKey(generateSecretKey());
  const stored = [];
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const sync = {
    publish: async (ev) => {
      await gate; // a busy device: the store takes its time
      stored.push(ev);
    },
  };
  const blocks = new BlockList({ sk, pk }, { sync });
  let told = 0;
  blocks.onChange(() => told++);
  const first = blocks.block(a, 'spam');
  const second = blocks.block(b);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(blocks.isBlocked(a), false, 'a page that went away now would have stored nothing: it does not say “blocked” yet');
  assert.equal(told, 0);
  release();
  await Promise.all([first, second]);
  assert.ok(blocks.isBlocked(a) && blocks.isBlocked(b));
  assert.equal(stored.length, 2);
  assert.deepEqual(
    (await readBlockList(stored[1], sk)).map((e) => e.pubkey),
    [a, b],
    'the second was made on the list the first left',
  );
  await blocks.block(a);
  assert.equal(stored.length, 2, 'already blocked: nothing to store');
  await blocks.unblock(a);
  assert.deepEqual(
    blocks.list().map((e) => e.pubkey),
    [b],
  );
  // a store that fails says so, and the next change still works
  const failing = new BlockList({ sk, pk }, { sync: { publish: async () => Promise.reject(new Error('storage full')) } });
  await assert.rejects(failing.block(a), /storage full/);
  assert.equal(failing.isBlocked(a), false);
  failing.net.sync.publish = async () => {};
  await failing.block(a);
  assert.ok(failing.isBlocked(a));
});
