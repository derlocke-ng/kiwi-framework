// Nostr events as the apps use them: our kind numbers, addressable-event
// rules, signing with monotonic timestamps, and symmetric encryption of
// event content.

import { finalizeEvent, hexToBytes, bytesToHex, sha256, hkdf, isAddressableKind, isReplaceableKind, isEphemeralKind } from './nostr.mjs';
import { bytesToB64url, b64urlToBytes, readJson } from './util.js';

export const KINDS = {
  // Addressable (30000–39999): relays keep the newest event per author and d tag.
  LOADOUT_WALLET: 30700, // one per board you keep, encrypted to yourself
  LOADOUT_INFO: 30701, // signed by the board key: title, type, mode
  LOADOUT_ITEM: 30702, // signed by the board key: one list item
  LOADOUT_DOC: 30703, // signed by the board key: the note body
  DELETE: 5, // NIP-09: a retired account entry is asked to be deleted too
  ACCOUNT: 30790, // username + password login: the user's key, sealed under a password, at an address only the password finds
  SETTINGS: 30791, // per-account settings, encrypted to yourself
  VAULT_ITEM: 30792, // the vault: one entry (a login, a note, a card, a 2FA secret), sealed with the vault's key (shared/vault.js)
  GROUP_INFO: 30720, // chat group: name, host, closed; signed by the group's key, sealed, host-signed inside
  SPACE: 34550, // NIP-72 community definition: a space (shared/spaces.js); posts in it carry ["a", <its address>]
  FEED_ENTRY: 30820, // the feed: an entry, sealed to an audience or the space (`key` tag: the key's id)
  FEED_DIARY: 30821, // the feed: a diary, a series of entries (each names it inside its seal), sealed like an entry
  FEED_COMMENT: 30822, // the feed: a comment on an entry (["a", <entry address>]), sealed with the entry's key
  MARKET_LISTING: 30830, // the market: a listing, sealed like an entry, NIP-40 expiry, keyed-hash search labels (`l`)
  // Ephemeral (20000–29999): relays pass them on and forget them.
  P2P_PRESENCE: 21700,
  P2P_SIGNAL: 21701,
  P2P_DATA: 21702,
  ROOM_MESSAGE: 21710, // chat: a message in a live room, sealed to the room's key; gone when nobody is there
  MUTE_LIST: 10000, // NIP-51: who we block (private entries)
  RELAY_LIST: 10002, // NIP-65: the relays a person writes to and reads from, per network (shared/relaylists.js)
  INBOX_RELAYS: 10050, // NIP-17: the relays a person reads sealed notes on
  PQ_KEY: 10790, // a person's post-quantum key (X25519 with ML-KEM-768), for what is sealed to them (shared/pq.js)
  REPORT: 1984, // NIP-56
  LABEL: 1985, // NIP-32: a space moderator marks a post 18+, an ad, or fine as it is (namespace wjs/mark, shared/social.js)
  REACTION: 7, // NIP-25: votes on DevBoard posts
  DELETION: 5, // NIP-09
  DEVBOARD_POST: 30810, // public noticeboard post, proof of work required
  GROUP_MESSAGE: 7820, // chat group: a message; signed by the group's key, sealed, member-signed inside
  GROUP_JOIN: 7821, // chat group: a member announcing themselves (with their name)
  GROUP_LEAVE: 7822, // chat group: a member leaving
  GROUP_KICK: 7823, // chat group: the host puts a member out (host-signed inside)
  GROUP_MOVE: 7827, // chat group: at its new address, the host's word on the old one: who is in, which of its events are real (host-signed inside)
  GIFT_WRAP: 1059, // NIP-59: a sealed rumor for one recipient (friend requests, shares)
  SEAL: 13,
  // Rumor kinds inside a gift wrap; relays never see them as such.
  CHAT_MESSAGE: 14, // NIP-17: a private message, wrapped once for each reader and once for the writer's other devices
  CHAT_FILE: 15, // NIP-17: a file message, the file encrypted on a media server, its key in the rumor (shared/files.js)
  GROUP_PAST: 7828, // chat group: what was said at an address it has left and the relays no longer have, once more (host-signed inside, each message signed by its writer)
  GROUP_KNOCK: 7824, // to a group's host: someone with the invite link asks in ({ pub, invite, name })
  GROUP_KEYS: 7825, // to one person: a group's keys ({ pub, at?, w, k, host, name }), from the host or a member who invited them
  ROOM_INVITE: 7826, // to one person: come to a live room ({ secret, name }); accepted in the chat, never a link
  CHAT_EDIT: 7830, // in a conversation or a group: the writer's new text for a message (["e", <message>]), shared/chatlog.js
  CHAT_PIN: 7831, // in a conversation or a group: a message pinned or unpinned (["e", <message>], "pin" | "unpin")
  CHAT_TIMER: 7832, // in a conversation: messages from now on disappear after { seconds } (0: they stay)
  CHAT_CALL: 7833, // in a conversation or a group: a call rung, answered, declined, called off or ended (shared/calls.js)
  FRIEND_REQUEST: 7801,
  FRIEND_ACCEPT: 7802,
  FRIEND_REMOVE: 7803,
  SHARE: 7804,
  AUDIENCE_KEY: 7805, // to one person: the key of an audience of the writer's ({ kid, k }), shared/audiences.js
  PQ_ENVELOPE: 7840, // in a gift wrap, in the rumor's place: the rumor sealed under a key from the reader's post-quantum key (shared/pq.js)
};

export const now = () => Math.floor(Date.now() / 1000);
export const hex = bytesToHex;
export const bytes = hexToBytes;
export const isHex64 = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
/** When an event goes (NIP-40 `expiration`, in seconds), or 0 when it stays. */
export const expiryOf = (event) => {
  const v = Number(event?.tags?.find((t) => t[0] === 'expiration')?.[1]);
  return Number.isSafeInteger(v) && v > 0 ? v : 0;
};
export const dTag = (event) => event.tags.find((t) => t[0] === 'd')?.[1] ?? '';

/** `kind:pubkey:d` for replaceable and addressable events, null for the rest. */
export function addressOf(event) {
  if (isReplaceableKind(event.kind)) return `${event.kind}:${event.pubkey}:`;
  if (isAddressableKind(event.kind)) return `${event.kind}:${event.pubkey}:${dTag(event)}`;
  return null;
}

/** NIP-01 ordering for replaceable events: newest wins, lowest id breaks ties. */
export const supersedes = (a, b) => a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id);

export { isEphemeralKind };

// created_at has one-second resolution. Two edits of the same item within a
// second would otherwise tie, and the tie-break by id could pick the older
// one, so each address gets a strictly increasing timestamp on this device.
// And a new version must be newer than every version this device has seen:
// another device's clock may run ahead of ours (or ours did, before a
// reload, after quick edits), and relays and stores keep only the newest
// version, so an edit stamped by our clock alone would be dropped everywhere
// while the screen still showed it. The store reports every version it reads
// or receives (observe), and stamp() starts after the newest of them.
const lastStamp = new Map();
export function stamp(address) {
  const t = Math.max(now(), (lastStamp.get(address) ?? 0) + 1);
  lastStamp.set(address, t);
  return t;
}

/** A version of a replaceable or addressable event this device has seen: its next write there must be newer. */
export function observe(event) {
  const address = event && addressOf(event);
  if (address && event.created_at > (lastStamp.get(address) ?? 0)) lastStamp.set(address, event.created_at);
}

/** Sign an addressable event with a secret key (hex). */
export function makeAddressable(kind, d, content, skHex, extraTags = []) {
  const pubkey = getPubkeyCached(skHex);
  const created_at = stamp(`${kind}:${pubkey}:${d}`);
  return finalizeEvent({ kind, created_at, tags: [['d', d], ...extraTags], content }, hexToBytes(skHex));
}

/** Sign any event template; created_at defaults to now. */
export function sign(template, skHex) {
  return finalizeEvent({ created_at: now(), tags: [], ...template }, hexToBytes(skHex));
}

import { getPublicKey } from './nostr.mjs';
const pubkeys = new Map();
export function getPubkeyCached(skHex) {
  let pk = pubkeys.get(skHex);
  if (!pk) {
    pk = getPublicKey(hexToBytes(skHex));
    pubkeys.set(skHex, pk);
  }
  return pk;
}

// ---- symmetric content encryption ----
// AES-256-GCM (WebCrypto) with a random IV; large values are gzipped first so
// long notes stay well under relay message limits. Format, base64url:
//   version(1) || iv(12) || ciphertext   version 1 = JSON, 2 = gzip(JSON)

const te = new TextEncoder();
const td = new TextDecoder();
const cryptoKeys = new Map();

async function aesKey(keyBytes, usage) {
  const id = `${bytesToHex(keyBytes)}|${usage}`;
  let k = cryptoKeys.get(id);
  if (!k) {
    k = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, [usage]);
    cryptoKeys.set(id, k);
  }
  return k;
}

async function pipe(bytesIn, stream) {
  const writer = stream.writable.getWriter();
  writer.write(bytesIn);
  writer.close();
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}

/** Encrypt any JSON value with a 32-byte key. */
export async function seal(keyBytes, value) {
  let plain = te.encode(JSON.stringify(value));
  let version = 1;
  if (plain.length > 1024 && typeof CompressionStream !== 'undefined') {
    const zipped = await pipe(plain, new CompressionStream('gzip'));
    if (zipped.length < plain.length) {
      plain = zipped;
      version = 2;
    }
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new Uint8Array([version]) }, await aesKey(keyBytes, 'encrypt'), plain));
  const out = new Uint8Array(13 + ct.length);
  out[0] = version;
  out.set(iv, 1);
  out.set(ct, 13);
  return bytesToB64url(out);
}

/**
 * The most a sealed payload may unzip to (bytes). A payload is zipped by whoever sealed it, and anyone who holds the
 * key can seal: a space's key is computed from public ids, so anyone on a relay could post 100 KB that unzips to
 * 100 MB in every reader's tab (until 0.34.3). What people write is far smaller: a reader of posts, envelopes and
 * groups passes 1 MB (OPEN_SMALL); settings and boards keep the default.
 */
export const OPEN_MAX = 8 * 1024 * 1024;
export const OPEN_SMALL = 1024 * 1024;

const tooLarge = () => Object.assign(new Error('Sealed payload too large'), { code: 'seal.tooLarge' });

/** Unzip with a ceiling: read piece by piece and stop past `max` bytes, before the whole is ever held. */
async function inflate(bytesIn, max) {
  const stream = new DecompressionStream('gzip');
  const writer = stream.writable.getWriter();
  writer.write(bytesIn).catch(() => {}); // settles when the reader below takes it, or fails when the reader gives up
  writer.close().catch(() => {});
  const reader = stream.readable.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * Decrypt a sealed payload. Throws on a wrong key, damaged data, or a payload that unzips past `max` bytes
 * (`seal.tooLarge`).
 * @param {Uint8Array} keyBytes
 * @param {string} payload
 * @param {{ max?: number }} [options]
 */
export async function open(keyBytes, payload, { max = OPEN_MAX } = {}) {
  const u8 = b64urlToBytes(payload);
  const version = u8[0];
  if (version !== 1 && version !== 2) throw new Error('Unknown payload version');
  let plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u8.subarray(1, 13), additionalData: new Uint8Array([version]) }, await aesKey(keyBytes, 'decrypt'), u8.subarray(13)));
  if (version === 2) plain = await inflate(plain, max);
  else if (plain.length > max) throw tooLarge();
  return readJson(td.decode(plain)); // sealed by whoever holds the key: read as data (shared/util.js)
}

/** A 32-byte key derived from a secret (hex) for one purpose. */
export const deriveKey = (secretHex, label) => hkdf(sha256, hexToBytes(secretHex), undefined, te.encode(label), 32);

/** Short, human-comparable fingerprint of a public key. */
/** A key's id: the first 16 hex characters of its SHA-256. What an event sealed with it names in its `key` tag. */
export const keyId = (k) => bytesToHex(sha256(k)).slice(0, 16);

export const fingerprint = (pk) => String(pk || '').slice(0, 12).replace(/(.{4})(?=.)/g, '$1-');
