// The post-quantum seal (shared/pq.js): the vendored KEM against the X-Wing draft's own test vector and against a
// second computation of its combiner (node's SHAKE256, SHA3-256 and X25519); keys from the second secret; the
// envelope inside a gift wrap (what a reader with the keys gets, what someone with only the nostr key gets, what a
// changed or mislabelled envelope gets); and the keys of others as a device learns and keeps them.
// And the signatures (0.34): the vendored ML-DSA-65 against OpenSSL (node's own, where it has it); the signing key
// in the key event and what it vouches for; envelopes signed and checked; the signing keys of friends pinned, a
// key that follows another by its word, and one that does not kept aside until the person accepts it.
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, diffieHellman, verify as nodeVerify } from 'node:crypto';
import { test } from 'node:test';

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};
const { ml_kem768 } = await import('@noble/post-quantum/ml-kem.js');
const { xwing, mldsa65 } = await import('../../shared/pq-lib.mjs');
const { newRoot, rootKey } = await import('../../shared/account.js');
const { KINDS, keyId } = await import('../../shared/events.js');
const { bytesToHex, generateSecretKey, getPublicKey, hexToBytes, matchFilters, nip59, verifyEvent } = await import('../../shared/nostr.mjs');
const {
  ALG,
  KEM_BYTES,
  KEY_BYTES,
  SIG_BYTES,
  SIG_KEY_BYTES,
  PostQuantum,
  buildKeyEvent,
  fingerprintOf,
  kemKeys,
  keyFromEvent,
  openEnvelope,
  predecessor,
  pairCode,
  readableKey,
  sealEnvelope,
  selfSigned,
  sigKeys,
  signingFromEvent,
  signingTags,
  unwrapRumor,
  verifyEnvelope,
  wrapRumor,
} = await import('../../shared/pq.js');

const hex = (s) => Uint8Array.from(Buffer.from(s, 'hex'));
const sha256hex = (b) => createHash('sha256').update(b).digest('hex');
const person = () => {
  const sk = bytesToHex(generateSecretKey());
  return { sk, pk: getPublicKey(hexToBytes(sk)), root: newRoot() };
};
const rumorOf = (who, to, text) => nip59.createRumor({ kind: KINDS.CHAT_MESSAGE, created_at: 1_800_000_000, tags: [['p', to]], content: text }, hexToBytes(who.sk));

test('the vendored KEM gives the X-Wing draft’s test vector (draft-connolly-cfrg-xwing-kem-09, appendix C)', () => {
  const seed = hex('7f9c2ba4e88f827d616045507605853ed73b8093f6efbc88eb1a6eacfa66ef26');
  const eseed = hex('3cb1eea988004b93103cfb0aeefd2a686e01fa4a58e8a3639ca8a1e3f9ae57e235b8cc873c23dc62b8d260169afa2f75ab916a58d974918835d25e6a435085b2');
  const keys = xwing.keygen(seed);
  assert.equal(keys.publicKey.length, KEY_BYTES);
  assert.equal(sha256hex(keys.publicKey), '2e816deebcd76c5c80d0cd2d174478871658e8e2ff42bc9d4a6e486372e856bb', 'the encapsulation key');
  const { cipherText, sharedSecret } = xwing.encapsulate(keys.publicKey, eseed);
  assert.equal(cipherText.length, KEM_BYTES);
  assert.equal(sha256hex(cipherText), '17cd532d657e44c897ca6583e548a5424fc70bf54f99515a4d2bcf99e3469f33', 'the ciphertext');
  assert.equal(bytesToHex(sharedSecret), 'd2df0522128f09dd8e2c92b1e905c793d8f57a54c3da25861f10bf4ca613e384', 'the shared secret');
  assert.equal(bytesToHex(xwing.decapsulate(cipherText, keys.secretKey)), bytesToHex(sharedSecret));
});

test('the combiner, computed a second way: SHA3-256 over both shared secrets, the X25519 ciphertext and public key', () => {
  const seed = hexToBytes(newRoot());
  const keys = xwing.keygen(seed);
  const { cipherText, sharedSecret } = xwing.encapsulate(keys.publicKey);
  // the reader's side as the draft writes it, with node's own SHAKE256, SHA3-256 and X25519
  const expanded = createHash('shake256', { outputLength: 96 }).update(seed).digest();
  const mlkem = ml_kem768.keygen(Uint8Array.from(expanded.subarray(0, 64)));
  assert.equal(bytesToHex(keys.publicKey.subarray(0, 1184)), bytesToHex(mlkem.publicKey), 'the ML-KEM-768 half of the public key');
  const skX = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), expanded.subarray(64, 96)]), format: 'der', type: 'pkcs8' });
  const pkX = keys.publicKey.subarray(1184);
  assert.equal(createPublicKey(skX).export({ format: 'der', type: 'spki' }).subarray(12).toString('hex'), bytesToHex(pkX), 'the X25519 half');
  const ctM = cipherText.subarray(0, 1088);
  const ctX = cipherText.subarray(1088);
  const ssM = ml_kem768.decapsulate(ctM, mlkem.secretKey);
  const ssX = diffieHellman({ privateKey: skX, publicKey: createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), ctX]), format: 'der', type: 'spki' }) });
  const expected = createHash('sha3-256')
    .update(ssM)
    .update(ssX)
    .update(ctX)
    .update(pkX)
    .update('\\.//^\\')
    .digest('hex');
  assert.equal(bytesToHex(sharedSecret), expected);
  // either half wrong, and the secret is another: a changed ciphertext does not decapsulate to it
  const bent = Uint8Array.from(cipherText);
  bent[5] ^= 1;
  assert.notEqual(bytesToHex(xwing.decapsulate(bent, keys.secretKey)), expected);
  const bentX = Uint8Array.from(cipherText);
  bentX[1100] ^= 1;
  assert.notEqual(bytesToHex(xwing.decapsulate(bentX, keys.secretKey)), expected);
});

test('the hybrid keys come from the second secret alone; the key event carries the public one', async () => {
  const ada = person();
  const keys = await kemKeys(ada.root);
  assert.equal(keys.publicKey.length, KEY_BYTES);
  assert.equal(keys.kid, keyId(keys.publicKey));
  assert.equal(bytesToHex((await kemKeys(ada.root)).publicKey), bytesToHex(keys.publicKey), 'the same on every device that has the secret');
  assert.notEqual(bytesToHex((await kemKeys(newRoot())).publicKey), bytesToHex(keys.publicKey));
  assert.equal(bytesToHex(keys.secretKey), bytesToHex(rootKey(ada.root, 'kem/v1')), 'its seed is a key of the second secret, not of the nostr key');
  const ev = buildKeyEvent(keys.publicKey, ada.sk);
  assert.ok(verifyEvent(ev), 'signed by the person’s nostr key');
  assert.equal(ev.kind, KINDS.PQ_KEY);
  assert.equal(ev.pubkey, ada.pk);
  assert.deepEqual(ev.tags, [['alg', ALG], ['k', keys.kid]]);
  assert.equal(bytesToHex(keyFromEvent(ev)), bytesToHex(keys.publicKey));
  assert.equal(keyFromEvent({ ...ev, tags: [['alg', 'something-else']] }), null, 'an algorithm this version does not know is no key');
  assert.equal(keyFromEvent({ ...ev, content: ev.content.slice(0, 100) }), null);
  assert.equal(keyFromEvent({ ...ev, kind: 1 }), null);
});

test('a wrap for a reader with a key: the rumor in an envelope; the nostr key alone opens the wrap, not the rumor', async () => {
  const ada = person();
  const bea = person();
  const beaKeys = await kemKeys(bea.root);
  const rumor = rumorOf(ada, bea.pk, 'the nutrient mix: 2-1-3');
  const wrap = await wrapRumor(rumor, ada.sk, bea.pk, beaKeys.publicKey, { expires: 1_900_000_000 });
  assert.equal(wrap.kind, KINDS.GIFT_WRAP);
  assert.ok(verifyEvent(wrap));
  assert.deepEqual(wrap.tags, [['p', bea.pk], ['expiration', '1900000000']], 'a wrap as relays know it, with the message’s expiry');
  assert.notEqual(wrap.pubkey, ada.pk, 'under a key made for this wrap');
  // the reader, with the second secret
  const got = await unwrapRumor(wrap, bea.sk, bea.pk, beaKeys);
  assert.equal(got.pq, true);
  assert.deepEqual(got.rumor, rumor);
  // someone who has the reader's nostr secret key (computed from the public one, some day) and nothing else
  const outer = nip59.unwrapEvent(wrap, hexToBytes(bea.sk));
  assert.equal(outer.kind, KINDS.PQ_ENVELOPE);
  assert.equal(outer.pubkey, ada.pk, 'who wrote to whom is what nostr’s layers hid');
  assert.ok(!JSON.stringify(outer).includes('nutrient'), 'the text is not');
  assert.ok(!JSON.stringify(outer).includes(String(rumor.created_at)), 'nor when it was written');
  assert.ok(Math.abs(outer.created_at - Date.now() / 1000) < 2 * 86_400 + 60);
  const body = JSON.parse(outer.content);
  assert.deepEqual(Object.keys(body).sort(), ['alg', 'box', 'kem', 'kid', 'v']);
  assert.equal(body.alg, ALG);
  assert.equal(body.kid, beaKeys.kid);
  await assert.rejects(unwrapRumor(wrap, bea.sk, bea.pk, null), (err) => err.code === 'pq.needsSecret', 'a device without the second secret says what it lacks');
  await assert.rejects(unwrapRumor(wrap, bea.sk, bea.pk, await kemKeys(newRoot())), /another key/);
  const wrong = { ...(await kemKeys(newRoot())), kid: beaKeys.kid }; // the right label on the wrong keys
  await assert.rejects(unwrapRumor(wrap, bea.sk, bea.pk, wrong));
  // a third person cannot even open the wrap
  const cid = person();
  assert.throws(() => nip59.unwrapEvent(wrap, hexToBytes(cid.sk)));
  // without a key: the rumor as it always travelled
  const plain = await wrapRumor(rumor, ada.sk, bea.pk);
  assert.deepEqual(await unwrapRumor(plain, bea.sk, bea.pk, beaKeys), { rumor, pq: false, sig: null });
  assert.deepEqual(await unwrapRumor(plain, bea.sk, bea.pk, null), { rumor, pq: false, sig: null }, 'which a device without the second secret reads too');
  // a rumor that is not one yet is made one, as nip59.wrapEvent does
  const bare = { kind: KINDS.GROUP_KEYS, created_at: 1_800_000_000, tags: [['p', bea.pk]], content: '{"pub":"x"}' };
  const fromBare = await unwrapRumor(await wrapRumor(bare, ada.sk, bea.pk, beaKeys.publicKey), bea.sk, bea.pk, beaKeys);
  assert.equal(fromBare.rumor.pubkey, ada.pk);
  assert.equal(fromBare.rumor.content, bare.content);
});

test('an envelope is the sender’s own and for this reader: another’s rumor, a forged id, a changed box or another reader are refused', async () => {
  const ada = person();
  const bea = person();
  const eve = person();
  const beaKeys = await kemKeys(bea.root);
  const rumor = rumorOf(ada, bea.pk, 'see you at eight');
  const good = await sealEnvelope(rumor, hexToBytes(ada.sk), bea.pk, beaKeys.publicKey);
  assert.deepEqual(await openEnvelope(good, bea.pk, beaKeys), rumor);
  // Eve seals Ada's rumor in an envelope of her own: the seal would be Eve's, the rumor says Ada
  const stolen = await sealEnvelope(rumor, hexToBytes(eve.sk), bea.pk, beaKeys.publicKey);
  assert.equal(stolen.pubkey, eve.pk);
  await assert.rejects(openEnvelope(stolen, bea.pk, beaKeys), /not the sender/);
  // an id that is not the rumor's own (ids are what replies, edits and deletions name)
  const forged = await sealEnvelope({ ...rumorOf(ada, bea.pk, 'other words'), id: rumor.id }, hexToBytes(ada.sk), bea.pk, beaKeys.publicKey);
  await assert.rejects(openEnvelope(forged, bea.pk, beaKeys), /not the sender/);
  // an envelope in an envelope is not a rumor
  const nested = await sealEnvelope(good, hexToBytes(ada.sk), bea.pk, beaKeys.publicKey);
  await assert.rejects(openEnvelope(nested, bea.pk, beaKeys), /not the sender/);
  // changed on the way
  const body = JSON.parse(good.content);
  const flip = (s) => `${s.slice(0, 40)}${s[40] === 'A' ? 'B' : 'A'}${s.slice(41)}`;
  await assert.rejects(openEnvelope({ ...good, content: JSON.stringify({ ...body, box: flip(body.box) }) }, bea.pk, beaKeys));
  await assert.rejects(openEnvelope({ ...good, content: JSON.stringify({ ...body, kem: flip(body.kem) }) }, bea.pk, beaKeys));
  await assert.rejects(openEnvelope({ ...good, content: JSON.stringify({ ...body, alg: 'x' }) }, bea.pk, beaKeys), /not an envelope/);
  await assert.rejects(openEnvelope({ ...good, content: 'not json' }, bea.pk, beaKeys), /not an envelope/);
  // the key is bound to sender and reader: the same box claimed by another sender, or read as another reader, does not open
  await assert.rejects(openEnvelope({ ...good, pubkey: eve.pk }, bea.pk, beaKeys));
  await assert.rejects(openEnvelope(good, eve.pk, beaKeys));
});

/** The account's settings in the namespace `pq`, as far as PostQuantum uses them: one object for all devices of a person. */
function pinStore() {
  const listeners = new Set();
  return {
    data: {},
    blocked: false,
    synced: Promise.resolve(),
    get(k) {
      return this.data[k];
    },
    async set(patch) {
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete this.data[k];
        else this.data[k] = v;
      }
      for (const fn of listeners) fn();
    },
    onChange: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
  };
}

/** A relay in memory and a device on it, with what PostQuantum asks of a store and a pool. */
function world() {
  const relay = [];
  let asked = 0;
  const device = (who, { pins = null } = {}) => {
    const events = [];
    const meta = new Map();
    const listeners = new Set();
    const db = {
      events,
      put: async (ev) => {
        if (events.some((e) => e.id === ev.id)) return;
        // a replaceable kind: the newest of a person stays, as in the real store
        const older = events.findIndex((e) => e.kind === ev.kind && e.pubkey === ev.pubkey);
        if (older >= 0) {
          if (events[older].created_at > ev.created_at) return;
          events.splice(older, 1);
        }
        events.push(ev);
        for (const fn of listeners) fn(ev, 'hub');
      },
      remove: async (id) => {
        const at = events.findIndex((e) => e.id === id);
        if (at >= 0) events.splice(at, 1);
      },
      query: async (filters) => events.filter((e) => matchFilters(filters, e)),
      subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
      getMeta: async (k) => meta.get(k) ?? null,
      setMeta: async (k, v) => void meta.set(k, JSON.parse(JSON.stringify(v))),
    };
    const pool = {
      networks: { hub: ['wss://r'] },
      urlsOf: () => ['wss://r'],
      onlineOf: () => true,
      networkOf: () => 'hub',
      publish: async (ev) => (relay.push(ev), { ok: ['wss://r'] }),
      fetch: async (filters) => (asked++, relay.filter((e) => matchFilters(filters, e))),
      subscribe: (filters, h) => {
        setTimeout(() => {
          for (const e of relay) if (matchFilters(filters, e)) h.onevent(e, 'wss://r');
          h.oneose?.('wss://r');
        }, 5);
        return { close() {} };
      },
    };
    return { who, db, pool, pins, pq: new PostQuantum(who, { db, pool }, { pins }) };
  };
  return { relay, device, asked: () => asked };
}

test('a device learns a person’s key from the relays once, keeps it, and seals its own copy to its own key', async () => {
  mem.clear();
  const w = world();
  const ada = person();
  const bea = person();
  const A = w.device(ada);
  const B = w.device(bea);
  await A.pq.start();
  await B.pq.start();
  await B.pq.announce();
  assert.equal(w.relay.filter((e) => e.kind === KINDS.PQ_KEY && e.pubkey === bea.pk).length, 1, 'Bea’s key is on the relay');
  await B.pq.announce();
  assert.equal(w.relay.filter((e) => e.kind === KINDS.PQ_KEY).length, 1, 'published once while it is current');
  assert.equal(A.pq.known(bea.pk), null);
  const rumor = rumorOf(ada, bea.pk, 'hello');
  const theirs = await A.pq.wrap(rumor, bea.pk);
  assert.equal(w.asked(), 1, 'asked for when the first note goes to her');
  assert.equal((await B.pq.unwrap(theirs)).pq, true);
  assert.deepEqual((await B.pq.unwrap(theirs)).rumor, rumor);
  assert.equal(w.asked(), 2, 'Bea’s device asks for the key of who signed the envelope, once');
  assert.equal((await B.pq.unwrap(theirs)).signed, null, 'Ada has published none: nothing to check her signature against');
  // the relay loses the key (or withholds it): the device has it, and does not go back to plain wraps
  w.relay.length = 0;
  const again = await A.pq.wrap(rumorOf(ada, bea.pk, 'again'), bea.pk);
  assert.equal(w.asked(), 2, 'not asked again');
  assert.equal(nip59.unwrapEvent(again, hexToBytes(bea.sk)).kind, KINDS.PQ_ENVELOPE);
  // the next page on that device finds the key in its store
  const A2 = new PostQuantum(ada, { db: A.db, pool: A.pool });
  await A2.start();
  assert.ok(A2.known(bea.pk));
  // my own copy: to my own key, with no question to anyone
  const mine = await A.pq.wrap(rumor, ada.pk);
  assert.equal(nip59.unwrapEvent(mine, hexToBytes(ada.sk)).kind, KINDS.PQ_ENVELOPE);
  assert.deepEqual((await A.pq.unwrap(mine)).rumor, rumor);
  // someone with no key gets a plain wrap, and is asked for one once
  const cid = person();
  const plain = await A.pq.wrap(rumorOf(ada, cid.pk, 'hi'), cid.pk);
  assert.equal(nip59.unwrapEvent(plain, hexToBytes(cid.sk)).kind, KINDS.CHAT_MESSAGE);
  await A.pq.wrap(rumorOf(ada, cid.pk, 'hi again'), cid.pk);
  assert.equal(w.asked(), 3);
  for (const d of [A, B, { pq: A2 }]) d.pq.stop();
});

test('a device without the second secret: sealed to by others all the same; it reads once the secret is there', async () => {
  mem.clear();
  const w = world();
  const ada = person();
  const bea = person();
  const A = w.device(ada);
  const B = w.device(bea);
  const phone = w.device({ sk: bea.sk, pk: bea.pk }); // Bea's other device, signed in before the account had a second secret
  await A.pq.start();
  await B.pq.start();
  await B.pq.announce();
  await phone.pq.start();
  await phone.pq.synced;
  assert.equal(phone.pq.active, false);
  assert.ok(phone.pq.published, 'it sees that this key has a post-quantum key: a second secret exists somewhere');
  const rumor = rumorOf(ada, bea.pk, 'only for you');
  const wrap = await A.pq.wrap(rumor, bea.pk);
  await assert.rejects(phone.pq.unwrap(wrap), (err) => err.code === 'pq.needsSecret');
  await assert.rejects(phone.pq.unwrap(wrap), (err) => err.code === 'pq.needsSecret', 'asked twice, the same answer');
  // what the phone sends to itself goes to the published key too: no plain copy of a conversation that is sealed
  const own = await phone.pq.wrap(rumorOf(bea, ada.pk, 'from the phone'), bea.pk);
  assert.equal(nip59.unwrapEvent(own, hexToBytes(bea.sk)).kind, KINDS.PQ_ENVELOPE);
  // and to Ada, whose key the relay has, in an envelope: sealing needs no secret of one's own
  await A.pq.announce();
  const toAda = await phone.pq.wrap(rumorOf(bea, ada.pk, 'from the phone'), ada.pk);
  assert.equal((await A.pq.unwrap(toAda)).pq, true);
  phone.pq.setRoot(bea.root); // the password was entered
  assert.equal(phone.pq.active, true);
  assert.deepEqual((await phone.pq.unwrap(wrap)).rumor, rumor);
  assert.equal((await phone.pq.unwrap(own)).rumor.content, 'from the phone');
  for (const d of [A, B, phone]) d.pq.stop();
});

test('a second secret that gave way to the account’s: what was sealed to its key still opens, and the account’s key is published over it', async () => {
  mem.clear();
  const w = world();
  const ada = person();
  const bea = person();
  const accounts = newRoot(); // the secret Bea's account holds; her device had made `bea.root` itself
  const A = w.device(ada);
  const B = w.device(bea);
  await A.pq.start();
  await B.pq.start();
  await B.pq.announce();
  const early = await A.pq.wrap(rumorOf(ada, bea.pk, 'sealed to the first key'), bea.pk);
  // another device of Bea's publishes the key of the account's secret
  const other = w.device({ sk: bea.sk, pk: bea.pk, root: accounts });
  await new Promise((r) => setTimeout(r, 1100)); // a key event is told from the one before by its second
  await other.pq.start();
  await other.pq.announce({ force: true });
  await B.db.put(w.relay.filter((e) => e.kind === KINDS.PQ_KEY && e.pubkey === bea.pk).at(-1));
  await B.pq.myKeys();
  assert.equal(B.pq.foreign, true, 'this device sees that its key is not the published one');
  const before = w.relay.length;
  await B.pq.announce();
  assert.equal(w.relay.length, before, 'and does not publish over it by itself');
  B.pq.setRoot(accounts); // the password was entered
  await B.pq.myKeys();
  assert.equal(B.pq.foreign, false);
  assert.deepEqual((await B.pq.unwrap(early)).rumor.content, 'sealed to the first key', 'the key it gave up still opens what was sealed to it');
  const late = await A.pq.wrap(rumorOf(ada, bea.pk, 'sealed to whichever key A knows'), bea.pk);
  assert.equal((await B.pq.unwrap(late)).pq, true);
  // the next page on that device starts with both secrets
  const B2 = new PostQuantum({ sk: bea.sk, pk: bea.pk, root: accounts, prevRoots: [bea.root] }, { db: B.db, pool: B.pool });
  await B2.start();
  assert.deepEqual((await B2.unwrap(early)).rumor.content, 'sealed to the first key');
  for (const d of [A, B, other, { pq: B2 }]) d.pq.stop();
});

// ---- signatures (0.34) ----

/** A SubjectPublicKeyInfo and a PKCS #8 (the seed alone) for ML-DSA-65, as RFC 9881 writes them, for OpenSSL to read. */
const der = (tag, body) => Buffer.concat([Buffer.from([tag, ...(body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255])]), body]);
const MLDSA65 = Buffer.from([0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x12]);
const spkiOf = (publicKey) => der(0x30, Buffer.concat([der(0x30, MLDSA65), der(0x03, Buffer.concat([Buffer.from([0]), Buffer.from(publicKey)]))]));
const openssl = (() => {
  try {
    return createPublicKey({ key: spkiOf(mldsa65.keygen(new Uint8Array(32)).publicKey), format: 'der', type: 'spki' }) ? true : false;
  } catch {
    return false;
  }
})();

test('the vendored ML-DSA-65 against OpenSSL: the public key from the seed, a signature, a changed one', { skip: openssl ? false : 'this node’s OpenSSL has no ML-DSA (3.5 has)' }, () => {
  const seed = hexToBytes(newRoot());
  const { publicKey, secretKey } = mldsa65.keygen(seed);
  assert.equal(publicKey.length, SIG_KEY_BYTES);
  // OpenSSL makes the same public key of the same seed (FIPS 204's key generation, read from a seed-only PKCS #8)
  const pkcs8 = der(0x30, Buffer.concat([Buffer.from([2, 1, 0]), der(0x30, MLDSA65), der(0x04, der(0x80, Buffer.from(seed)))]));
  const theirs = createPublicKey(createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })).export({ type: 'spki', format: 'der' });
  assert.equal(Buffer.compare(theirs, spkiOf(publicKey)), 0, 'the same public key, in the same encoding');
  // and takes the library's signature (pure ML-DSA, no context), not a changed one or one on other words
  const msg = Buffer.from('wjs/pq/key/v1|…');
  const sig = mldsa65.sign(msg, secretKey);
  assert.equal(sig.length, SIG_BYTES);
  const key = createPublicKey({ key: spkiOf(publicKey), format: 'der', type: 'spki' });
  assert.equal(nodeVerify(null, msg, key, sig), true);
  assert.equal(nodeVerify(null, Buffer.from('other words'), key, sig), false);
  const changed = Uint8Array.from(sig);
  changed[100] ^= 1;
  assert.equal(nodeVerify(null, msg, key, changed), false);
  assert.equal(mldsa65.verify(changed, msg, publicKey), false);
});

test('the signing key: from the second secret, in the key event, vouching for the person and the hybrid key', async () => {
  const ada = person();
  const eve = person();
  const kem = await kemKeys(ada.root);
  const sig = await sigKeys(ada.root);
  assert.deepEqual((await sigKeys(ada.root)).publicKey, sig.publicKey, 'the same secret, the same key');
  assert.notDeepEqual((await sigKeys(eve.root)).publicKey, sig.publicKey);
  assert.deepEqual(mldsa65.keygen(rootKey(ada.root, 'sig/v1')).publicKey, sig.publicKey, 'from HKDF(root, "wjs/root/sig/v1")');
  assert.equal(sig.sid, sha256hex(sig.publicKey));
  const ev = buildKeyEvent(kem.publicKey, ada.sk, null, await signingTags(ada.pk, kem.publicKey, sig));
  assert.ok(verifyEvent(ev));
  assert.deepEqual(keyFromEvent(ev), kem.publicKey, 'a version before 0.34 reads the hybrid key as it did');
  const signing = signingFromEvent(ev);
  assert.equal(signing.sid, sig.sid);
  assert.deepEqual(signing.prev, []);
  assert.equal(await selfSigned(ev), true);
  // the same tags under another person's event: the signature names Ada
  const stolen = buildKeyEvent(kem.publicKey, eve.sk, null, ev.tags.filter((t) => t[0] === 'sig'));
  assert.equal(await selfSigned(stolen), false);
  // the signing key beside another hybrid key (a stranger's, put in Ada's place): it does not vouch for it
  const swapped = buildKeyEvent((await kemKeys(eve.root)).publicKey, ada.sk, ev, ev.tags.filter((t) => t[0] === 'sig'));
  assert.ok(verifyEvent(swapped), 'nostr’s signature is all a forger of those would need');
  assert.equal(await selfSigned(swapped), false);
  // an event without one, as 0.33 wrote it
  assert.equal(signingFromEvent(buildKeyEvent(kem.publicKey, ada.sk)), null);
  // an earlier key's word for this one
  const older = await sigKeys(newRoot());
  const withPrev = buildKeyEvent(kem.publicKey, ada.sk, ev, await signingTags(ada.pk, kem.publicKey, sig, [older]));
  assert.equal(signingFromEvent(withPrev).prev.length, 1);
  assert.deepEqual((await predecessor(withPrev, older.sid)).publicKey, older.publicKey);
  assert.equal(await predecessor(withPrev, (await sigKeys(newRoot())).sid), null, 'a key it does not name');
  const lying = buildKeyEvent(kem.publicKey, eve.sk, null, withPrev.tags.filter((t) => t[0] !== 'alg' && t[0] !== 'k'));
  assert.equal(await predecessor(lying, older.sid), null, 'the word was for Ada’s key, not for whoever copies it');
});

test('a signed envelope: the signature is over the ciphertexts, holds for the sender’s key only, and is dropped when it does not hold', async () => {
  mem.clear();
  const w = world();
  const ada = person();
  const bea = person();
  const A = w.device(ada);
  const B = w.device(bea);
  await A.pq.start();
  await B.pq.start();
  await A.pq.announce();
  await B.pq.announce();
  const rumor = rumorOf(ada, bea.pk, 'signed, for you');
  const sent = await A.pq.wrapped(rumor, bea.pk);
  assert.deepEqual({ pq: sent.pq, signed: sent.signed }, { pq: true, signed: true });
  const outer = nip59.unwrapEvent(sent.wrap, hexToBytes(bea.sk));
  const body = JSON.parse(outer.content);
  assert.deepEqual(Object.keys(body).sort(), ['alg', 'box', 'kem', 'kid', 's', 'sig', 'v']);
  assert.equal(body.s, (await sigKeys(ada.root)).sid);
  const got = await B.pq.unwrap(sent.wrap);
  assert.deepEqual({ rumor: got.rumor, pq: got.pq, signed: got.signed }, { rumor, pq: true, signed: true });
  assert.equal(B.pq.state(ada.pk), 'signed');
  // what a version before 0.34 makes of it: the rumor, as before
  assert.deepEqual(await openEnvelope(outer, bea.pk, await kemKeys(bea.root)), rumor);
  // the signature checked by hand: over who, to whom, which key and the two ciphertexts
  const { sig } = await unwrapRumor(sent.wrap, bea.sk, bea.pk, await kemKeys(bea.root));
  assert.equal(new TextDecoder().decode(sig.message), `wjs/pq/env/v1|${ada.pk}|${bea.pk}|${body.kid}|${sha256hex(Buffer.from(body.kem, 'base64url'))}|${sha256hex(Buffer.from(body.box))}`);
  assert.equal(await verifyEnvelope(sig, (await sigKeys(ada.root)).publicKey), true);
  assert.equal(await verifyEnvelope(sig, (await sigKeys(bea.root)).publicKey), false);
  // an envelope of Ada's without a signature (a device of hers on 0.33; or someone who forges nostr's signatures)
  const bare = await wrapRumor(rumorOf(ada, bea.pk, 'unsigned'), ada.sk, bea.pk, (await kemKeys(bea.root)).publicKey);
  assert.equal((await B.pq.unwrap(bare)).signed, false, 'read, and said to be unsigned');
  // signed with a key that is not the one Bea's device holds for Ada
  const other = await wrapRumor(rumorOf(ada, bea.pk, 'another key'), ada.sk, bea.pk, (await kemKeys(bea.root)).publicKey, { signer: await sigKeys(newRoot()) });
  assert.equal((await B.pq.unwrap(other)).signed, false);
  // a signature that does not hold: the right key named, over other ciphertexts (the wrap is not read at all)
  const real = await sigKeys(ada.root);
  const forged = await wrapRumor(rumorOf(ada, bea.pk, 'forged'), ada.sk, bea.pk, (await kemKeys(bea.root)).publicKey, {
    signer: { sid: real.sid, secretKey: (await sigKeys(newRoot())).secretKey },
  });
  await assert.rejects(B.pq.unwrap(forged), /signature that does not hold/);
  // someone who has no signing key: nothing to say about theirs
  const cid = person();
  const C = w.device({ sk: cid.sk, pk: cid.pk });
  await C.pq.start();
  const fromCid = await C.pq.wrapped(rumorOf(cid, bea.pk, 'no second secret here'), bea.pk);
  assert.deepEqual({ pq: fromCid.pq, signed: fromCid.signed }, { pq: true, signed: false }, 'sealed to her key, unsigned: it has no signing key');
  assert.equal((await B.pq.unwrap(fromCid.wrap)).signed, null);
  // my own copy: signed with my key, checked against it
  const mine = await A.pq.wrap(rumor, ada.pk);
  assert.equal((await A.pq.unwrap(mine)).signed, true);
  for (const d of [A, B, C]) d.pq.stop();
});

/** A key event of a person with a second secret; `after`: the one it takes the place of; `previous`: secrets it speaks for. */
async function keyEventOf(who, root, after = null, previous = []) {
  const kem = await kemKeys(root);
  const tags = await signingTags(who.pk, kem.publicKey, await sigKeys(root), await Promise.all(previous.map((r) => sigKeys(r))));
  return buildKeyEvent(kem.publicKey, who.sk, after, tags);
}
const settle = () => new Promise((r) => setTimeout(r, 450)); // the pins are written a moment after a key is taken

test('pins: a friend’s first signing key is pinned; a later key counts when the pinned one signed for it; one that does not is kept aside until accepted', async () => {
  mem.clear();
  const w = world();
  const ada = person();
  const bea = person();
  const pins = pinStore();
  const A = w.device(ada, { pins });
  await A.pq.start();
  A.pq.watch([bea.pk]); // Bea is a friend
  const first = await keyEventOf(bea, bea.root);
  assert.equal(await A.pq.offer(first), true);
  await settle();
  const sid1 = (await sigKeys(bea.root)).sid;
  assert.equal(pins.data[`pin:${bea.pk}`].s, sid1, 'pinned in the account’s settings, by its fingerprint');
  assert.equal(A.pq.pinned(bea.pk), true);
  assert.equal(A.pq.state(bea.pk), 'signed');

  // a forger's key event: Bea's nostr signature (forged, some day), a hybrid and a signing key of their own
  const forgerRoot = newRoot();
  const forged = await keyEventOf(bea, forgerRoot, first);
  assert.ok(verifyEvent(forged) && (await selfSigned(forged)), 'valid in every way but one: the pinned key did not sign for it');
  assert.equal(await A.pq.offer(forged), false);
  assert.equal(A.pq.state(bea.pk), 'changed');
  assert.deepEqual(A.pq.changedKeys(), [bea.pk]);
  assert.deepEqual(A.pq.known(bea.pk), (await kemKeys(bea.root)).publicKey, 'the key gone by is still the one known');
  assert.equal(A.db.events.filter((e) => e.kind === KINDS.PQ_KEY && e.pubkey === bea.pk)[0].id, first.id, 'and the store keeps it, not the newer one');
  const toBea = await A.pq.wrap(rumorOf(ada, bea.pk, 'still to the key I knew'), bea.pk);
  assert.equal((await unwrapRumor(toBea, bea.sk, bea.pk, await kemKeys(bea.root))).rumor.content, 'still to the key I knew');
  await assert.rejects(unwrapRumor(toBea, bea.sk, bea.pk, await kemKeys(forgerRoot)), /another key/);

  // the same key again from a device of hers that does not sign yet (0.33): nothing new, nothing lost
  const unsignedAgain = buildKeyEvent((await kemKeys(bea.root)).publicKey, bea.sk, forged);
  assert.equal(await A.pq.offer(unsignedAgain), false);
  assert.equal(A.pq.pinned(bea.pk), true);
  // another hybrid key with no signing key at all: a step back that the pinned key did not sign either
  const stepBack = buildKeyEvent((await kemKeys(newRoot())).publicKey, bea.sk, unsignedAgain);
  assert.equal(await A.pq.offer(stepBack), false);
  assert.deepEqual(A.pq.known(bea.pk), (await kemKeys(bea.root)).publicKey);

  // the next page on this device: the key gone by and the one kept aside are both still there
  const A2 = w.device(ada, { pins });
  A2.db.events.push(...A.db.events);
  await A2.db.setMeta('pq:changed', await A.db.getMeta('pq:changed'));
  await A2.pq.start();
  assert.equal(A2.pq.state(bea.pk), 'changed');
  assert.deepEqual(A2.pq.known(bea.pk), (await kemKeys(bea.root)).publicKey);

  // Bea's second secret really changed, and the device that held the old one says so: the old key's word for the new
  const moved = newRoot();
  const succession = await keyEventOf(bea, moved, stepBack, [bea.root]);
  assert.equal(await A.pq.offer(succession), true, 'taken by itself');
  await settle();
  assert.equal(pins.data[`pin:${bea.pk}`].s, (await sigKeys(moved)).sid, 'and the pin moves along');
  assert.equal(A.pq.state(bea.pk), 'signed');
  assert.deepEqual(A.pq.changedKeys(), []);
  // an envelope she signed with the earlier key (before it gave way) still checks out, by that word
  const B = w.device(bea);
  const early = await wrapRumor(rumorOf(bea, ada.pk, 'from before'), bea.sk, ada.pk, (await kemKeys(ada.root)).publicKey, { signer: await sigKeys(bea.root) });
  assert.equal((await A.pq.unwrap(early)).signed, true);

  // a key with no word from the pinned one (she lost her second secret and made a new one): the person decides
  const fresh = newRoot();
  const restart = await keyEventOf(bea, fresh, succession);
  assert.equal(await A.pq.offer(restart), false);
  assert.equal(A.pq.state(bea.pk), 'changed');
  assert.equal(await A.pq.trust(bea.pk), true);
  assert.equal(pins.data[`pin:${bea.pk}`].s, (await sigKeys(fresh)).sid);
  assert.deepEqual(A.pq.known(bea.pk), (await kemKeys(fresh)).publicKey);
  assert.equal(A.pq.state(bea.pk), 'signed');
  assert.equal(await A.pq.trust(bea.pk), false, 'nothing is kept aside any more');
  for (const d of [A, A2, B]) d.pq.stop();
});

test('pins on a new device: a friend is never written to in a plain wrap; with only a changed key on the relays, nothing goes out until it is accepted', async () => {
  mem.clear();
  const w = world();
  const ada = person();
  const bea = person();
  const pins = pinStore();
  const A = w.device(ada, { pins });
  await A.pq.start();
  A.pq.watch([bea.pk]);
  const first = await keyEventOf(bea, bea.root);
  w.relay.push(first);
  await A.pq.offer(first);
  await settle();
  // the relays hold a newer key event of Bea's that her pinned key did not sign; Ada signs in on a new device
  const forged = await keyEventOf(bea, newRoot(), first);
  w.relay.length = 0;
  w.relay.push(forged);
  const N = w.device(ada, { pins });
  await N.pq.start();
  N.pq.watch([bea.pk]);
  await settle(); // the friends' keys are asked for a moment after the list is known
  await N.pq.synced;
  assert.equal(N.pq.known(bea.pk), null, 'it has the pin, and no key the pin vouches for');
  assert.equal(N.pq.state(bea.pk), 'changed');
  await assert.rejects(N.pq.wrap(rumorOf(ada, bea.pk, 'hello'), bea.pk), (err) => err.code === 'pq.changed', 'not in a plain wrap, and not to the changed key');
  // the relays hold nothing of hers at all (withheld, or lost): the same, with another word for it
  w.relay.length = 0;
  const M = w.device(ada, { pins });
  await M.pq.start();
  await assert.rejects(M.pq.wrap(rumorOf(ada, bea.pk, 'hello'), bea.pk), (err) => err.code === 'pq.noKey');
  // someone who is not pinned and has no key: a plain wrap, as ever
  const cid = person();
  assert.equal((await M.pq.wrapped(rumorOf(ada, cid.pk, 'hi'), cid.pk)).pq, false);
  // Ada accepts the changed key on the new device: the pin moves for all her devices, and the first one follows
  assert.equal(await N.pq.trust(bea.pk), true);
  assert.equal((await N.pq.wrapped(rumorOf(ada, bea.pk, 'hello'), bea.pk)).pq, true);
  assert.equal(pins.data[`pin:${bea.pk}`].s, signingFromEvent(forged).sid);
  // the first device knew the old key and had not seen the new one: it comes from the relay, and the pin now names it
  w.relay.push(forged);
  assert.equal(await A.pq.offer(forged), true);
  assert.deepEqual(A.pq.known(bea.pk), keyFromEvent(forged));
  for (const d of [A, N, M]) d.pq.stop();
});

test('a friend pinned here who has not sealed to me yet writes plain wraps, and they count; after their first sealed and signed note, what comes unsigned in their name is bound to them', async () => {
  mem.clear();
  const w = world();
  const ada = person();
  const bea = person();
  const pins = pinStore();
  const B = w.device(bea, { pins });
  await B.pq.start();
  B.pq.watch([ada.pk]); // Ada is Bea's friend
  const adaKey = await keyEventOf(ada, ada.root);
  w.relay.push(adaKey);
  assert.equal(await B.pq.offer(adaKey), true);
  await settle();
  assert.equal(B.pq.pinned(ada.pk), true, 'Ada’s signing key is pinned on Bea’s side');
  // Ada looked for Bea's key before Bea had published one (a friend request answered at once): her device writes a
  // plain wrap, rightly. It is marked, and it counts: 0.34.3 refused it on the pin alone, and a "removed" was lost
  const early = await B.pq.unwrap(await wrapRumor(rumorOf(ada, bea.pk, 'before she had my key'), ada.sk, bea.pk));
  assert.deepEqual({ signed: early.signed, bound: early.bound }, { signed: false, bound: false });
  // her first sealed and signed note: written down beside the pin, in the account's settings
  const sid = (await sigKeys(ada.root)).sid;
  const first = await wrapRumor(rumorOf(ada, bea.pk, 'sealed and signed'), ada.sk, bea.pk, (await kemKeys(bea.root)).publicKey, { signer: await sigKeys(ada.root) });
  const got = await B.pq.unwrap(first);
  assert.deepEqual({ signed: got.signed, bound: got.bound }, { signed: true, bound: false });
  await settle();
  assert.equal(pins.data[`seals:${ada.pk}`]?.s, sid, 'Ada seals to Bea: written once, for every device of Bea’s');
  // from then on a plain wrap or an unsigned envelope in her name is bound to her: marked, and it acts on nothing
  const plain = await B.pq.unwrap(await wrapRumor(rumorOf(ada, bea.pk, 'plain, later'), ada.sk, bea.pk));
  assert.deepEqual({ signed: plain.signed, bound: plain.bound }, { signed: false, bound: true });
  const bare = await B.pq.unwrap(await wrapRumor(rumorOf(ada, bea.pk, 'unsigned envelope'), ada.sk, bea.pk, (await kemKeys(bea.root)).publicKey));
  assert.deepEqual({ signed: bare.signed, bound: bare.bound }, { signed: false, bound: true });
  // another device of Bea's knows it from the settings, before it has seen anything from Ada
  const B2 = w.device(bea, { pins });
  await B2.pq.start();
  const there = await B2.pq.unwrap(await wrapRumor(rumorOf(ada, bea.pk, 'plain, to the other device'), ada.sk, bea.pk));
  assert.deepEqual({ signed: there.signed, bound: there.bound }, { signed: false, bound: true });
  // someone who is no friend is never written down, and never bound
  const cy = person();
  const cyKey = await keyEventOf(cy, cy.root);
  assert.equal(await B.pq.offer(cyKey), true);
  const fromCy = await B.pq.unwrap(await wrapRumor(rumorOf(cy, bea.pk, 'hi'), cy.sk, bea.pk, (await kemKeys(bea.root)).publicKey, { signer: await sigKeys(cy.root) }));
  assert.deepEqual({ signed: fromCy.signed, bound: fromCy.bound }, { signed: true, bound: false });
  await settle();
  assert.equal(pins.data[`seals:${cy.pk}`], undefined);
  for (const d of [B, B2]) d.pq.stop();
});

test('a strict hub (policy.requireSigned): what comes unsigned from someone who signs is dropped; a first plain note and people who do not sign are read', async () => {
  mem.clear();
  const w = world();
  const ada = person();
  const bea = person();
  const pins = pinStore();
  const bd = w.device(bea);
  const B = { pq: new PostQuantum(bea, { db: bd.db, pool: bd.pool }, { pins, strict: true }) };
  await B.pq.start();
  B.pq.watch([ada.pk]);
  const adaKey = await keyEventOf(ada, ada.root);
  w.relay.push(adaKey);
  assert.equal(await B.pq.offer(adaKey), true);
  await settle();
  const sealedTo = (await kemKeys(bea.root)).publicKey;
  const refused = (err) => err.code === 'pq.unsigned';
  // before Ada has sealed to Bea: her plain wrap (she had not found Bea's key) is read and marked
  const first = await B.pq.unwrap(await wrapRumor(rumorOf(ada, bea.pk, 'first, plain'), ada.sk, bea.pk));
  assert.deepEqual({ signed: first.signed, bound: first.bound }, { signed: false, bound: false });
  // an envelope in her name without her signature: dropped, at once
  await assert.rejects(B.pq.unwrap(await wrapRumor(rumorOf(ada, bea.pk, 'unsigned envelope'), ada.sk, bea.pk, sealedTo)), refused);
  // signed by a key that is not hers: the same
  await assert.rejects(B.pq.unwrap(await wrapRumor(rumorOf(ada, bea.pk, 'another key'), ada.sk, bea.pk, sealedTo, { signer: await sigKeys(newRoot()) })), refused);
  // hers, signed: read; and from then on a plain wrap in her name is dropped too
  const real = await B.pq.unwrap(await wrapRumor(rumorOf(ada, bea.pk, 'signed'), ada.sk, bea.pk, sealedTo, { signer: await sigKeys(ada.root) }));
  assert.equal(real.signed, true);
  await settle();
  await assert.rejects(B.pq.unwrap(await wrapRumor(rumorOf(ada, bea.pk, 'plain, later'), ada.sk, bea.pk)), refused);
  // someone who does not sign at all: read as ever
  const cy = person();
  const plainCy = await B.pq.unwrap(await wrapRumor(rumorOf(cy, bea.pk, 'hi'), cy.sk, bea.pk));
  assert.equal(plainCy.signed, null);
  // the same unsigned envelope on a hub that is not strict: read, and marked
  const ld = w.device(bea);
  const L = new PostQuantum(bea, { db: ld.db, pool: ld.pool }, { pins });
  await L.start();
  await L.offer(adaKey);
  assert.equal((await L.unwrap(await wrapRumor(rumorOf(ada, bea.pk, 'unsigned, elsewhere'), ada.sk, bea.pk, sealedTo))).signed, false);
  for (const d of [B.pq, L]) d.stop();
});

test('the list of pins: whose key, which, since when, whether they seal to me; a friend’s pin stays, someone else’s can be forgotten', async () => {
  mem.clear();
  const w = world();
  const ada = person();
  const bea = person();
  const cy = person();
  const pins = pinStore();
  const A = w.device(ada, { pins });
  await A.pq.start();
  A.pq.watch([bea.pk]); // Bea is a friend; Cy was one
  const sb = (await sigKeys(bea.root)).sid;
  const sc = (await sigKeys(cy.root)).sid;
  await pins.set({ [`pin:${bea.pk}`]: { s: sb, at: 200 }, [`seals:${bea.pk}`]: { s: sb, at: 210 }, [`pin:${cy.pk}`]: { s: sc, at: 100 }, [`pin:${'x'.repeat(64)}`]: { s: 'nope' } });
  assert.deepEqual(A.pq.pinList(), [
    { pk: bea.pk, sid: sb, at: 200, seals: true, changed: false },
    { pk: cy.pk, sid: sc, at: 100, seals: false, changed: false },
  ]);
  assert.equal(readableKey(sb), sb.slice(0, 32).match(/.{4}/g).join(' '), 'eight groups of four, to read aloud');
  assert.equal(pairCode(sb, sc), pairCode(sc, sb), 'one code for a pair, whoever looks');
  assert.notEqual(pairCode(sb, sc), pairCode(sb, sb), 'another key, another code');
  assert.match(pairCode(sb, sc), /^([0-9a-f]{4} ){7}[0-9a-f]{4}$/);
  await assert.rejects(A.pq.unpin(bea.pk), (err) => err.code === 'pq.friendPin', 'a friend’s pin is what keeps a forged key out');
  await A.pq.unpin(cy.pk);
  assert.equal(pins.data[`pin:${cy.pk}`], undefined);
  assert.deepEqual(
    A.pq.pinList().map((p) => p.pk),
    [bea.pk],
  );
  const N = w.device(ada); // a device without the account's pins, or without the second secret, forgets nothing
  await assert.rejects(N.pq.unpin(cy.pk), (err) => err.code === 'pq.needsSecret');
  A.pq.stop();
});

test('a pin from another device of mine: a key this device took before it knew the pin gives way to it', async () => {
  mem.clear();
  const w = world();
  const ada = person();
  const bea = person();
  const pins = pinStore();
  // this device took a key event of Bea's when she was no friend yet (remembered here only)
  const A = w.device(ada, { pins });
  await A.pq.start();
  const taken = await keyEventOf(bea, newRoot());
  assert.equal(await A.pq.offer(taken), true);
  assert.equal(A.pq.pinned(bea.pk), false);
  // another device of Ada's pinned the key it saw: Bea's real one
  const real = await keyEventOf(bea, bea.root, taken);
  await pins.set({ [`pin:${bea.pk}`]: { s: signingFromEvent(real).sid, at: 1 } });
  await settle();
  assert.equal(A.pq.known(bea.pk), null, 'the key the pin does not name is not gone by any more');
  assert.equal(A.pq.state(bea.pk), 'changed');
  assert.equal(A.db.events.filter((e) => e.kind === KINDS.PQ_KEY).length, 0);
  // and the pinned one is taken when it comes
  assert.equal(await A.pq.offer(real), true);
  assert.equal(A.pq.pinned(bea.pk), true);
  assert.equal(A.pq.state(bea.pk), 'signed');
  A.pq.stop();
});

test('my key event: published with the signing key; said again when a device on an older version published it without; a secret that gave way signs for the one that counts', async () => {
  mem.clear();
  const w = world();
  const bea = person();
  const B = w.device(bea);
  await B.pq.start();
  await B.pq.announce();
  const mine = () => w.relay.filter((e) => e.kind === KINDS.PQ_KEY && e.pubkey === bea.pk);
  assert.equal(mine().length, 1);
  assert.equal(await selfSigned(mine()[0]), true);
  assert.ok(JSON.stringify(mine()[0]).length < 10_000, 'about 9 KB');
  await B.pq.announce();
  assert.equal(mine().length, 1, 'once while it is current');
  // a device of hers on 0.33 publishes the same hybrid key without a signing key, later
  const old = buildKeyEvent((await kemKeys(bea.root)).publicKey, bea.sk, mine()[0]);
  w.relay.push(old);
  await B.pq.offer(old);
  await B.pq.announce();
  assert.equal(mine().length, 3);
  assert.equal(await selfSigned(mine()[2]), true, 'said again with the signing key');
  assert.ok(mine()[2].created_at > old.created_at);
  // the account's secret arrives on this device, whose own gave way: its key event carries the old key's word
  const accounts = newRoot();
  B.pq.setRoot(accounts);
  await B.pq.announce({ force: true });
  const now_ = mine().at(-1);
  assert.equal(signingFromEvent(now_).sid, (await sigKeys(accounts)).sid);
  assert.ok(await predecessor(now_, (await sigKeys(bea.root)).sid));
  // another device of hers, which only ever had the account's secret, says the key again: the word is taken along
  const other = w.device({ sk: bea.sk, pk: bea.pk, root: accounts });
  await other.pq.start();
  await other.pq.offer(now_);
  await other.pq.announce({ force: true });
  assert.ok(await predecessor(mine().at(-1), (await sigKeys(bea.root)).sid), 'only a device that held the earlier secret can make it');
  // a friend who pinned the first key follows to the account's
  const ada = person();
  const pins = pinStore();
  const A = w.device(ada, { pins });
  await A.pq.start();
  A.pq.watch([bea.pk]);
  await A.pq.synced;
  await settle();
  assert.equal(pins.data[`pin:${bea.pk}`].s, (await sigKeys(accounts)).sid);
  assert.equal(A.pq.state(bea.pk), 'signed');
  for (const d of [A, B, other]) d.pq.stop();
});
