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
