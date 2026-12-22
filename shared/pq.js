// Post-quantum sealing (0.33) and signing (0.34). What travels from one person
// to another goes in a gift wrap (NIP-59), whose key agreement is nostr's
// secp256k1: someone who keeps the ciphertext and can one day compute a secret
// key from a public key reads it. So the rumor is sealed once more before it is
// wrapped, under a key from a hybrid key encapsulation, X25519 with ML-KEM-768
// (the X-Wing KEM, the pairing TLS and OpenSSH use), to the reader's hybrid
// public key:
//
//   their key      kind 10790 (replaceable), signed by the person's nostr key:
//                  tags [["alg","mlkem768x25519"],["k", <key id>]], content the
//                  public key (1216 bytes, base64url)
//   my secret key  X-Wing's key pair from HKDF(second secret, "wjs/root/kem/v1")
//                  (shared/account.js): from nothing public
//   the envelope   a rumor of kind 7840 in the real rumor's place:
//                  { v: 1, alg, kid, kem: <ciphertext, 1120 bytes>, box: seal(k, rumor) }
//                  k = HKDF-SHA-256(shared secret, "wjs/pq/v1|<sender>|<reader>|<kid>")
//
// The envelope is sealed and wrapped as a rumor always was, so relays, the
// outbox, expiry and the sender's signature on the seal are what they were;
// reading it takes nostr's key agreement broken and both halves of the hybrid.
// A reader without a key gets the plain wrap. A key once seen is kept in the
// store and used from then on: a relay that withholds it later cannot talk a
// sender down. A device without the second secret cannot open an envelope and
// says so (`pq.needsSecret`): the wrap stays unread until the secret is there.
//
// Who a key belongs to rested on nostr's signature alone, which the same
// computer forges. So a person has a signing key too, ML-DSA-65 (FIPS 204),
// from HKDF(second secret, "wjs/root/sig/v1"):
//
//   in the key event   ["sig","mldsa65", <public key, 1952 bytes>, <signature, 3309 bytes>]:
//                      the signing key's word for the hybrid key and the person
//                      ("wjs/pq/key/v1|<person>|<sha256 hybrid key>|<sha256 signing key>");
//                      ["prev", <an earlier signing key>, <its signature>]: an earlier key's
//                      word for this one ("wjs/pq/next/v1|<person>|<sha256 earlier>|<sha256 this>"),
//                      made by a device whose second secret gave way to the account's
//   pins               the first signing key seen of a friend, by its SHA-256, in the account's
//                      settings (namespace `pq`, `pin:<friend>`): a later key event counts only
//                      when the pinned key signed it or signed the key that follows it. One
//                      that does not is kept aside (`changed`), and the person decides (`trust`).
//                      Someone who is no friend is remembered by the key event this device took.
//                      Beside it, `seals:<friend>`: the friend has sealed and signed a note to me
//                      (they have my key, so no device of theirs with the second secret writes
//                      to me in a plain wrap again); only from then on is an unsigned note of
//                      theirs refused where it would act by itself (`bound`).
//   in the envelope    s: <sha256 signing key>, sig: ML-DSA over
//                      "wjs/pq/env/v1|<sender>|<reader>|<kid>|<sha256 kem>|<sha256 box>":
//                      the ciphertexts, so it says nothing of the text. unwrap() says how a
//                      rumor came: signed true (it holds), false (none, from someone whose
//                      signing key this device has), null (nothing to check it against); a
//                      signature that does not hold is an error, and the wrap is dropped.
//
//   const pq = new PostQuantum(identity, net, { peers, pins });  await pq.start();
//   const wrap = await pq.wrap(rumor, toPk, { expires });   const { rumor, pq: sealed, signed } = await pq.unwrap(wrap);

import { previousRoots, rootKey } from './account.js';
import { KINDS, isHex64, keyId, now, OPEN_SMALL, open, seal, sign, supersedes } from './events.js';
import { bytesToHex, finalizeEvent, generateSecretKey, getEventHash, getPublicKey, hexToBytes, hkdf, nip44, nip59, sha256 } from './nostr.mjs';
import { baseStore, whole } from './peers.js';
import { directoryRelays, hintsAllowed } from './relaylists.js';
import { isSpaceNetwork } from './spaces.js';
import { b64urlToBytes, bytesToB64url, readJson, store } from './util.js';

export const ALG = 'mlkem768x25519';
export const KEY_BYTES = 1216;
export const KEM_BYTES = 1120;
export const SIG_ALG = 'mldsa65';
export const SIG_KEY_BYTES = 1952;
export const SIG_BYTES = 3309;
const MAX_PREV = 3; // earlier signing keys a key event vouches for: as many second secrets as a device keeps
const HEARD = 'pq:heard:'; // the store's meta entry, per key of mine: the account's pins were read from the relays here once
const PINS_WAIT = 20_000; // how long a device new to a key waits for the account's pins before it shows what it cannot judge yet
const SUSPECTS = 'pq:changed'; // the store's meta entry: key events kept aside, per person
const TWO_DAYS = 2 * 86_400;
const ASK_MS = 2500; // how long a first note to someone waits for their key
const ASK_AGAIN = 600_000; // someone without a key is asked for one again after ten minutes
const ANNOUNCE_EVERY = 86_400_000; // my key: published again a day later at the latest
const SYNC_WAIT = 4000;
const OPENED_MAX = 300;
const te = new TextEncoder();

let lib = null;
/** The vendored KEM and signatures (shared/pq-lib.mjs), loaded when the first note needs them. */
const load = () => {
  lib ||= import('./pq-lib.mjs');
  return lib;
};

/**
 * What the signature on a post is over (0.37): who wrote it, its kind, its address and the exact JSON of what is
 * sealed in it, without the signature. Inside the seal, so relays see no more than before; a reader checks it after
 * opening, against the signing key this device holds for the author.
 */
export const postMsg = (pubkey, kind, d, json) => te.encode(`wjs/pq/post/v1|${pubkey}|${kind}|${d}|${bytesToHex(sha256(te.encode(json)))}`);

/** The first 128 bits of a hex digest, in groups of four, as people read them aloud. */
export function readableKey(sid) {
  return String(sid || '')
    .slice(0, 32)
    .replace(/(.{4})(?=.)/g, '$1 ');
}

/**
 * The code two people compare (Settings, People): one per pair, made from both signing keys in an order that does not
 * depend on who looks, so both see the same groups. The same code on both phones means each has pinned the other's
 * real key; a different one means a key in between. One code to read instead of two keys (the first form showed "your
 * key" and "their key", and two keys with one name read as a mistake).
 * @param {string} mine  my signing key's fingerprint (`sid`)
 * @param {string} theirs  the one pinned for them
 */
export function pairCode(mine, theirs) {
  const [a, b] = [String(mine), String(theirs)].sort();
  return readableKey(bytesToHex(sha256(te.encode(`wjs/pq/pair/v1|${a}|${b}`))));
}

/** A note from someone who signs, without their signature, on a hub that reads such notes only signed (`strict`). */
export function unsignedRefused() {
  return Object.assign(new Error('Not signed, from someone who signs, on a hub that reads only signed notes from them.'), { code: 'pq.unsigned' });
}

/** A note on such a hub that cannot be judged yet: the writer's key, or the account's pins, are not on this device. */
export function notYet() {
  return Object.assign(new Error('Cannot be checked yet.'), { code: 'pq.waits' });
}

/** A wrap this device cannot open because it is sealed for a second secret it does not have (yet). */
export function needsSecret() {
  return Object.assign(new Error('Sealed for the second secret, which this device does not have.'), { code: 'pq.needsSecret' });
}

/** The hybrid key pair a second secret gives: { publicKey, secretKey, kid }. */
export async function kemKeys(rootHex) {
  const { xwing } = await load();
  const { publicKey, secretKey } = xwing.keygen(rootKey(rootHex, 'kem/v1'));
  return { publicKey, secretKey, kid: keyId(publicKey) };
}

/** A key's fingerprint: the SHA-256 of its bytes, as hex. What a pin holds and what an envelope names its signer by. */
export const fingerprintOf = (bytes) => bytesToHex(sha256(bytes));

/** The signing key pair a second secret gives (ML-DSA-65): { publicKey, secretKey, sid }, sid its fingerprint. */
export async function sigKeys(rootHex) {
  const { mldsa65 } = await load();
  const { publicKey, secretKey } = mldsa65.keygen(rootKey(rootHex, 'sig/v1'));
  return { publicKey, secretKey, sid: fingerprintOf(publicKey) };
}

const bindMsg = (pk, kemKey, sigKey) => te.encode(`wjs/pq/key/v1|${pk}|${fingerprintOf(kemKey)}|${fingerprintOf(sigKey)}`);
const nextMsg = (pk, prevSid, sid) => te.encode(`wjs/pq/next/v1|${pk}|${prevSid}|${sid}`);
const envMsg = (from, to, kid, kem, box) => te.encode(`wjs/pq/env/v1|${from}|${to}|${kid}|${fingerprintOf(kem)}|${fingerprintOf(te.encode(box))}`);

/**
 * The event that tells others a person's hybrid public key; `after`: a key event it has to take the place of;
 * `more`: the tags that carry the signing key (signingTags).
 */
export const buildKeyEvent = (publicKey, skHex, after = null, more = []) =>
  sign(
    {
      kind: KINDS.PQ_KEY,
      // newest wins on a relay: later than the one it replaces, whatever this device's clock says
      ...(after ? { created_at: Math.max(now(), after.created_at + 1) } : {}),
      tags: [['alg', ALG], ['k', keyId(publicKey)], ...more],
      content: bytesToB64url(publicKey),
    },
    skHex,
  );

/**
 * The tags of a key event that carry the signing key: its public key with its signature over the person and the
 * hybrid key, and for each earlier signing key its word for this one.
 * @param {string} pk  the person
 * @param {Uint8Array} kemKey  their hybrid public key
 * @param {{ publicKey: Uint8Array, secretKey: Uint8Array, sid: string }} keys  the signing key pair
 * @param {{ publicKey: Uint8Array, secretKey: Uint8Array, sid: string }[]} [previous]  key pairs of second secrets held before
 * @param {{ publicKey: Uint8Array, signature: Uint8Array, sid: string }[]} [carried]  proofs another device made, taken along
 */
export async function signingTags(pk, kemKey, keys, previous = [], carried = []) {
  const { mldsa65 } = await load();
  const tags = [['sig', SIG_ALG, bytesToB64url(keys.publicKey), bytesToB64url(mldsa65.sign(bindMsg(pk, kemKey, keys.publicKey), keys.secretKey))]];
  const seen = new Set([keys.sid]);
  for (const old of previous) {
    if (seen.has(old.sid)) continue;
    seen.add(old.sid);
    tags.push(['prev', bytesToB64url(old.publicKey), bytesToB64url(mldsa65.sign(nextMsg(pk, old.sid, keys.sid), old.secretKey))]);
  }
  for (const proof of carried) {
    if (seen.has(proof.sid)) continue;
    seen.add(proof.sid);
    tags.push(['prev', bytesToB64url(proof.publicKey), bytesToB64url(proof.signature)]);
  }
  return tags.slice(0, 1 + MAX_PREV);
}

/** The hybrid public key a key event carries, or null when it is not one this version reads. */
export function keyFromEvent(ev) {
  if (ev?.kind !== KINDS.PQ_KEY || !isHex64(ev.pubkey)) return null;
  if (ev.tags?.find((t) => t[0] === 'alg')?.[1] !== ALG) return null;
  try {
    const key = b64urlToBytes(String(ev.content || ''));
    return key.length === KEY_BYTES ? key : null;
  } catch {
    return null;
  }
}

const sized = (text, bytes) => {
  try {
    const b = b64urlToBytes(String(text || ''));
    return b.length === bytes ? b : null;
  } catch {
    return null;
  }
};

/**
 * What a key event says about signing: { publicKey, sid, signature, prev: [{ publicKey, sid, signature }] }, or null
 * when it has no signing key (a version before 0.34) or not one this version reads. Nothing is verified here.
 */
export function signingFromEvent(ev) {
  const tag = ev?.tags?.find((t) => t[0] === 'sig');
  if (!tag || tag[1] !== SIG_ALG) return null;
  const publicKey = sized(tag[2], SIG_KEY_BYTES);
  const signature = sized(tag[3], SIG_BYTES);
  if (!publicKey || !signature) return null;
  const prev = ev.tags
    .filter((t) => t[0] === 'prev')
    .slice(0, MAX_PREV)
    .map((t) => ({ publicKey: sized(t[1], SIG_KEY_BYTES), signature: sized(t[2], SIG_BYTES) }))
    .filter((x) => x.publicKey && x.signature)
    .map((x) => ({ ...x, sid: fingerprintOf(x.publicKey) }));
  return { publicKey, sid: fingerprintOf(publicKey), signature, prev };
}

/** Whether a key event's signing key vouches for the person and the hybrid key it carries. */
export async function selfSigned(ev, signing = signingFromEvent(ev)) {
  const kemKey = keyFromEvent(ev);
  if (!kemKey || !signing) return false;
  const { mldsa65 } = await load();
  try {
    return mldsa65.verify(signing.signature, bindMsg(ev.pubkey, kemKey, signing.publicKey), signing.publicKey);
  } catch {
    return false;
  }
}

/**
 * The earlier signing key with the fingerprint `sid` that a key event names, when that key signed for the event's
 * own signing key: { publicKey, sid }, else null.
 */
export async function predecessor(ev, sid, signing = signingFromEvent(ev)) {
  const proof = signing?.prev.find((p) => p.sid === sid);
  if (!proof) return null;
  const { mldsa65 } = await load();
  try {
    return mldsa65.verify(proof.signature, nextMsg(ev.pubkey, proof.sid, signing.sid), proof.publicKey) ? { publicKey: proof.publicKey, sid: proof.sid } : null;
  } catch {
    return null;
  }
}

/**
 * A gift wrap (NIP-59) of a rumor for one reader; with `expires`, the wrap carries NIP-40's `expiration` too,
 * so a relay drops it when the message goes (nostr-tools' createWrap takes no tags).
 * @param {object} rumor  with its id and pubkey (nip59.createRumor)
 * @param {Uint8Array} sk
 */
export function classicWrap(rumor, sk, to, expires = 0) {
  const sealed = nip59.createSeal(rumor, sk, to);
  if (!expires) return nip59.createWrap(sealed, to);
  const key = generateSecretKey();
  const content = nip44.encrypt(JSON.stringify(sealed), nip44.getConversationKey(key, to));
  const created_at = Math.round(now() - Math.random() * TWO_DAYS); // NIP-59: a time up to two days back, as createWrap does
  return finalizeEvent({ kind: KINDS.GIFT_WRAP, content, created_at, tags: [['p', to], ['expiration', String(expires)]] }, key);
}

const info = (from, to, kid) => te.encode(`wjs/pq/v1|${from}|${to}|${kid}`);

/**
 * The envelope for a rumor: the rumor sealed under a key from one encapsulation to the reader's hybrid key.
 * It says nothing of the rumor (not its kind, not its time: the envelope's own is up to two days back). With a
 * signing key, it is signed: the signature is over the ciphertexts and who they go between, and stands beside them.
 * @param {object} rumor  with its id and pubkey
 * @param {Uint8Array} sk  the sender's
 * @param {Uint8Array} theirKey  the reader's hybrid public key
 * @param {{ secretKey: Uint8Array, sid: string } | null} [signer]  the sender's signing key (sigKeys)
 */
export async function sealEnvelope(rumor, sk, toPk, theirKey, signer = null) {
  const { xwing, mldsa65 } = await load();
  const { cipherText, sharedSecret } = xwing.encapsulate(theirKey);
  const kid = keyId(theirKey);
  const from = getPublicKey(sk);
  const k = hkdf(sha256, sharedSecret, undefined, info(from, toPk, kid), 32); // bound to who seals it and who reads it
  const box = await seal(k, rumor);
  const signed = signer ? { s: signer.sid, sig: bytesToB64url(mldsa65.sign(envMsg(from, toPk, kid, cipherText, box), signer.secretKey)) } : {};
  const content = JSON.stringify({ v: 1, alg: ALG, kid, kem: bytesToB64url(cipherText), box, ...signed });
  return nip59.createRumor({ kind: KINDS.PQ_ENVELOPE, created_at: Math.round(now() - Math.random() * TWO_DAYS), tags: [['p', toPk]], content }, sk);
}

/**
 * The rumor inside an envelope, for the reader `myPk` with their hybrid keys. Throws when it is not for these keys,
 * was changed, or is not the rumor of the one who sealed the envelope (whose signature the seal carries).
 * @param {{ secretKey: Uint8Array, kid: string }} keys
 */
export async function openEnvelope(envelope, myPk, keys) {
  return (await readEnvelope(envelope, myPk, keys)).rumor;
}

/**
 * An envelope opened: its rumor, and its signature as it stands (`sig`: { s, signature, message }, to be checked
 * against the sender's signing key with the fingerprint `s`; null when the envelope carries none).
 */
async function readEnvelope(envelope, myPk, keys) {
  let body;
  try {
    body = readJson(envelope.content);
  } catch {
    body = null;
  }
  if (body?.v !== 1 || body.alg !== ALG || typeof body.kem !== 'string' || typeof body.box !== 'string') throw new Error('pq: not an envelope this version reads');
  if (body.kid !== keys.kid) throw new Error('pq: sealed for another key');
  const ct = b64urlToBytes(body.kem);
  if (ct.length !== KEM_BYTES) throw new Error('pq: not a ciphertext');
  const { xwing } = await load();
  const k = hkdf(sha256, xwing.decapsulate(ct, keys.secretKey), undefined, info(envelope.pubkey, myPk, keys.kid), 32);
  const rumor = await open(k, body.box, { max: OPEN_SMALL }); // throws when the key is not the one it was sealed with
  const sound =
    rumor &&
    typeof rumor === 'object' &&
    rumor.pubkey === envelope.pubkey && // the sealer's own rumor, as NIP-59 asks of a rumor
    Number.isInteger(rumor.kind) &&
    rumor.kind !== KINDS.PQ_ENVELOPE &&
    Number.isInteger(rumor.created_at) &&
    Array.isArray(rumor.tags) &&
    typeof rumor.content === 'string';
  if (!sound || getEventHash(rumor) !== rumor.id) throw new Error('pq: not the sender’s rumor');
  let sig = null;
  if (body.sig !== undefined || body.s !== undefined) {
    const signature = sized(body.sig, SIG_BYTES);
    if (!signature || !/^[0-9a-f]{64}$/.test(String(body.s || ''))) throw new Error('pq: not a signature');
    sig = { s: body.s, signature, message: envMsg(envelope.pubkey, myPk, keys.kid, ct, body.box) };
  }
  return { rumor, sig };
}

/** Whether an envelope's signature (readEnvelope's `sig`) is the signing key's. */
export async function verifyEnvelope(sig, publicKey) {
  const { mldsa65 } = await load();
  try {
    return mldsa65.verify(sig.signature, sig.message, publicKey);
  } catch {
    return false;
  }
}

/**
 * A wrap for one reader: with their hybrid key, the rumor in an envelope (signed, with `signer`); without, the
 * rumor as it is.
 * @param {object} rumor  a rumor, or what nip59.createRumor makes one of
 * @param {string} skHex
 * @param {Uint8Array | null} theirKey
 * @param {{ expires?: number, signer?: { secretKey: Uint8Array, sid: string } | null }} [options]
 */
export async function wrapRumor(rumor, skHex, toPk, theirKey = null, { expires = 0, signer = null } = {}) {
  const sk = hexToBytes(skHex);
  const full = rumor.id && rumor.pubkey ? rumor : nip59.createRumor(rumor, sk);
  return classicWrap(theirKey ? await sealEnvelope(full, sk, toPk, theirKey, signer) : full, sk, toPk, expires);
}

/**
 * What a wrap holds: { rumor, pq, sig } (pq: it came in an envelope; sig: the envelope's signature, unchecked, or
 * null). Throws as nip59.unwrapEvent does, as openEnvelope does, or `pq.needsSecret` when it is an envelope and
 * this device has no hybrid keys.
 * @param {{ secretKey: Uint8Array, kid: string } | null} keys
 * @param {{ secretKey: Uint8Array, kid: string }[]} [previous]  keys of second secrets this device held before
 */
export async function unwrapRumor(ev, skHex, myPk, keys = null, previous = []) {
  const outer = nip59.unwrapEvent(ev, hexToBytes(skHex)); // verifies the seal and that the rumor is the sealer's
  if (outer.kind !== KINDS.PQ_ENVELOPE) return { rumor: outer, pq: false, sig: null };
  if (!keys) throw needsSecret();
  let kid = '';
  try {
    kid = String(readJson(outer.content)?.kid || '');
  } catch {
    kid = '';
  }
  const { rumor, sig } = await readEnvelope(outer, myPk, previous.find((k) => k.kid === kid) || keys);
  return { rumor, pq: true, sig };
}

/** Nothing is sealed to a friend whose key changed in a way their pinned key did not sign, on a device that has no key of theirs it trusts. */
const changedKey = () => Object.assign(new Error('Their key changed, and the key you knew did not sign the new one.'), { code: 'pq.changed' });
/** A friend's signing key is pinned, and their key is nowhere to be found right now: no plain wrap in its place. */
const missingKey = () => Object.assign(new Error('Their key could not be found right now.'), { code: 'pq.noKey' });
const badSignature = () => new Error('pq: a signature that does not hold');

/** What a key event is, in a few words: its hybrid key, its signing key, the earlier keys it names. Two events of one shape say the same. */
const shapeOf = (kid, sid, prevSids) => `${kid} ${sid || '-'} ${[...prevSids].sort().join(',')}`;

export class PostQuantum {
  /**
   * @param {{ sk: string, pk: string, root?: string | null }} identity  root: the second secret, when this device has it
   * @param {{ pool: any, db: any }} net  any network's view; keys are looked for on every network people are reached on
   * @param {{ peers?: any, pins?: any, strict?: boolean }} [options]  strict: the hub's policy.requireSigned; peers: which network each person is reached on, and where they said
   *   they read; pins: the account's settings in the namespace `pq` (shared/settings.js, started), where the signing
   *   keys of friends are pinned; without it nobody is pinned and every person is remembered per device
   */
  constructor(identity, net, { peers = null, pins = null, strict = false } = {}) {
    this.sk = identity.sk;
    this.pk = identity.pk;
    this.root = isHex64(identity.root) ? identity.root : null;
    this.prevRoots = previousRoots(identity); // second secrets this device held before: what was sealed to their keys still opens
    this.pool = whole(net.pool);
    this.db = baseStore(net.db);
    this.peers = peers;
    this.pins = pins;
    // the hub's policy.requireSigned (HUB_REQUIRE_SIGNED): what comes unsigned from someone who signs is dropped, not marked
    this.strict = Boolean(strict);
    this.keys = new Map(); // pk -> { key, kid, event, sid, spk }: the key event this device goes by, of each person
    this.changed = new Map(); // pk -> a key event kept aside: newer, and not what the key known before vouches for
    this.vetting = new Map(); // pk -> the last look at one of their key events (one at a time per person)
    this.earlierKeys = new Map(); // `${event id}:${sid}` -> an earlier signing key that event vouches for, once checked
    this.asked = new Map(); // pk -> { at, done }: the relays were asked for this person's key
    this.watching = new Set([this.pk]);
    this.opened = new Map(); // wrap id -> what it holds (People and the inbox both look at every wrap)
    this.noting = new Set(); // friends whose first sealed and signed note to me is being written down (seals:)
    this.unsure = new Set(); // people whose signature could not be judged yet: their key, or my pins, were not here
    this.judgeListeners = new Set();
    this.listeners = new Set();
    this.doneKey = `wjs.pq.${this.pk.slice(0, 16)}`;
    this.mine = null; // my hybrid keys, once asked for
    this.myKid = null; // their id, once they are made
    this.signer = null; // my signing keys, once asked for
    this.synced = Promise.resolve(); // start() replaces it: the relays' first answer about the keys watched
  }

  async start() {
    // listen first, then read: a key stored between the two would be lost to this page otherwise. What the store
    // holds was looked at before it was stored (offer), so it is taken as it is.
    this.offStore = this.db.subscribe((ev) => ev.kind === KINDS.PQ_KEY && this.take(ev, { trusted: true }));
    const aside = (await Promise.resolve(this.db.getMeta?.(SUSPECTS)).catch(() => null)) || {};
    for (const [pk, ev] of Object.entries(aside)) if (isHex64(pk) && ev?.pubkey === pk && keyFromEvent(ev)) this.changed.set(pk, ev);
    for (const ev of await this.db.query([{ kinds: [KINDS.PQ_KEY] }])) await this.take(ev, { trusted: true });
    // a pin made or moved on another device of mine: what this device holds is looked at again
    this.offPins = this.pins?.onChange(() => this.recheck());
    this.listen();
    this.offConnect = this.pool.onConnect?.(() => this.announceSoon());
    this.announceSoon();
    this.pinSoon();
    return this;
  }

  stop() {
    this.sub?.close();
    this.offStore?.();
    this.offConnect?.();
    this.offPins?.();
    if (this.announcing) clearTimeout(this.announcing);
    if (this.relisten) clearTimeout(this.relisten);
    if (this.pinning) clearTimeout(this.pinning);
  }

  /** The keys of the people watched (me, my friends), from the relays, kept current while the page is open. */
  listen() {
    this.sub?.close();
    const authors = [...this.watching];
    this.synced = new Promise((resolve) => {
      const t = setTimeout(resolve, SYNC_WAIT);
      const arriving = [];
      this.sub = this.pool.subscribe([{ kinds: [KINDS.PQ_KEY], authors }], {
        onevent: (ev, url) => {
          arriving.push(this.offer(ev, this.pool.networkOf?.(url) || 'hub').catch(() => {}));
        },
        oneose: () => {
          clearTimeout(t);
          Promise.all(arriving).then(() => {
            this.answered = true;
            resolve();
          });
        },
      });
    });
  }

  /** People whose keys are kept current, and whose signing keys are pinned (friends): a friend who gets a key is sealed to from then on. */
  watch(pks) {
    const next = new Set([this.pk, ...pks.filter(isHex64)]);
    if (next.size === this.watching.size && [...next].every((pk) => this.watching.has(pk))) return;
    this.watching = next;
    if (this.relisten) clearTimeout(this.relisten);
    this.relisten = setTimeout(() => this.sub && this.listen(), 300);
    this.pinSoon();
  }

  // ---- other people's keys: which key event counts ----

  /** A key event from a relay: looked at, and stored when it is the one this device goes by from now on. */
  async offer(ev, network = 'hub') {
    if (!(await this.take(ev))) return false;
    await Promise.resolve(this.db.put(ev, network)).catch(() => {});
    return true;
  }

  /**
   * A key event: the newest per person counts, when the key known before vouches for it (vet). Resolves with
   * whether it is the person's key event now. `trusted`: from this device's store, where it was looked at before.
   */
  take(ev, { trusted = false } = {}) {
    if (!keyFromEvent(ev)) return Promise.resolve(false);
    const run = (this.vetting.get(ev.pubkey) || Promise.resolve()).then(() => this.vet(ev, trusted)).catch(() => false);
    this.vetting.set(ev.pubkey, run);
    return run;
  }

  /** The fingerprint of the signing key pinned for a person (a friend, on any device of mine), or null. */
  pinOf(pk) {
    const pin = this.pins?.get?.(`pin:${pk}`);
    return typeof pin?.s === 'string' && /^[0-9a-f]{64}$/.test(pin.s) ? pin.s : null;
  }

  /**
   * The signing key a friend has sealed and signed a note to me with, or null (`seals:<pk>` beside the pins). A
   * friend pinned here may not have found my key yet (it was not published when they looked, or not on their
   * relays): their device writes to me in a plain wrap then, rightly, and nothing tells that wrap from one made
   * with their nostr key alone. Once they have sealed to me they have my key, and a device of theirs with the
   * second secret seals and signs from then on (it pins me, and wrapped() refuses a plain wrap to someone pinned).
   */
  sealsOf(pk) {
    const seal = this.pins?.get?.(`seals:${pk}`);
    return typeof seal?.s === 'string' && /^[0-9a-f]{64}$/.test(seal.s) ? seal.s : null;
  }

  /** A friend's first sealed and signed note to me is written down, for every device of mine (once, friends only). */
  noteSealed(pk, sid) {
    if (!this.pins || !this.root || this.sealsOf(pk) || this.noting.has(pk)) return;
    if (!this.pinOf(pk) && !this.watching.has(pk)) return;
    this.noting.add(pk);
    Promise.resolve(this.pins.synced)
      .then(() => !this.pins.blocked && !this.sealsOf(pk) && this.pins.set({ [`seals:${pk}`]: { s: sid, at: now() } }))
      .catch(() => {})
      .finally(() => this.noting.delete(pk));
  }

  async vet(ev, trusted) {
    const key = keyFromEvent(ev);
    const have = this.keys.get(ev.pubkey);
    if (have && (have.event.id === ev.id || !supersedes(ev, have.event))) return false;
    const signing = signingFromEvent(ev);
    const entry = { key, kid: keyId(key), event: ev, sid: signing?.sid || null, spk: signing?.publicKey || null };
    // my own, whichever device published it (another second secret's shows as `foreign`); the store's
    if (trusted || ev.pubkey === this.pk) return this.accept(entry);
    if (this.pins) await this.pins.synced; // the pins of my other devices, before a first key is taken for the person's
    if (signing && !(await selfSigned(ev, signing))) return false; // a signing key that does not vouch for this hybrid key: no key event
    const ref = this.pinOf(ev.pubkey) || this.keys.get(ev.pubkey)?.sid || null;
    if (ref) {
      if (!signing) {
        // a device of theirs that does not sign yet published the same key again: nothing new, and the signed one stays
        if (have && have.kid === entry.kid) return false;
        return this.doubt(ev);
      }
      if (signing.sid !== ref && !(await predecessor(ev, ref, signing))) return this.doubt(ev);
    }
    return this.accept(entry);
  }

  accept(entry) {
    const pk = entry.event.pubkey;
    this.keys.set(pk, entry);
    // what was kept aside is settled by this one, unless it is newer still (the store's older key, read at a page's start)
    const aside = this.changed.get(pk);
    if (aside && !supersedes(aside, entry.event)) {
      this.changed.delete(pk);
      this.saveChanged();
    }
    this.emit();
    this.pinSoon();
    if (entry.sid && this.unsure.delete(pk)) this.judge();
    return true;
  }

  /** A key event the key known before does not vouch for: kept aside, not gone by, until the person says so (trust). */
  doubt(ev) {
    const had = this.changed.get(ev.pubkey);
    if (had?.id === ev.id) return false;
    if (had && !supersedes(ev, had)) return false;
    this.changed.set(ev.pubkey, ev);
    this.saveChanged();
    this.emit();
    return false;
  }

  saveChanged() {
    Promise.resolve(this.db.setMeta?.(SUSPECTS, Object.fromEntries(this.changed))).catch(() => {});
  }

  /** The pins changed (this device or another of mine pinned a key, or accepted a changed one): what is held here follows. */
  recheck() {
    this.emit(); // a page that shows who is pinned draws again
    for (const [pk, ev] of [...this.changed]) {
      if (this.pinOf(pk) && this.pinOf(pk) === signingFromEvent(ev)?.sid) this.retake(pk, ev);
    }
    for (const [pk, entry] of [...this.keys]) {
      const pin = this.pinOf(pk);
      if (!pin || pk === this.pk || entry.sid === pin) continue;
      // this device went by a key the pin does not name: it stays only as the pinned key's successor
      const run = (this.vetting.get(pk) || Promise.resolve())
        .then(async () => {
          const now_ = this.keys.get(pk);
          if (!now_ || now_.event.id !== entry.event.id || this.pinOf(pk) === now_.sid) return;
          if (now_.sid && (await predecessor(now_.event, this.pinOf(pk)))) return this.pinSoon();
          this.keys.delete(pk);
          await Promise.resolve(this.db.remove?.(now_.event.id)).catch(() => {});
          this.doubt(now_.event);
        })
        .catch(() => {});
      this.vetting.set(pk, run);
    }
  }

  /** A key event kept aside is looked at afresh, without the key this device went by standing in its way. */
  async retake(pk, ev) {
    const had = this.keys.get(pk);
    if (had?.event.id === ev.id) return true;
    this.keys.delete(pk);
    await this.offer(ev, this.peers?.of?.(pk) || 'hub');
    // whoever asked first had it taken (the pins' change and the person's word arrive together): what counts is that it is
    if (this.keys.get(pk)?.event.id === ev.id) return true;
    if (had && !this.keys.has(pk)) this.keys.set(pk, had);
    return false;
  }

  /**
   * The person's word that a changed key is theirs (they asked the friend, or the friend lost their second secret
   * and said so): the pin moves to it, on every device of mine, and it is the key gone by from now on.
   */
  async trust(pk) {
    const ev = this.changed.get(pk);
    if (!ev) return false;
    const signing = signingFromEvent(ev);
    if (signing && !(await selfSigned(ev, signing))) return false;
    // the pin follows, on every device of mine (written by a device that holds the second secret, like every pin)
    if (this.pins && this.root && (this.pinOf(pk) || this.watching.has(pk))) await this.pins.set({ [`pin:${pk}`]: signing ? { s: signing.sid, at: now() } : undefined });
    const ok = await this.retake(pk, ev);
    if (ok) this.asked.delete(pk);
    return ok;
  }

  /** The people whose key changed in a way the key known before did not sign. */
  changedKeys() {
    return [...this.changed.keys()];
  }

  /** Friends' signing keys are pinned a moment after they are known (once the pins of my other devices are in). */
  pinSoon() {
    if (!this.pins || this.pinning) return;
    this.pinning = setTimeout(() => {
      this.pinning = null;
      this.pinFriends().catch(() => {});
    }, 400);
  }

  async pinFriends() {
    // pins are written by a device that holds the second secret: the settings they are in are sealed with it
    if (!this.pins || !this.root) return;
    await this.pins.synced;
    if (this.pins.blocked) return;
    const patch = {};
    for (const pk of this.watching) {
      if (pk === this.pk) continue;
      const entry = this.keys.get(pk);
      if (!entry?.sid) continue;
      const pin = this.pinOf(pk);
      // the first signing key seen of a friend; or the key that the pinned one signed for (vet took it for that)
      if (!pin || (pin !== entry.sid && (await predecessor(entry.event, pin)))) patch[`pin:${pk}`] = { s: entry.sid, at: now() };
    }
    if (Object.keys(patch).length) await this.pins.set(patch);
  }

  /** The second secret arrived on this page: my keys exist now, and my key is published. */
  setRoot(root) {
    if (!isHex64(root) || root === this.root) return;
    if (this.root) this.prevRoots = [this.root, ...this.prevRoots.filter((r) => r !== this.root)].filter((r) => r !== root).slice(0, 3);
    this.root = root;
    this.before = null;
    this.beforeSig = null;
    this.mine = null;
    this.myKid = null;
    this.signer = null;
    this.opened.clear(); // what could not be opened without it is tried again
    this.announceSoon();
    this.pinSoon();
    this.emit();
  }

  // ---- my keys ----

  /** My hybrid keys, or null without the second secret. */
  myKeys() {
    if (!this.root) return Promise.resolve(null);
    if (!this.mine) {
      this.mine = kemKeys(this.root);
      this.mine.then((keys) => {
        this.myKid = keys.kid;
        this.emit();
      });
    }
    return this.mine;
  }

  /** The keys of second secrets this device held before (one that gave way to the account's). */
  oldKeys() {
    this.before ||= Promise.all(this.prevRoots.map((root) => kemKeys(root)));
    return this.before;
  }

  /** My signing keys, or null without the second secret. */
  mySigner() {
    if (!this.root) return Promise.resolve(null);
    this.signer ||= sigKeys(this.root);
    return this.signer;
  }

  /** My signature over a post of mine (`postMsg`): { s, sig } (base64url), or null without the second secret. */
  async signPost(message) {
    const signer = await this.mySigner();
    if (!signer) return null;
    const { mldsa65 } = await load();
    return { s: signer.sid, sig: bytesToB64url(mldsa65.sign(message, signer.secretKey)) };
  }

  /**
   * Whether `ps` is `from`'s signature over a post (`postMsg`): true; false when it does not hold under the key it
   * names, which this device holds for them (not their post: it is dropped); null when this device holds no key of
   * theirs with that fingerprint, which says nothing. Only keys already here count: reading a post asks no relay.
   */
  async checkPost(from, message, ps) {
    if (!ps || typeof ps.s !== 'string' || typeof ps.sig !== 'string') return null;
    let publicKey = null;
    if (from === this.pk) {
      publicKey = [await this.mySigner(), ...(await this.oldSigners())].find((k) => k?.sid === ps.s)?.publicKey || null;
    } else {
      const entry = this.keys.get(from);
      if (entry?.sid) publicKey = entry.sid === ps.s ? entry.spk : (await this.earlier(entry, ps.s))?.publicKey || null;
    }
    if (!publicKey) return null;
    let signature;
    try {
      signature = b64urlToBytes(ps.sig);
    } catch {
      return false;
    }
    return verifyEnvelope({ signature, message }, publicKey);
  }

  /**
   * What checkPost() has to go by for a person now: the fingerprint of their signing key here, or ''. For my own
   * posts, whether the second secret is here. A new value means that a post which could not be checked can be.
   */
  postKeyOf(pk) {
    if (pk === this.pk) return this.root ? 'mine' : '';
    return this.keys.get(pk)?.sid || '';
  }

  /** The signing keys of second secrets this device held before: they sign for the key that took their place. */
  oldSigners() {
    this.beforeSig ||= Promise.all(this.prevRoots.map((root) => sigKeys(root)));
    return this.beforeSig;
  }

  /** Whether this device seals to itself and reads what is sealed to the person. */
  get active() {
    return Boolean(this.root);
  }

  /** The key event of mine the relays or the store showed: a sign that this key has a second secret somewhere. */
  get published() {
    return this.keys.get(this.pk)?.event || null;
  }

  /**
   * The key event of mine carries another key than this device's second secret gives: another device of this key
   * made a second secret of its own. Neither publishes over the other; the page asks for the one to keep.
   */
  get foreign() {
    const seen = this.keys.get(this.pk);
    return Boolean(this.root && this.myKid && seen && seen.kid !== this.myKid);
  }

  /** A person's hybrid public key as far as this device knows it (no asking), or null. */
  known(pk) {
    return this.keys.get(pk)?.key || null;
  }

  /**
   * How things stand with a person, for a page to show: 'changed' (their key changed and the one known did not
   * sign the new one), 'signed' (what goes between us is sealed, and signed with a signing key of theirs this
   * device holds), 'sealed' (sealed; they have no signing key yet), 'none'.
   */
  state(pk) {
    if (this.changed.has(pk)) return 'changed';
    const entry = this.keys.get(pk);
    if (!this.root || !entry) return 'none';
    return entry.sid ? 'signed' : 'sealed';
  }

  /** Whether a person's signing key is pinned in the account (a friend's), and is the one this device goes by. */
  pinned(pk) {
    const pin = this.pinOf(pk);
    return Boolean(pin && this.keys.get(pk)?.sid === pin);
  }

  /**
   * The account's pins, for the list in Settings, People: whose signing key is pinned, which one (`sid`), since when
   * (`at`), whether they have sealed and signed a note to me (`seals`), and whether a newer key of theirs waits to be
   * accepted (`changed`); the newest pin first. Pins outlive a friendship, so the list holds people who are no
   * friends any more too.
   * @returns {{ pk: string, sid: string, at: number, seals: boolean, changed: boolean }[]}
   */
  pinList() {
    const out = [];
    for (const [k, v] of Object.entries(this.pins?.data || {})) {
      if (!k.startsWith('pin:')) continue;
      const pk = k.slice(4);
      const sid = this.pinOf(pk);
      if (!isHex64(pk) || !sid) continue;
      out.push({ pk, sid, at: Number(v?.at) || 0, seals: Boolean(this.sealsOf(pk)), changed: this.changed.has(pk) });
    }
    return out.sort((a, b) => b.at - a.at);
  }

  /**
   * A pin forgotten on the person's word, for someone who is no friend any more: the next key of theirs is taken as a
   * first one, as with a stranger. A friend's pin stays (it is what keeps a forged key out); remove the friend first.
   */
  async unpin(pk) {
    if (!this.pins || !this.root) throw needsSecret();
    if (this.watching.has(pk)) throw Object.assign(new Error('A friend’s key stays pinned.'), { code: 'pq.friendPin' });
    await this.pins.set({ [`pin:${pk}`]: undefined, [`seals:${pk}`]: undefined });
  }

  /**
   * A person's hybrid public key: the one this device knows, else the relays are asked once (their network, the
   * directory, where they said they read), and again after a while for someone who had none.
   */
  async keyOf(pk, { incoming = false } = {}) {
    if (pk === this.pk) return (await this.myKeys())?.publicKey || this.known(pk);
    const have = this.known(pk);
    if (have) return have;
    await this.askOnce(pk, !incoming || this.near(pk));
    return this.known(pk);
  }

  /**
   * The relays are asked for a person's key event although this device has one (a conversation with them opens):
   * someone who is no friend is not watched, and a key of theirs that changed would otherwise never be seen.
   */
  refresh(pk) {
    if (!isHex64(pk) || pk === this.pk) return Promise.resolve();
    return this.askOnce(pk, this.near(pk));
  }

  /** A friend of mine, or someone whose signing key is pinned. */
  near(pk) {
    return this.watching.has(pk) || Boolean(this.pinOf(pk));
  }

  /**
   * The relays asked for a person's key, at most every ten minutes. `theirs`: also the relays they say they read on.
   * Those anyone can name in a sealed note, and asking there shows whoever runs them this person's address: until
   * 0.38.1 two notes from a stranger were enough to have a page connect to a server of theirs. So they are asked for
   * a friend, or when this person writes to someone, not because of a note that came in.
   */
  askOnce(pk, theirs) {
    const asked = this.asked.get(pk);
    if (!asked || Date.now() - asked.at > ASK_AGAIN || (theirs && !asked.theirs)) this.asked.set(pk, { at: Date.now(), theirs, done: this.ask(pk, theirs).catch(() => {}) });
    return this.asked.get(pk).done;
  }

  async ask(pk, theirs = true) {
    const network = this.peers?.of?.(pk) || 'hub';
    const filter = [{ kinds: [KINDS.PQ_KEY], authors: [pk] }];
    const found = (events) => events.some((e) => keyFromEvent(e));
    const told = theirs && hintsAllowed(network) ? this.pool.guestUrls?.(this.peers?.relaysOf?.(pk, network) || [], 3) || [] : [];
    const directory = hintsAllowed(network) && this.pool.fetchAt ? directoryRelays() : [];
    const sources = [
      this.pool.fetch(filter, { network, ms: ASK_MS, until: found }),
      ...(directory.length ? [this.pool.fetchAt(directory, filter, { ms: ASK_MS })] : []),
      ...(told.length && this.pool.fetchAt ? [this.pool.fetchAt(told, filter, { ms: ASK_MS })] : []),
    ].map((asking) =>
      Promise.resolve(asking)
        .catch(() => [])
        .then(async (events) => {
          // looked at, then stored; a store that hands nothing back (a test's) is no reason to miss it
          for (const ev of events) await this.offer(ev, network).catch(() => {});
          return found(events);
        }),
    );
    // the first source that has the key is enough; without one, all have been heard
    await new Promise((resolve) => {
      let left = sources.length;
      for (const source of sources) source.then((hit) => (hit || --left <= 0) && resolve(null));
    });
  }

  /** My key on every network people are reached on, a moment after its relays are up; skipped while it is current. */
  announceSoon() {
    if (!this.root) return;
    if (this.announcing) clearTimeout(this.announcing);
    this.announcing = setTimeout(() => this.announce().catch(() => {}), 1500);
  }

  async announce({ force = false } = {}) {
    const mine = await this.myKeys();
    if (!mine || (this.foreign && !force)) return; // over another secret's key only when told this one counts (force)
    const signer = await this.mySigner();
    const olds = (await this.oldSigners()).filter((k) => k.sid !== signer.sid);
    // what the published event of mine says, when it is this secret's: the words of earlier keys another device of
    // mine put there are taken along (only a device that held such a secret can make them)
    const seen = this.keys.get(this.pk);
    const seenSigning = seen ? signingFromEvent(seen.event) : null;
    const carried = seen?.kid === mine.kid && seenSigning?.sid === signer.sid ? seenSigning.prev : [];
    const prevSids = [...new Set([...olds.map((k) => k.sid), ...carried.map((p) => p.sid)])].slice(0, MAX_PREV);
    const shape = shapeOf(mine.kid, signer.sid, prevSids);
    // a device of mine on a version before 0.34 publishes the key without its signing key: said again with it
    const stale = !seen || shapeOf(seen.kid, seenSigning?.sid, seenSigning?.prev.map((p) => p.sid) || []) !== shape;
    const done = store.get(this.doneKey, {}) || {};
    let event = null;
    for (const network of Object.keys(this.pool.networks || {})) {
      if (isSpaceNetwork(network)) continue; // people are reached on the hub's or the public network
      const urls = this.pool.urlsOf(network);
      if (!urls.length || !this.pool.onlineOf(network)) continue;
      const sig = `${shape} ${urls.join(' ')}`;
      if (!force && !stale && done[network]?.sig === sig && Date.now() - (done[network].at || 0) < ANNOUNCE_EVERY) continue;
      event ||= buildKeyEvent(mine.publicKey, this.sk, this.published, await signingTags(this.pk, mine.publicKey, signer, olds, carried));
      const res = await this.pool.publish(event, { network });
      if (hintsAllowed(network)) this.pool.publishAt?.(directoryRelays(), event).catch(() => {});
      if (res.ok.length > 0) {
        done[network] = { sig, at: Date.now() };
        await Promise.resolve(this.db.put(event, network)).catch(() => {});
      }
    }
    store.set(this.doneKey, done);
  }

  // ---- wraps ----

  /** A wrap of a rumor for `toPk`: in an envelope when their key is known or the relays have it. */
  async wrap(rumor, toPk, { expires = 0 } = {}) {
    return (await this.wrapped(rumor, toPk, { expires })).wrap;
  }

  /**
   * The same, with how it went: { wrap, pq, signed } (in an envelope; signed with my signing key). Someone whose
   * signing key is pinned never gets a plain wrap: with no key of theirs to seal to it throws `pq.changed` (their
   * key changed, and the person has not accepted it) or `pq.noKey` (the relays have none right now).
   */
  async wrapped(rumor, toPk, { expires = 0 } = {}) {
    let key = null;
    try {
      key = await this.keyOf(toPk);
    } catch {
      key = null;
    }
    if (!key && toPk !== this.pk && this.pinOf(toPk)) throw this.changed.has(toPk) ? changedKey() : missingKey();
    const signer = key ? await this.mySigner() : null;
    return { wrap: await wrapRumor(rumor, this.sk, toPk, key, { expires, signer }), pq: Boolean(key), signed: Boolean(signer) };
  }

  /**
   * What a wrap for me holds: { rumor, pq, signed, bound, waits }. `signed`: true, the envelope's signature is the
   * sender's; false, there is none (an envelope without one, or one by a key this device does not hold for them, or
   * a plain wrap) though this device holds a signing key of the sender; null, nothing to check it against (a sender
   * without a signing key). A plain wrap from someone who signs is `false` since 0.34.3: until then it was `null`,
   * and whoever held their nostr key could write as them with no mark at all. `bound`: the sender is a friend whose
   * signing key is pinned here and who has sealed and signed to me before (sealsOf): what comes unsigned from them
   * may be from whoever holds their nostr key, and what would act by itself is refused. A friend who has not
   * sealed to me yet, or someone merely known, writes in a plain wrap when they could not find my key in time.
   * 0.34.3 refused on the pin alone, and a friend's "removed" sent before they had found the new friend's key was
   * lost (Armory's hub suite: friends accepted and removed within the two seconds before a key is published).
   * `waits`: this is not the last word. The account's pins are not on this device yet, or a friend's envelope is
   * signed and the key to check it with is not here: a message is shown as it stands and looked at again (onJudge, or
   * the next page), a change, a removal or a share waits. Until 0.38.1 a pinned friend whose key event a device did
   * not hold had "nothing to check", so on a device that had just signed in whoever held a friend's nostr key could
   * rewrite what that friend had signed, or take the friend away, with no mark; also on a strict hub.
   * Throws `pq.needsSecret` for an envelope while this device has no second secret, an error for a signature that
   * does not hold, and on a strict hub (policy.requireSigned) `pq.unsigned` for what that hub reads only signed and
   * `pq.waits` for what cannot be judged yet.
   */
  unwrap(ev) {
    let p = this.opened.get(ev.id);
    if (!p) {
      p = Promise.all([this.myKeys(), this.oldKeys()]).then(async ([keys, old]) => {
        const { rumor, pq, sig } = await unwrapRumor(ev, this.sk, this.pk, keys, old);
        const from = rumor.pubkey;
        const sure = from === this.pk || (await this.pinsKnown());
        const verdict = pq
          ? await this.check(from, sig).catch((err) => {
              throw Object.assign(err, { rumor: rumor.id }); // which note it was: it may have been shown while it could not be judged
            })
          : { signed: this.signs(from) ? false : null, waits: false };
        const signed = verdict.signed;
        const waits = verdict.waits || !sure;
        if (signed === true && from !== this.pk) this.noteSealed(from, sig.s);
        const bound = from !== this.pk && Boolean(this.pinOf(from)) && Boolean(this.sealsOf(from));
        // a strict hub reads someone who signs only signed: an envelope without their signature, and a plain wrap from a
        // friend who has sealed and signed to me before. A plain wrap from someone who has not found my key yet stays
        // readable (a first note, a friend's first answer): nothing tells it from a forged one, and refusing it would
        // refuse every new contact. My own other devices are not held to it (one on an older version writes my copies)
        if (this.strict && from !== this.pk && waits) throw notYet();
        if (this.strict && from !== this.pk && signed === false && (pq || bound)) throw unsignedRefused();
        return { rumor, pq, signed, bound, waits };
      });
      this.opened.set(ev.id, p);
      if (this.opened.size > OPENED_MAX) this.opened.delete(this.opened.keys().next().value);
      const again = () => this.opened.delete(ev.id);
      p.then(
        (o) => o.waits && again(),
        (err) => (err?.code === 'pq.needsSecret' || err?.code === 'pq.waits') && again(), // tried again when the secret, the key or the pins are here
      );
    }
    return p;
  }

  /** Whether this device holds a signing key of a person (theirs pinned, or a key event of theirs with one), or of mine. */
  signs(pk) {
    if (pk === this.pk) return Boolean(this.root);
    return Boolean(this.keys.get(pk)?.sid || this.pinOf(pk));
  }

  /**
   * Whether the account's pins are on this device: read from its store, where a page before this one had them from the
   * relays, or heard now. False when they are not after a while, or while this device lacks the secret they are under.
   */
  async pinsKnown() {
    if (!this.pins?.heard) return true; // nobody is pinned here
    await this.pins.applying;
    if (this.pins.blocked) return false;
    if (this.pins.newest?.[2] || this.pins.newest?.[1]) return true; // the account's list is here
    this.pinsHeard ||= this.hearPins();
    return this.pinsHeard;
  }

  async hearPins() {
    const name = HEARD + this.pk;
    if (await Promise.resolve(this.db.getMeta?.(name)).catch(() => null)) return true;
    let late = false;
    const heard = this.pins.heard.then(() => {
      this.pinsHeard = Promise.resolve(true);
      if (!this.pins.blocked) Promise.resolve(this.db.setMeta?.(name, 1)).catch(() => {});
      if (late) this.judge();
      return true;
    });
    const wait = new Promise((resolve) => {
      const t = setTimeout(() => {
        late = true;
        resolve(false);
      }, PINS_WAIT);
      t.unref?.();
      heard.then(() => clearTimeout(t));
    });
    return Promise.race([heard, wait]);
  }

  /** What was not judged yet may be now: a key arrived, or the account's pins. */
  onJudge(fn) {
    this.judgeListeners.add(fn);
    return () => this.judgeListeners.delete(fn);
  }

  judge() {
    for (const fn of this.judgeListeners) fn();
  }

  /** An envelope's signature against the signing key this device holds for its sender: { signed, waits } (see unwrap). */
  async check(from, sig) {
    const says = (signed, waits = false) => ({ signed, waits });
    if (from === this.pk) {
      // my own copy, or a note to myself: this secret's signing key, or one of a secret this device held before
      if (!sig) return says(this.root ? false : null);
      const mine = [await this.mySigner(), ...(await this.oldSigners())].find((k) => k?.sid === sig.s);
      if (!mine) return says(null); // another device of mine, with another second secret
      if (!(await verifyEnvelope(sig, mine.publicKey))) throw badSignature();
      return says(true);
    }
    // someone who signs has a key event: the relays are asked for it once
    if (!this.keys.get(from) && sig) await this.keyOf(from, { incoming: true }).catch(() => null);
    const entry = this.keys.get(from);
    if (!entry?.sid) {
      // a friend whose signing key is pinned signs: an envelope without a signature is not theirs for certain, and one
      // with a signature is judged once their key is here
      if (!this.pinOf(from)) return says(null);
      if (sig) this.unsure.add(from);
      return says(false, Boolean(sig));
    }
    if (!sig) return says(false);
    const publicKey = entry.sid === sig.s ? entry.spk : (await this.earlier(entry, sig.s))?.publicKey;
    if (!publicKey) return says(false); // signed with a key this device does not hold for them
    if (!(await verifyEnvelope(sig, publicKey))) throw badSignature();
    return says(true);
  }

  /** An earlier signing key of a person, by its fingerprint, when the key event gone by vouches for it (checked once). */
  earlier(entry, sid) {
    const name = `${entry.event.id}:${sid}`;
    if (!this.earlierKeys.has(name)) {
      this.earlierKeys.set(name, predecessor(entry.event, sid));
      if (this.earlierKeys.size > 200) this.earlierKeys.delete(this.earlierKeys.keys().next().value);
    }
    return this.earlierKeys.get(name);
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    for (const fn of this.listeners) fn();
  }
}
