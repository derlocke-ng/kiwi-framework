// Post-quantum sealing (0.33). What travels from one person to another goes
// in a gift wrap (NIP-59), whose key agreement is nostr's secp256k1: someone
// who keeps the ciphertext and can one day compute a secret key from a public
// key reads it. So the rumor is sealed once more before it is wrapped, under a
// key from a hybrid key encapsulation, X25519 with ML-KEM-768 (the X-Wing
// KEM, the pairing TLS and OpenSSH use), to the reader's hybrid public key:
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
//   const pq = new PostQuantum(identity, net, { peers });  await pq.start();
//   const wrap = await pq.wrap(rumor, toPk, { expires });   const { rumor, pq: sealed } = await pq.unwrap(wrap);

import { previousRoots, rootKey } from './account.js';
import { KINDS, isHex64, keyId, now, open, seal, sign, supersedes } from './events.js';
import { finalizeEvent, generateSecretKey, getEventHash, getPublicKey, hexToBytes, hkdf, nip44, nip59, sha256 } from './nostr.mjs';
import { baseStore, whole } from './peers.js';
import { directoryRelays, hintsAllowed } from './relaylists.js';
import { isSpaceNetwork } from './spaces.js';
import { b64urlToBytes, bytesToB64url, store } from './util.js';

export const ALG = 'mlkem768x25519';
export const KEY_BYTES = 1216;
export const KEM_BYTES = 1120;
const TWO_DAYS = 2 * 86_400;
const ASK_MS = 2500; // how long a first note to someone waits for their key
const ASK_AGAIN = 600_000; // someone without a key is asked for one again after ten minutes
const ANNOUNCE_EVERY = 86_400_000; // my key: published again a day later at the latest
const SYNC_WAIT = 4000;
const OPENED_MAX = 300;
const te = new TextEncoder();

let lib = null;
/** The vendored KEM (shared/pq-lib.mjs), loaded when the first note needs it. */
const load = () => {
  lib ||= import('./pq-lib.mjs');
  return lib;
};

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

/** The event that tells others a person's hybrid public key; `after`: a key event it has to take the place of. */
export const buildKeyEvent = (publicKey, skHex, after = null) =>
  sign(
    {
      kind: KINDS.PQ_KEY,
      // newest wins on a relay: later than the one it replaces, whatever this device's clock says
      ...(after ? { created_at: Math.max(now(), after.created_at + 1) } : {}),
      tags: [['alg', ALG], ['k', keyId(publicKey)]],
      content: bytesToB64url(publicKey),
    },
    skHex,
  );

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
 * It says nothing of the rumor (not its kind, not its time: the envelope's own is up to two days back).
 * @param {object} rumor  with its id and pubkey
 * @param {Uint8Array} sk  the sender's
 * @param {Uint8Array} theirKey  the reader's hybrid public key
 */
export async function sealEnvelope(rumor, sk, toPk, theirKey) {
  const { xwing } = await load();
  const { cipherText, sharedSecret } = xwing.encapsulate(theirKey);
  const kid = keyId(theirKey);
  const k = hkdf(sha256, sharedSecret, undefined, info(getPublicKey(sk), toPk, kid), 32); // bound to who seals it and who reads it
  const content = JSON.stringify({ v: 1, alg: ALG, kid, kem: bytesToB64url(cipherText), box: await seal(k, rumor) });
  return nip59.createRumor({ kind: KINDS.PQ_ENVELOPE, created_at: Math.round(now() - Math.random() * TWO_DAYS), tags: [['p', toPk]], content }, sk);
}

/**
 * The rumor inside an envelope, for the reader `myPk` with their hybrid keys. Throws when it is not for these keys,
 * was changed, or is not the rumor of the one who sealed the envelope (whose signature the seal carries).
 * @param {{ secretKey: Uint8Array, kid: string }} keys
 */
export async function openEnvelope(envelope, myPk, keys) {
  let body;
  try {
    body = JSON.parse(envelope.content);
  } catch {
    body = null;
  }
  if (body?.v !== 1 || body.alg !== ALG || typeof body.kem !== 'string' || typeof body.box !== 'string') throw new Error('pq: not an envelope this version reads');
  if (body.kid !== keys.kid) throw new Error('pq: sealed for another key');
  const ct = b64urlToBytes(body.kem);
  if (ct.length !== KEM_BYTES) throw new Error('pq: not a ciphertext');
  const { xwing } = await load();
  const k = hkdf(sha256, xwing.decapsulate(ct, keys.secretKey), undefined, info(envelope.pubkey, myPk, keys.kid), 32);
  const rumor = await open(k, body.box); // throws when the key is not the one it was sealed with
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
  return rumor;
}

/**
 * A wrap for one reader: with their hybrid key, the rumor in an envelope; without, the rumor as it is.
 * @param {object} rumor  a rumor, or what nip59.createRumor makes one of
 * @param {string} skHex
 * @param {Uint8Array | null} theirKey
 */
export async function wrapRumor(rumor, skHex, toPk, theirKey = null, { expires = 0 } = {}) {
  const sk = hexToBytes(skHex);
  const full = rumor.id && rumor.pubkey ? rumor : nip59.createRumor(rumor, sk);
  return classicWrap(theirKey ? await sealEnvelope(full, sk, toPk, theirKey) : full, sk, toPk, expires);
}

/**
 * What a wrap holds: { rumor, pq } (pq: it came in an envelope). Throws as nip59.unwrapEvent does, as openEnvelope
 * does, or `pq.needsSecret` when it is an envelope and this device has no hybrid keys.
 * @param {{ secretKey: Uint8Array, kid: string } | null} keys
 * @param {{ secretKey: Uint8Array, kid: string }[]} [previous]  keys of second secrets this device held before
 */
export async function unwrapRumor(ev, skHex, myPk, keys = null, previous = []) {
  const outer = nip59.unwrapEvent(ev, hexToBytes(skHex)); // verifies the seal and that the rumor is the sealer's
  if (outer.kind !== KINDS.PQ_ENVELOPE) return { rumor: outer, pq: false };
  if (!keys) throw needsSecret();
  let kid = '';
  try {
    kid = String(JSON.parse(outer.content)?.kid || '');
  } catch {
    kid = '';
  }
  return { rumor: await openEnvelope(outer, myPk, previous.find((k) => k.kid === kid) || keys), pq: true };
}

export class PostQuantum {
  /**
   * @param {{ sk: string, pk: string, root?: string | null }} identity  root: the second secret, when this device has it
   * @param {{ pool: any, db: any }} net  any network's view; keys are looked for on every network people are reached on
   * @param {{ peers?: any }} [options]  peers: which network each person is reached on, and where they said they read
   */
  constructor(identity, net, { peers = null } = {}) {
    this.sk = identity.sk;
    this.pk = identity.pk;
    this.root = isHex64(identity.root) ? identity.root : null;
    this.prevRoots = previousRoots(identity); // second secrets this device held before: what was sealed to their keys still opens
    this.pool = whole(net.pool);
    this.db = baseStore(net.db);
    this.peers = peers;
    this.keys = new Map(); // pk -> { key, kid, event }: the newest key event seen of each person
    this.asked = new Map(); // pk -> { at, done }: the relays were asked for this person's key
    this.watching = new Set([this.pk]);
    this.opened = new Map(); // wrap id -> what it holds (People and the inbox both look at every wrap)
    this.listeners = new Set();
    this.doneKey = `wjs.pq.${this.pk.slice(0, 16)}`;
    this.mine = null; // my hybrid keys, once asked for
    this.myKid = null; // their id, once they are made
    this.synced = Promise.resolve(); // start() replaces it: the relays' first answer about the keys watched
  }

  async start() {
    // listen first, then read: a key stored between the two would be lost to this page otherwise
    this.offStore = this.db.subscribe((ev) => ev.kind === KINDS.PQ_KEY && this.take(ev));
    for (const ev of await this.db.query([{ kinds: [KINDS.PQ_KEY] }])) this.take(ev);
    this.listen();
    this.offConnect = this.pool.onConnect?.(() => this.announceSoon());
    this.announceSoon();
    return this;
  }

  stop() {
    this.sub?.close();
    this.offStore?.();
    this.offConnect?.();
    if (this.announcing) clearTimeout(this.announcing);
    if (this.relisten) clearTimeout(this.relisten);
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
          arriving.push(Promise.resolve(this.db.put(ev, this.pool.networkOf?.(url) || 'hub')).catch(() => {}));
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

  /** People whose keys are kept current (friends): a friend who gets a key is sealed to from then on. */
  watch(pks) {
    const next = new Set([this.pk, ...pks.filter(isHex64)]);
    if (next.size === this.watching.size && [...next].every((pk) => this.watching.has(pk))) return;
    this.watching = next;
    if (this.relisten) clearTimeout(this.relisten);
    this.relisten = setTimeout(() => this.sub && this.listen(), 300);
  }

  /** A key event from the store or a relay: the newest per person counts. */
  take(ev) {
    const key = keyFromEvent(ev);
    if (!key) return;
    const have = this.keys.get(ev.pubkey);
    if (have && !supersedes(ev, have.event)) return;
    this.keys.set(ev.pubkey, { key, kid: keyId(key), event: ev });
    this.emit();
  }

  /** The second secret arrived on this page: my keys exist now, and my key is published. */
  setRoot(root) {
    if (!isHex64(root) || root === this.root) return;
    if (this.root) this.prevRoots = [this.root, ...this.prevRoots.filter((r) => r !== this.root)].filter((r) => r !== root).slice(0, 3);
    this.root = root;
    this.before = null;
    this.mine = null;
    this.myKid = null;
    this.opened.clear(); // what could not be opened without it is tried again
    this.announceSoon();
    this.emit();
  }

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
   * A person's hybrid public key: the one this device knows, else the relays are asked once (their network, the
   * directory, where they said they read), and again after a while for someone who had none.
   */
  async keyOf(pk) {
    if (pk === this.pk) return (await this.myKeys())?.publicKey || this.known(pk);
    const have = this.known(pk);
    if (have) return have;
    const asked = this.asked.get(pk);
    if (!asked || Date.now() - asked.at > ASK_AGAIN) this.asked.set(pk, { at: Date.now(), done: this.ask(pk).catch(() => {}) });
    await this.asked.get(pk).done;
    return this.known(pk);
  }

  async ask(pk) {
    const network = this.peers?.of?.(pk) || 'hub';
    const filter = [{ kinds: [KINDS.PQ_KEY], authors: [pk] }];
    const found = (events) => events.some((e) => keyFromEvent(e));
    const told = hintsAllowed(network) ? this.pool.guestUrls?.(this.peers?.relaysOf?.(pk, network) || [], 3) || [] : [];
    const directory = hintsAllowed(network) && this.pool.fetchAt ? directoryRelays() : [];
    const sources = [
      this.pool.fetch(filter, { network, ms: ASK_MS, until: found }),
      ...(directory.length ? [this.pool.fetchAt(directory, filter, { ms: ASK_MS })] : []),
      ...(told.length && this.pool.fetchAt ? [this.pool.fetchAt(told, filter, { ms: ASK_MS })] : []),
    ].map((asking) =>
      Promise.resolve(asking)
        .catch(() => [])
        .then(async (events) => {
          for (const ev of events) await Promise.resolve(this.db.put(ev, network)).catch(() => {});
          for (const ev of events) this.take(ev); // a store that hands nothing back (a test's) is no reason to miss it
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
    const done = store.get(this.doneKey, {}) || {};
    const event = buildKeyEvent(mine.publicKey, this.sk, this.published);
    for (const network of Object.keys(this.pool.networks || {})) {
      if (isSpaceNetwork(network)) continue; // people are reached on the hub's or the public network
      const urls = this.pool.urlsOf(network);
      if (!urls.length || !this.pool.onlineOf(network)) continue;
      const sig = `${mine.kid} ${urls.join(' ')}`;
      if (!force && done[network]?.sig === sig && Date.now() - (done[network].at || 0) < ANNOUNCE_EVERY) continue;
      const res = await this.pool.publish(event, { network });
      if (hintsAllowed(network)) this.pool.publishAt?.(directoryRelays(), event).catch(() => {});
      if (res.ok.length > 0) {
        done[network] = { sig, at: Date.now() };
        await Promise.resolve(this.db.put(event, network)).catch(() => {});
      }
    }
    store.set(this.doneKey, done);
  }

  /** A wrap of a rumor for `toPk`: in an envelope when their key is known or the relays have it. */
  async wrap(rumor, toPk, { expires = 0 } = {}) {
    let key = null;
    try {
      key = await this.keyOf(toPk);
    } catch {
      key = null;
    }
    return wrapRumor(rumor, this.sk, toPk, key, { expires });
  }

  /** What a wrap for me holds: { rumor, pq }. Throws `pq.needsSecret` for an envelope while this device has no second secret. */
  unwrap(ev) {
    let p = this.opened.get(ev.id);
    if (!p) {
      p = Promise.all([this.myKeys(), this.oldKeys()]).then(([keys, old]) => unwrapRumor(ev, this.sk, this.pk, keys, old));
      this.opened.set(ev.id, p);
      if (this.opened.size > OPENED_MAX) this.opened.delete(this.opened.keys().next().value);
      p.catch((err) => err?.code === 'pq.needsSecret' && this.opened.delete(ev.id)); // tried again when the secret is here
    }
    return p;
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    for (const fn of this.listeners) fn();
  }
}
