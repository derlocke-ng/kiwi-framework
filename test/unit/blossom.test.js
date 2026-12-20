import test from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey, getPublicKey, bytesToHex, hexToBytes, verifyEvent } from '../../shared/nostr.mjs';
import { normalizeServer, authEvent, authHeader, encryptBlob, decryptBlob, sha256Hex, upload, fetchBlob, removeBlob, probe, openMedia } from '../../shared/blossom.js';
import { startBlossom } from '../../scripts/blossom-server.mjs';

const sk = bytesToHex(generateSecretKey());
const pk = getPublicKey(hexToBytes(sk));
const bytes = (text) => new TextEncoder().encode(text);

test('server addresses: https, paths kept, no trailing slash; plain http only on this machine', () => {
  assert.equal(normalizeServer('blossom.primal.net'), 'https://blossom.primal.net');
  assert.equal(normalizeServer('https://nostrcheck.me/media/'), 'https://nostrcheck.me/media');
  assert.equal(normalizeServer('http://localhost:3300'), 'http://localhost:3300');
  assert.equal(normalizeServer('http://example.org'), null);
  assert.equal(normalizeServer(''), null);
});

test('an upload is authorized by a signed, expiring kind 24242 event for that blob', () => {
  const ev = authEvent({ verb: 'upload', sha256: 'a'.repeat(64), sk });
  assert.ok(verifyEvent(ev));
  assert.equal(ev.kind, 24242);
  assert.equal(ev.pubkey, pk);
  assert.deepEqual(ev.tags.find((t) => t[0] === 't'), ['t', 'upload']);
  assert.deepEqual(ev.tags.find((t) => t[0] === 'x'), ['x', 'a'.repeat(64)]);
  assert.ok(Number(ev.tags.find((t) => t[0] === 'expiration')[1]) > Date.now() / 1000);
  assert.equal(Buffer.from(authHeader(ev).slice(6), 'base64').toString(), JSON.stringify(ev));
});

test('encrypted blobs: random bytes to the server, the original back with the key, nothing without it', async () => {
  const plain = bytes('a photo, honestly');
  const { data, key } = await encryptBlob(plain);
  assert.notDeepEqual(data.subarray(12), plain);
  assert.equal(data.length, 12 + plain.length + 16, 'IV, ciphertext and tag');
  assert.deepEqual(await decryptBlob(data, key), plain);
  await assert.rejects(decryptBlob(data, bytesToHex(generateSecretKey())));
  const again = await encryptBlob(plain, key);
  assert.notDeepEqual(again.data, data, 'a fresh IV every time, even with the same key');
});

test('upload goes to the first server that takes it, with every refusal and its reason', async () => {
  const strict = await startBlossom({ accept: (type) => type.startsWith('image/') || 'only images here' });
  const open = await startBlossom();
  try {
    const { data } = await encryptBlob(bytes('secret'));
    const up = await upload([strict.url, open.url], data, { sk });
    assert.equal(up.server, open.url);
    assert.equal(up.sha256, await sha256Hex(data));
    assert.deepEqual(up.errors.map((e) => [e.status, e.reason]), [[415, 'only images here']]);
    assert.ok(open.blobs.has(up.sha256));
    assert.equal(open.blobs.get(up.sha256).owner, pk, 'the server knows who uploaded it');
    await assert.rejects(upload([strict.url], data, { sk }), (err) => err.code === 'media.error.noServer' && /only images here/.test(err.message));
  } finally {
    await strict.close();
    await open.close();
  }
});

test('downloads are checked against the hash: a server serving other bytes is skipped', async () => {
  const liar = await startBlossom({ tamper: true });
  const honest = await startBlossom();
  try {
    const data = bytes('the real file');
    const up = await upload([liar.url], data, { sk, type: 'text/plain' });
    await upload([honest.url], data, { sk, type: 'text/plain' });
    assert.deepEqual(await fetchBlob({ url: up.url, sha256: up.sha256 }, { servers: [honest.url] }), data, 'the liar is skipped, the honest server serves it');
    await assert.rejects(fetchBlob({ url: up.url, sha256: up.sha256 }), (err) => err.code === 'media.error.notFound');
  } finally {
    await liar.close();
    await honest.close();
  }
});

test('an encrypted media object opens to the original; only its uploader can delete it', async () => {
  const server = await startBlossom();
  try {
    const plain = bytes('a note attachment');
    const { data, key } = await encryptBlob(plain);
    const up = await upload([server.url], data, { sk });
    assert.deepEqual(await openMedia({ url: up.url, sha256: up.sha256, key }), plain);
    const other = bytesToHex(generateSecretKey());
    assert.equal(await removeBlob(server.url, up.sha256, other), false, 'someone else cannot');
    assert.equal(await removeBlob(server.url, up.sha256, sk), true);
    assert.ok(!server.blobs.has(up.sha256));
  } finally {
    await server.close();
  }
});

test('checking a server: takes encrypted files, images only, or unreachable; the test file is deleted', async () => {
  const open = await startBlossom();
  const strict = await startBlossom({ accept: (type) => type.startsWith('image/') || 'only images here' });
  try {
    assert.deepEqual(await probe(open.url, { sk }), { server: open.url, result: 'encrypted', reason: '', cors: true });
    const s = await probe(strict.url, { sk });
    assert.equal(s.result, 'imagesOnly');
    assert.equal(s.reason, 'only images here');
    assert.equal(open.blobs.size + strict.blobs.size, 0, 'nothing left behind');
    assert.equal((await probe('http://localhost:9', { sk })).result, 'unreachable');
  } finally {
    await open.close();
    await strict.close();
  }
});

test('a server whose refusals the page cannot read is still found to take photos, not called unreachable', async () => {
  const quiet = await startBlossom({ accept: (type) => type.startsWith('image/') || 'only images here', silentRefusal: true });
  try {
    const r = await probe(quiet.url, { sk });
    assert.equal(r.result, 'imagesOnly');
    assert.equal(quiet.blobs.size, 0, 'the test photo is deleted again');
  } finally {
    await quiet.close();
  }
});

test('the development media server: a blob belongs to everyone who uploaded it, and it answers this machine alone', async () => {
  const server = await startBlossom();
  try {
    assert.equal(server.blobs.constructor, Map);
    const other = bytesToHex(generateSecretKey());
    const otherPk = getPublicKey(hexToBytes(other));
    const data = bytes('the same bytes, uploaded twice');
    const a = await upload([server.url], data, { sk });
    await upload([server.url], data, { sk: other });
    const list = async (who) => (await (await fetch(`${server.url}/list/${who}`)).json()).length;
    assert.deepEqual([await list(pk), await list(otherPk)], [1, 1], 'listed for both');
    await removeBlob(server.url, a.sha256, sk);
    assert.equal((await fetch(`${server.url}/${a.sha256}`)).status, 200, 'the first uploader’s delete leaves it for the second (until 0.34.3 it was gone)');
    assert.deepEqual([await list(pk), await list(otherPk)], [0, 1]);
    await removeBlob(server.url, a.sha256, other);
    assert.equal((await fetch(`${server.url}/${a.sha256}`)).status, 404, 'gone once nobody keeps it');
    const { createConnection } = await import('node:net');
    const port = Number(new URL(server.url).port);
    const reach = (host) =>
      new Promise((resolve) => {
        const s = createConnection({ host, port }, () => (s.end(), resolve(true)));
        s.on('error', () => resolve(false));
      });
    assert.equal(await reach('127.0.0.1'), true);
    const { networkInterfaces } = await import('node:os');
    const outside = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    if (outside) assert.equal(await reach(outside.address), false, `not on ${outside.address}`);
  } finally {
    await server.close();
  }
});

test('a photo on a server the person does not use waits for a tap; every answer is read only up to its limit', async () => {
  const mine = await startBlossom();
  const theirs = await startBlossom();
  const http = await import('node:http');
  // a server that sends without end, and one that says it will send two gigabytes
  let endlessOpen = 0;
  const endless = http.createServer((req, res) => {
    endlessOpen++;
    res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/octet-stream' });
    const chunk = Buffer.alloc(64 * 1024, 1);
    const pump = () => {
      while (res.write(chunk)) if (res.destroyed) return;
      res.once('drain', pump);
    };
    req.on('close', () => res.destroy());
    pump();
  });
  const huge = http.createServer((req, res) => {
    res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Length': String(2 * 1024 * 1024 * 1024) });
    res.write('x');
  });
  await new Promise((r) => endless.listen(0, '127.0.0.1', r));
  await new Promise((r) => huge.listen(0, '127.0.0.1', r));
  try {
    const data = bytes('a photo on someone else’s server');
    const up = await upload([theirs.url], data, { sk });
    await assert.rejects(fetchBlob({ url: up.url, sha256: up.sha256 }, { servers: [mine.url], foreign: false }), (err) => err.code === 'media.error.foreign' && err.params.host === new URL(theirs.url).host);
    assert.deepEqual(await fetchBlob({ url: up.url, sha256: up.sha256 }, { servers: [mine.url], foreign: true }), data, 'after a tap');
    assert.deepEqual(await fetchBlob({ url: up.url, sha256: up.sha256 }, { servers: [theirs.url], foreign: false }), data, 'from a server the person uses, by itself');
    const started = Date.now();
    const sha = 'a'.repeat(64);
    await assert.rejects(fetchBlob({ url: `http://127.0.0.1:${endless.address().port}/${sha}`, sha256: sha }, { max: 1024 * 1024 }), (err) => err.code === 'media.error.tooBig');
    await assert.rejects(fetchBlob({ url: `http://127.0.0.1:${huge.address().port}/${sha}`, sha256: sha }, { max: 1024 * 1024 }), (err) => err.code === 'media.error.tooBig');
    assert.ok(Date.now() - started < 5000, 'given up at once, not read to the end');
    assert.equal(endlessOpen, 1);
    // a photo read no further than the size it says it has
    const big = bytes('x'.repeat(5000));
    const upBig = await upload([mine.url], big, { sk });
    await assert.rejects(openMedia({ url: upBig.url, sha256: upBig.sha256, size: 100, mime: 'image/png' }, { servers: [mine.url] }), (err) => err.code === 'media.error.tooBig');
    assert.equal((await openMedia({ url: upBig.url, sha256: upBig.sha256, size: big.length, mime: 'image/png' }, { servers: [mine.url] })).length, big.length);
  } finally {
    endless.close();
    endless.closeAllConnections();
    huge.close();
    huge.closeAllConnections();
    await mine.close();
    await theirs.close();
  }
});
