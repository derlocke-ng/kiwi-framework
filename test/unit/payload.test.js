import test from 'node:test';
import assert from 'node:assert/strict';
import { CHUNK, chunkCount, chunkLength, hashBlob, rootOf, fingerprint, formatBytes, Meter } from '../../apps/payload/transfer.js';
import { encodeFrame, decodeFrame, roomKeys, seal, unseal, randomSecret, sha256 } from '../../shared/p2p.js';

test('chunk math', () => {
  assert.equal(chunkCount(0), 1);
  assert.equal(chunkCount(1), 1);
  assert.equal(chunkCount(CHUNK), 1);
  assert.equal(chunkCount(CHUNK + 1), 2);
  assert.equal(chunkLength(0, 0), 0);
  assert.equal(chunkLength(CHUNK + 5, 0), CHUNK);
  assert.equal(chunkLength(CHUNK + 5, 1), 5);
  assert.equal(chunkLength(CHUNK + 5, 2), -1);
});

test('hashes chunks and the root changes with any byte', async () => {
  const data = new Uint8Array(CHUNK * 2 + 100).map((_, i) => i % 251);
  const a = await hashBlob(new Blob([data]));
  assert.equal(a.hashes.length, 3);
  assert.equal(a.root, await rootOf(a.hashes));
  data[CHUNK + 7] ^= 1;
  const b = await hashBlob(new Blob([data]));
  assert.notEqual(a.root, b.root);
  assert.deepEqual(a.hashes[0], b.hashes[0]);
  assert.notDeepEqual(a.hashes[1], b.hashes[1]);
  const empty = await hashBlob(new Blob([]));
  assert.deepEqual(empty.hashes[0], await sha256(new Uint8Array(0)));
});

test('formats', () => {
  assert.equal(fingerprint('AbCd-EfGh_IjKlMnOpQrSt'), 'AbCd-EfGh-IjKl-MnOp');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(25 * 1024 * 1024), '25 MB');
  const m = new Meter(1000);
  m.add(0, 0);
  m.add(500, 500);
  assert.equal(m.rate(500), 1000);
});

test('frames carry a header and optional bytes', () => {
  const bytes = new Uint8Array([1, 2, 3, 250]);
  const f = decodeFrame(encodeFrame({ t: 'chunk', i: 3 }, bytes));
  assert.deepEqual(f.msg, { t: 'chunk', i: 3 });
  assert.deepEqual(f.bytes, bytes);
  assert.equal(decodeFrame(encodeFrame({ t: 'x' })).bytes, null);
  assert.throws(() => decodeFrame(new Uint8Array([0, 0, 0, 99, 1])));
});

test('room keys: same secret, same room; tampering is detected', async () => {
  const s = randomSecret();
  const a = await roomKeys(s);
  const b = await roomKeys(s);
  const c = await roomKeys(randomSecret());
  assert.equal(a.id, b.id);
  assert.notEqual(a.id, c.id);
  const sealed = await seal(a.key, new Uint8Array([9, 8, 7]));
  assert.deepEqual(await unseal(b.key, sealed), new Uint8Array([9, 8, 7]));
  assert.equal(await unseal(c.key, sealed), null);
  const flipped = sealed.slice(0, -2) + (sealed.at(-2) === 'A' ? 'B' : 'A') + sealed.at(-1);
  assert.equal(await unseal(a.key, flipped), null);
});

test('a direct transfer’s list of files is checked before anything is drawn or allocated from it', async () => {
  const { cleanManifest, MANIFEST_FILES } = await import('../../apps/payload/transfer.js');
  const root = 'A'.repeat(43);
  const good = { t: 'manifest', name: 'Ada', chunk: CHUNK, files: [{ name: 'photo.jpg', size: 100_000, type: 'image/jpeg', chunks: chunkCount(100_000), root }] };
  assert.deepEqual(cleanManifest(good).files[0], { name: 'photo.jpg', size: 100_000, type: 'image/jpeg', chunks: 2, root });
  const file = good.files[0];
  for (const [what, m] of [
    ['a name that is no text (blanked Payload until 0.35)', { ...good, files: [{ ...file, name: { toString: 1 } }] }],
    ['four billion pieces (froze the tab)', { ...good, files: [{ ...file, chunks: 2 ** 32 - 1 }] }],
    ['a count that is not what the size gives', { ...good, files: [{ ...file, chunks: 3 }] }],
    ['a size past 4 GB', { ...good, files: [{ ...file, size: 5 * 1024 ** 3, chunks: chunkCount(5 * 1024 ** 3) }] }],
    ['a size that is no whole number', { ...good, files: [{ ...file, size: 1.5 }] }],
    ['a root that is no hash', { ...good, files: [{ ...file, root: 'short' }] }],
    ['no files', { ...good, files: [] }],
    ['files that are not a list', { ...good, files: 'x' }],
    ['too many files', { ...good, files: Array.from({ length: MANIFEST_FILES + 1 }, () => file) }],
  ])
    assert.equal(cleanManifest(m), null, what);
  assert.equal(cleanManifest({ ...good, files: [{ ...file, name: '../../etc/passwd\u0000' }] }).files[0].name, '....etcpasswd', 'a name is a name, not a path');
});

test('a room: whoever holds its secret cannot make a page hold hundreds of connections, or half-sent frames without end', async () => {
  const { Room } = await import('../../shared/p2p.js');
  const { generateSecretKey, getPublicKey } = await import('../../shared/nostr.mjs');
  // a browser's peer connection, as far as answering an offer goes: counted, and closed when told
  const made = [];
  globalThis.RTCPeerConnection = class {
    constructor() {
      this.connectionState = 'new';
      this.iceGatheringState = 'complete';
      this.localDescription = { sdp: 'v=0' };
      this.listeners = {};
      made.push(this);
    }
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    }
    async setRemoteDescription(d) {
      if (d.sdp === 'broken') throw new Error('bad sdp');
    }
    async createAnswer() {
      return { type: 'answer', sdp: 'v=0' };
    }
    async setLocalDescription() {}
    close() {
      this.connectionState = 'closed';
    }
  };
  try {
    const room = new Room({ pool: { publish: async () => {}, subscribe: () => ({ close() {} }) } }, { secret: 'a-room-secret-for-tests', role: 'peer', connectTimeout: 200 });
    await room.join().catch(() => {});
    const offer = (from, i, sdp = 'v=0') => room.onMail(from, { type: 'offer', to: room.peerId, t: Date.now(), cid: `c${i}`, sdp });
    // 300 offers from 300 keys made for the purpose
    for (let i = 0; i < 300; i++) offer(getPublicKey(generateSecretKey()), i);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(made.length <= 16, `at most 16 answered at once (${made.length})`);
    // one peer with many offers: two at most
    const one = getPublicKey(generateSecretKey());
    made.length = 0;
    room.incoming.clear();
    for (let i = 0; i < 50; i++) offer(one, 1000 + i);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(made.length <= 2, `two from one peer (${made.length})`);
    // one that fails is closed and forgotten
    room.incoming.clear();
    made.length = 0;
    offer(getPublicKey(generateSecretKey()), 2000, 'broken');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(made[0].connectionState, 'closed');
    assert.equal(room.incoming.has('c2000'), false);
    // presence from hundreds of keys: 32 others at most
    for (let i = 0; i < 300; i++) room.onPresence(getPublicKey(generateSecretKey()), { t: Date.now(), role: 'peer', name: '' });
    assert.ok(room.peers.size <= 32, `${room.peers.size} peers`);
    // leaving as a page does (it drops its pagehide listener: a stand-in here, where there is no window)
    globalThis.removeEventListener ??= () => {};
    room.leave();
  } finally {
    delete globalThis.RTCPeerConnection;
  }
});
