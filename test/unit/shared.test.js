import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyEvent, getPublicKey, hexToBytes, bytesToHex, generateSecretKey } from '../../shared/nostr.mjs';
import { KINDS, addressOf, supersedes, stamp, observe, makeAddressable, seal, open, deriveKey, fingerprint, isHex64, OPEN_MAX, OPEN_SMALL } from '../../shared/events.js';
import { gzipSync } from 'node:zlib';
import {
  deriveLookup,
  buildAccountEvent,
  openAccountEvent,
  importKey,
  importFullKey,
  exportFullEncrypted,
  newRoot,
  rootKey,
  selfKey2,
  nsec,
  npub,
  exportEncrypted,
  normalizeUsername,
  selfKey,
} from '../../shared/account.js';

const sk = bytesToHex(generateSecretKey());
const pk = getPublicKey(hexToBytes(sk));

test('addresses and ordering', () => {
  const ev = makeAddressable(KINDS.LOADOUT_ITEM, 'abc', 'x', sk);
  assert.ok(verifyEvent(ev));
  assert.equal(ev.pubkey, pk);
  assert.equal(addressOf(ev), `${KINDS.LOADOUT_ITEM}:${pk}:abc`);
  assert.equal(addressOf({ kind: 1, pubkey: pk, tags: [] }), null);
  const older = { created_at: 5, id: 'b' };
  const newer = { created_at: 6, id: 'a' };
  assert.ok(supersedes(newer, older) && !supersedes(older, newer));
  assert.ok(supersedes({ created_at: 5, id: 'a' }, { created_at: 5, id: 'b' }), 'equal time → lower id wins');
});

test('a new version is newer than any version this device has seen, whatever its clock says', () => {
  const sk = bytesToHex(generateSecretKey());
  const pk = getPublicKey(hexToBytes(sk));
  const ahead = Math.floor(Date.now() / 1000) + 30; // another device, its clock 30 s ahead
  observe({ kind: 30702, pubkey: pk, created_at: ahead, tags: [['d', 'item1']] });
  const mine = makeAddressable(30702, 'item1', 'x', sk);
  assert.equal(mine.created_at, ahead + 1, 'our edit supersedes theirs');
  assert.ok(supersedes(mine, { created_at: ahead, id: 'f'.repeat(64) }));
  observe({ kind: 30702, pubkey: pk, created_at: ahead - 100, tags: [['d', 'item1']] });
  assert.equal(makeAddressable(30702, 'item1', 'y', sk).created_at, ahead + 2, 'an older version does not lower the floor');
  observe({ kind: 1, pubkey: pk, created_at: ahead + 1000, tags: [] });
  assert.ok(makeAddressable(30702, 'item2', 'z', sk).created_at < ahead, 'regular events and other addresses are unaffected');
});

test('timestamps per address only move forward', () => {
  const a = stamp('x');
  const b = stamp('x');
  const c = stamp('x');
  assert.ok(b > a && c > b);
  assert.ok(stamp('y') <= b, 'other addresses are independent');
  const e1 = makeAddressable(KINDS.LOADOUT_ITEM, 'same', '1', sk);
  const e2 = makeAddressable(KINDS.LOADOUT_ITEM, 'same', '2', sk);
  assert.ok(supersedes(e2, e1), 'two edits within a second keep their order');
});

test('seal and open: small, large (compressed), wrong key', async () => {
  const key = deriveKey(sk, 'test');
  assert.equal(key.length, 32);
  assert.deepEqual(deriveKey(sk, 'test'), key, 'deterministic');
  assert.notDeepEqual(deriveKey(sk, 'other'), key);
  const small = await seal(key, { t: 'milk', q: 2 });
  assert.deepEqual(await open(key, small), { t: 'milk', q: 2 });
  const big = 'Lorem ipsum dolor sit amet, '.repeat(4000);
  const sealed = await seal(key, { md: big });
  assert.ok(sealed.length < big.length / 4, `compressed (${sealed.length} chars for ${big.length})`);
  assert.equal((await open(key, sealed)).md, big);
  await assert.rejects(open(deriveKey(sk, 'other'), small));
  const tampered = small.slice(0, -2) + (small.at(-2) === 'A' ? 'B' : 'A') + small.at(-1);
  await assert.rejects(open(key, tampered));
});

test('a sealed payload that unzips past its ceiling is refused before it is held whole (a zip bomb in one post)', async () => {
  const key = deriveKey(sk, 'bomb');
  // what anyone who holds a space's public key could seal: 200 MB of one letter, zipped to about 200 KB
  const plain = Buffer.alloc(200 * 1024 * 1024, 0x61);
  const zipped = gzipSync(Buffer.concat([Buffer.from('{"t":"'), plain, Buffer.from('"}')]), { level: 9 });
  assert.ok(zipped.length < 300 * 1024, `small on the wire (${zipped.length} bytes)`);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ck = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new Uint8Array([2]) }, ck, zipped));
  const payload = Buffer.concat([Buffer.from([2]), Buffer.from(iv), Buffer.from(ct)]).toString('base64url');
  const before = process.memoryUsage().arrayBuffers;
  const started = Date.now();
  await assert.rejects(open(key, payload, { max: OPEN_SMALL }), (err) => err.code === 'seal.tooLarge');
  await assert.rejects(open(key, payload), (err) => err.code === 'seal.tooLarge', 'the default ceiling holds too');
  assert.ok(Date.now() - started < 3000, 'refused quickly');
  assert.ok(process.memoryUsage().arrayBuffers - before < 64 * 1024 * 1024, 'without holding it whole');
  // what people write stays under it: a 3 MB note opens with the default, not with the small ceiling
  const note = await seal(key, { md: 'x'.repeat(3 * 1024 * 1024) });
  assert.equal((await open(key, note)).md.length, 3 * 1024 * 1024);
  await assert.rejects(open(key, note, { max: OPEN_SMALL }), (err) => err.code === 'seal.tooLarge');
  assert.ok(OPEN_MAX > OPEN_SMALL);
});

test('username + password derive a stable lookup key', async () => {
  const a = await deriveLookup('Ann', 'correct horse battery');
  const b = await deriveLookup('ann ', 'correct horse battery');
  const c = await deriveLookup('ann', 'correct horse batterx');
  assert.equal(a.lookupPk, b.lookupPk, 'case and whitespace do not matter');
  assert.notEqual(a.lookupPk, c.lookupPk, 'a different password is a different address');
  assert.equal(a.name, 'ann');
  assert.throws(() => normalizeUsername('a'), /3–40/);
  assert.throws(() => normalizeUsername('bad name!'), /3–40/);
});

test('account event round-trips the key and hides it from others', async () => {
  const lookup = await deriveLookup('ann', 'correct horse battery');
  const ev = await buildAccountEvent(lookup, sk);
  assert.ok(verifyEvent(ev));
  assert.equal(ev.kind, KINDS.ACCOUNT);
  assert.equal(ev.pubkey, pk, 'authored by the key it holds, so that key can retire it');
  assert.equal(ev.tags.find((t) => t[0] === 'd')[1], lookup.lookupPk, 'at the address only the password finds');
  assert.ok(!JSON.stringify(ev).includes(sk), 'secret key is not in the clear');
  assert.deepEqual(await openAccountEvent(ev, lookup.wrapKey), { sk, alias: 'ann', version: 2, root: null }, 'an entry from before 0.33 has no second secret');
  // with the second secret: sealed beside the key, under the password
  const root = newRoot();
  const ev2 = await buildAccountEvent(lookup, sk, { root });
  assert.ok(!JSON.stringify(ev2).includes(root), 'the second secret is not in the clear');
  assert.deepEqual(await openAccountEvent(ev2, lookup.wrapKey), { sk, alias: 'ann', version: 2, root });
  const other = await deriveLookup('ann', 'wrong password here');
  assert.equal(await openAccountEvent(ev, other.wrapKey), null);
});

test('key import and export forms', () => {
  assert.equal(importKey(nsec(sk)), sk);
  assert.equal(importKey(sk.toUpperCase()), sk);
  const enc = exportEncrypted(sk, 'pw for export');
  assert.ok(enc.startsWith('ncryptsec1'));
  assert.equal(importKey(enc, 'pw for export'), sk);
  assert.throws(() => importKey(enc, 'nope'), /Wrong password/);
  assert.throws(() => importKey('hello'), /Paste/);
  assert.ok(npub(pk).startsWith('npub1'));
  assert.equal(selfKey(sk).length, 32);
  assert.equal(fingerprint(pk), `${pk.slice(0, 4)}-${pk.slice(4, 8)}-${pk.slice(8, 12)}`);
  assert.ok(isHex64(pk) && !isHex64(pk + 'a'));
});

test('the second secret: random, the root of keys of its own, and carried with a key as "key second-secret"', () => {
  const root = newRoot();
  assert.ok(isHex64(root));
  assert.notEqual(newRoot(), root);
  assert.equal(selfKey2(root).length, 32);
  assert.notDeepEqual(selfKey2(root), selfKey(sk), 'nothing of the nostr key in it');
  assert.notDeepEqual(rootKey(root, 'kem/v1'), selfKey2(root), 'one key per purpose');
  assert.deepEqual(selfKey2(root), selfKey2(root));
  assert.deepEqual(importFullKey(nsec(sk)), { sk, root: null }, 'a key alone is still a key');
  assert.deepEqual(importFullKey(`${nsec(sk)} ${root}`), { sk, root });
  assert.deepEqual(importFullKey(`  ${sk}\n${root}\n`), { sk, root });
  const file = exportFullEncrypted(sk, root, 'pw for export');
  assert.equal(file.split('\n').length, 2);
  assert.ok(file.split('\n').every((line) => line.startsWith('ncryptsec1')));
  assert.deepEqual(importFullKey(file, 'pw for export'), { sk, root });
  assert.throws(() => importFullKey(file, 'nope'), /Wrong password/);
  assert.throws(() => importFullKey(`${nsec(sk)} hello`), /second secret/);
  assert.throws(() => importFullKey(`${nsec(sk)} ${nsec(sk)}`), /second secret/, 'a nostr key is not a second secret');
  assert.equal(exportFullEncrypted(sk, null, 'pw for export').split('\n').length, 1);
});

test('a link with broken percent-encoding opens the app’s start, not a blank page', async () => {
  const { safeDecode } = await import('../../shared/util.js');
  assert.equal(safeDecode('a%20b'), 'a b');
  assert.equal(safeDecode('%'), null);
  assert.equal(safeDecode('%E0%A4%A'), null);
  const feed = await import('../../apps/feed/data/feed.js');
  const market = await import('../../apps/market/data/market.js');
  const notices = await import('../../apps/notices/data/notices.js');
  const calendar = await import('../../apps/calendar/data/calendar.js');
  const { parseOtpauth } = await import('../../shared/totp.js');
  const pk = 'a'.repeat(64);
  for (const bad of ['%', '%E0%A4%A', '%zz']) {
    assert.equal(feed.parseRoute(`#/e/${pk}/${bad}`).page, 'feed', `feed ${bad}`);
    assert.equal(market.parseRoute(`#/l/${pk}/${bad}`).page === 'listing', false, `market ${bad}`);
    assert.equal(notices.parseNoteHash(`#/n/${pk}/${bad}`), null, `notices ${bad}`);
    assert.equal(calendar.parseRoute(`#/e/2026-12-20/${bad}`).page, 'view', `calendar ${bad}`);
    assert.equal(parseOtpauth(`otpauth://totp/${bad}?secret=JBSWY3DPEHPK3PXP`), null, `otpauth ${bad}`);
  }
  assert.equal(feed.parseRoute(`#/e/${pk}/abc%20d`).d, 'abc d', 'a good one still reads');
});
