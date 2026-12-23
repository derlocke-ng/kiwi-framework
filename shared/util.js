// Small helpers shared by every app. No DOM access here, so the nostr core
// stays testable under node.

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function timeout(promise, ms, message = 'Timed out') {
  let t;
  return Promise.race([promise, new Promise((_, reject) => (t = setTimeout(() => reject(new Error(message)), ms)))]).finally(() => clearTimeout(t));
}

export function bytesToB64url(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlToBytes(str) {
  const b64 = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Random url-safe id; 8 bytes = 11 chars is plenty for item keys. */
export const randomId = (bytes = 8) => bytesToB64url(crypto.getRandomValues(new Uint8Array(bytes)));

const DEEP = 40; // how far lists and objects may be nested
const NOT_DATA = ['toString', 'valueOf', '__proto__']; // names that would make String(x) or Number(x) throw, or change what an object is

/**
 * JSON as data: what other people write is turned into text and numbers all over (`String(v.title || '')`), and an
 * object with a `toString` that is no function, or a list nested thousands deep, makes that throw. One such post kept
 * a notice board from loading for everyone (until 0.38.1). Those names are taken out here, and what is nested too
 * deep is null, so nothing in a value read this way can throw later. Changes and returns `value`.
 */
export function plainData(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= DEEP) return null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = plainData(value[i], depth + 1);
    return value;
  }
  for (const k of Object.keys(value)) {
    if (NOT_DATA.includes(k)) delete value[k];
    else value[k] = plainData(value[k], depth + 1);
  }
  return value;
}

/** What someone else wrote as JSON (see plainData). Throws when it is none. */
export const readJson = (text) => plainData(JSON.parse(text));

const AHEAD_MS = 10 * 60_000; // clocks differ

/** A time (ms) someone else wrote: a real one, no later than a few minutes from now; else 0. */
export function writtenAt(value) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 && ms <= Date.now() + AHEAD_MS ? ms : 0;
}

/** localStorage access that never throws (private mode, quota, disabled). */
export const store = {
  /**
   * @param {string} key
   * @param {any} [fallback]
   * @returns {any}
   */
  get(key, fallback = null) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  },
  remove(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
  },
};

/** An Error with a stable `code` the UI can translate (see i18n.tErr) and optional `params`. */
export const fail = (code, message, params) => Object.assign(new Error(message), { code, params });

/**
 * A part of a link or address decoded, or null when it is not valid percent-encoding. Links come from other people:
 * decodeURIComponent throws on a stray `%`, and until 0.34.3 one such link blanked an app until its address was edited.
 */
export function safeDecode(text) {
  try {
    return decodeURIComponent(String(text));
  } catch {
    return null;
  }
}

/**
 * Follow `storage` events (what another page of the site changed in localStorage), also across the back/forward
 * cache: a page the browser keeps there to show it again on "back" gets no events while it is put away, so
 * `onHide` notes what it needs as it goes and `onReturn` looks at what changed meanwhile when it is shown again.
 * The listener is off while the page is put away. Returns a function that stops all of it.
 * @param {(e: StorageEvent) => void} fn
 * @param {{ onHide?: () => void, onReturn?: () => void }} [options]
 */
export function watchStorage(fn, { onHide, onReturn } = {}) {
  if (typeof addEventListener !== 'function') return () => {};
  const hide = () => {
    removeEventListener('storage', fn);
    onHide?.();
  };
  /** @param {Event} e */
  const show = (e) => {
    addEventListener('storage', fn);
    if (/** @type {PageTransitionEvent} */ (e).persisted) onReturn?.();
  };
  addEventListener('storage', fn);
  addEventListener('pagehide', hide);
  addEventListener('pageshow', show);
  return () => {
    removeEventListener('storage', fn);
    removeEventListener('pagehide', hide);
    removeEventListener('pageshow', show);
  };
}

/** Half of a character that takes two places (an emoji cut in the middle, or sent that way): encodeURIComponent throws on it. */
const HALF = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
export const wellFormed = (text) => String(text ?? '').replace(HALF, '\ufffd');
/** The first `n` places of a text, never half a character at the end. */
export const clip = (text, n) => wellFormed(String(text ?? '').slice(0, n));
/** encodeURIComponent for text other people wrote: a link is never what a page goes down over. */
export const encodePart = (text) => encodeURIComponent(wellFormed(text));
