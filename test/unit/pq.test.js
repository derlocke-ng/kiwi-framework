// The post-quantum seal (shared/pq.js): the vendored KEM against the X-Wing draft's own test vector and against a
// second computation of its combiner (node's SHAKE256, SHA3-256 and X25519); keys from the second secret; the
// envelope inside a gift wrap (what a reader with the keys gets, what someone with only the nostr key gets, what a
// changed or mislabelled envelope gets); and the keys of others as a device learns and keeps them.
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, diffieHellman } from 'node:crypto';
import { test } from 'node:test';

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};
const { ml_kem768 } = await import('@noble/post-quantum/ml-kem.js');
const { xwing } = await import('../../shared/pq-lib.mjs');
const { newRoot, rootKey } = await import('../../shared/account.js');
const { KINDS, keyId } = await import('../../shared/events.js');
const { bytesToHex, generateSecretKey, getPublicKey, hexToBytes, matchFilters, nip59, verifyEvent } = await import('../../shared/nostr.mjs');
const { ALG, KEM_BYTES, KEY_BYTES, PostQuantum, buildKeyEvent, kemKeys, keyFromEvent, openEnvelope, sealEnvelope, unwrapRumor, wrapRumor } = await import('../../shared/pq.js');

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
  assert.deepEqual(await unwrapRumor(plain, bea.sk, bea.pk, beaKeys), { rumor, pq: false });
  assert.deepEqual(await unwrapRumor(plain, bea.sk, bea.pk, null), { rumor, pq: false }, 'which a device without the second secret reads too');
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

/** A relay in memory and a device on it, with what PostQuantum asks of a store and a pool. */
function world() {
  const relay = [];
  let asked = 0;
  const device = (who) => {
    const events = [];
    const listeners = new Set();
    const db = {
      put: async (ev) => {
        if (events.some((e) => e.id === ev.id)) return;
        events.push(ev);
        for (const fn of listeners) fn(ev, 'hub');
      },
      query: async (filters) => events.filter((e) => matchFilters(filters, e)),
      subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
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
    return { who, db, pool, pq: new PostQuantum(who, { db, pool }) };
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
  // the relay loses the key (or withholds it): the device has it, and does not go back to plain wraps
  w.relay.length = 0;
  const again = await A.pq.wrap(rumorOf(ada, bea.pk, 'again'), bea.pk);
  assert.equal(w.asked(), 1, 'not asked again');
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
  assert.equal(w.asked(), 2);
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
