// Settings that follow an account to every device: one encrypted addressable
// event per namespace (kind 30791, d = 'suite' | 'loadout' | …) under the
// user's own key, cached in localStorage so screens draw before relays answer.
//
// The event holds the whole namespace, and the newest event wins, so a device
// must not write before it knows the newest one: it would put back what it
// had, with a newer date, over what another device changed meanwhile. A
// change is therefore applied here at once and kept as a patch (in
// localStorage too, so leaving the page loses nothing), and published only
// once the relays have answered (or after a few seconds without them), as the
// newest known event with the patch on top.
//
// Two forms (0.33). The first is sealed with a key derived from the nostr
// secret key, at d = <namespace>. The second is sealed with a key from the
// person's second secret (shared/account.js), at d = <namespace>/2: a nostr
// secret key can one day be computed from its public key, the second secret
// from nothing public. A device that holds the second secret reads and writes
// the second form; what it finds in the first it moves over, once the relays
// have answered, and leaves a tombstone { moved: 2 } there, which takes the old
// ciphertext off the relays and tells a device without the second secret that
// it needs it (`moved`). Such a device writes nothing until it has it; one
// whose second secret does not open the newest event (`locked`) neither: two
// devices each made a secret, and the account's is the one that counts. The
// device that gives its own up keeps it as a previous one, opens what it
// sealed with it and seals it again; what no device can open any more is
// written over from a device's own copy only when the person says so
// (reclaim). The
// second form has an address of its own because a device that cannot open the
// newest event of an address would write its stale copy back over it.

import { baseStore, whole } from './peers.js';
import { KINDS, dTag, isHex64, makeAddressable, seal, open, supersedes } from './events.js';
import { onRoot, previousRoots, selfKey, selfKey2 } from './account.js';
import { store } from './util.js';

const SYNC_WAIT = 4000; // ms a change waits for the relays' first answer before it is published regardless
const HEARD_ALL_WAIT = 15_000; // ms the other relays have before `heardAll` goes on without them
const HEARD_WAIT = 3000; // ms the other relays have to answer after the first, before the account counts as heard
const live = new Map(); // `${pk}:${d}` -> the instances started on this page (migrateStray leaves those to themselves)
const sameKey = (a, b) => Boolean(a && b) && a.length === b.length && a.every((x, i) => x === b[i]);

/** The hub's own network's view of a net (shared/relays.js, shared/sync.js, shared/store.js), or the net as given when it has no networks. */
const onHub = (net) => {
  const pool = whole(net.pool);
  const sync = whole(net.sync);
  const db = baseStore(net.db);
  if (typeof pool?.scope !== 'function' || typeof sync?.scope !== 'function' || typeof db?.scope !== 'function') return net;
  return { ...net, db: db.scope('hub'), pool: pool.scope('hub'), sync: sync.scope('hub') };
};

/** The second form's address for a namespace. */
export const secondForm = (d) => `${d}/2`;

const watchers = new Map(); // namespace -> the functions told when a version of it gives way to another

/**
 * For what must not be lost when a namespace's content is replaced (the vault's wrapped key, shared/vaultkeys.js):
 * `fn(settings, was, now)` is called for every instance of the namespace on this page, whoever started it (an app's
 * page, or the look at namespaces no page has open), when a version from a relay or the store takes the place of
 * what the instance held (`was`: before, which at a page's start is this device's copy from localStorage; `now`:
 * after), and when an older version arrives after a newer one (`was`: the older, `now`: what counts). Not for what
 * the instance writes itself. Returns a function that stops it.
 */
export function watchNamespace(d, fn) {
  if (!watchers.has(d)) watchers.set(d, new Set());
  watchers.get(d).add(fn);
  return () => watchers.get(d)?.delete(fn);
}

export class AccountSettings {
  /**
   * @param {{ sk: string, pk: string, root?: string | null }} identity  root: the second secret, when this device has it
   * @param {{ pool: import('./relays.js').RelayPool, db: import('./store.js').LocalStore, sync: import('./sync.js').Sync }} net
   * @param {string} d namespace, e.g. 'suite' or an app name (never ending in "/2")
   */
  constructor(identity, net, d) {
    this.sk = identity.sk;
    this.pk = identity.pk;
    this.key = selfKey(identity.sk); // the first form's
    this.key2 = isHex64(identity.root) ? selfKey2(identity.root) : null; // the second form's, with the second secret
    this.old2 = previousRoots(identity).map(selfKey2); // of second secrets this device held before: read, never written
    this.net = onHub(net); // a person's settings live on the hub's own network, whichever mount they are changed from
    this.d = d;
    this.d2 = secondForm(d);
    this.cacheKey = `wjs.settings.${d}.${this.pk.slice(0, 16)}`;
    this.patchKey = `${this.cacheKey}.patch`;
    this.formKey = `${this.cacheKey}.form`;
    this.base = store.get(this.cacheKey, {}) || {}; // what the newest event said, as far as this device knows
    this.patch = store.get(this.patchKey, {}) || {}; // changes made here that no event carries yet
    this.sending = null; // the part of them a flush has taken and not stored yet: kept in localStorage until it is
    this.flushing = Promise.resolve(); // flushes run one after another
    this.form = store.get(this.formKey, 1) === 2 ? 2 : 1; // the form `base` came from
    this.data = { ...this.base, ...this.patch };
    this.listeners = new Set();
    this.stopped = false;
    this.newest = { 1: null, 2: null }; // the newest event applied, per form: an older one arriving later is ignored
    this.first = null; // what the newest event in the first form says (a tombstone has `moved`)
    this.moved = false; // the first form is a tombstone, or a second form exists: this key's settings are under the second secret
    this.locked = false; // the newest event in the second form does not open with this device's second secret
    this.answered = false; // the relays have really answered (not only the wait run out)
    this.owes = false; // the first form's content is owed to the second form (see settle)
    this.synced = Promise.resolve(); // start() replaces it: the relays' first answer
    // The relays have really answered about this namespace, and what they sent is stored and applied: every relay this
    // device is connected to, or a few seconds after the first. No timeout from the start: a device that is offline has
    // not heard. Whatever acts by itself on what is in the settings (an old friend request read again, a key handed
    // out long ago) waits for this, so a device that just signed in does not act on lists it has not been given yet.
    this.heard = new Promise((resolve) => {
      this.sayHeard = resolve;
    });
    // The same, with more patience for the other relays (every one, or a quarter of a minute after the first): for
    // what cannot be taken back if a relay that was slow turns out to have held something (a vault set up for an
    // account that has one, shared/vaultkeys.js).
    this.heardAll = new Promise((resolve) => {
      this.sayHeardAll = resolve;
    });
    this.applying = Promise.resolve(); // events are applied one after another (receive), so "all applied" can be awaited
    this.settling = Promise.resolve(); // the move to the second form, when one is under way
  }

  get filter() {
    return { kinds: [KINDS.SETTINGS], authors: [this.pk], '#d': [this.d, this.d2] };
  }

  /** Nothing is written while this is true: the settings are under a second secret this device does not have. */
  get blocked() {
    return this.locked || (this.moved && !this.key2);
  }

  async start() {
    const { db, pool } = this.net;
    const name = `${this.pk}:${this.d}`;
    if (!live.has(name)) live.set(name, new Set());
    live.get(name).add(this);
    // listen first, then read: an event stored between the two would be lost to this page otherwise
    this.offStore = db.subscribe((ev) => {
      if (ev.kind === KINDS.SETTINGS && ev.pubkey === this.pk) this.receive(ev);
    });
    for (const ev of (await db.query([this.filter])).reverse()) await this.receive(ev);
    // the second secret arriving while this page is open (an account's password entered, a device key's first sync)
    this.offRoot = onRoot((pk, root, previous = []) => {
      if (pk === this.pk) this.adoptRoot(root, previous);
    });
    // The relays' first answer (or a few seconds without one): from then on a change is written over the newest event.
    // Not before every event they sent has been stored and applied: a change written on top of a base that does not
    // have them yet would go out as the newest version and lose them (a device signing in once wrote its device
    // entry over the account's name this way, when the store was slow to take the account's settings).
    this.synced = new Promise((resolve) => {
      const t = setTimeout(resolve, SYNC_WAIT);
      const arriving = [];
      const from = new Set(); // the relays that have answered
      let first = false;
      let waiting = null;
      let waitingAll = null;
      const applied = () => Promise.all(arriving).then(() => this.applying); // the store handed them to receive() as it took them
      const heard = () => {
        if (waiting) clearTimeout(waiting);
        waiting = null;
        applied().then(() => this.sayHeard());
      };
      const heardAll = () => {
        if (waitingAll) clearTimeout(waitingAll);
        waitingAll = null;
        applied().then(() => this.sayHeardAll());
      };
      // A relay has answered: itself, not a wait that ran out. A pool that tells the two apart says so (`answers`,
      // shared/relays.js); until 0.34.2 the library's own wait of 4.4 s counted as an answer, and a relay slower than
      // that left a device acting on settings it had not been given.
      const answered = (url) => {
        from.add(url);
        // every relay this device is connected to has answered: the account is heard; else a little while for the rest
        const open = [...(pool.relays?.entries?.() || [])].filter(([, e]) => e.open).map(([u]) => u);
        if (!open.length || open.every((u) => from.has(u))) {
          heard();
          heardAll();
          return;
        }
        if (!waiting) {
          waiting = setTimeout(heard, HEARD_WAIT);
          waiting.unref?.(); // in node (the tests), it does not keep the process alive
        }
        if (!waitingAll) {
          waitingAll = setTimeout(heardAll, HEARD_ALL_WAIT);
          waitingAll.unref?.();
        }
      };
      this.sub = pool.subscribe([this.filter], {
        onevent: (ev) => {
          arriving.push(Promise.resolve(db.put(ev)).catch(() => {}));
        },
        onanswer: answered,
        oneose: (url) => {
          if (!pool.answers) answered(url); // a pool that only has the one word for both (a test's)
          if (first) return;
          first = true;
          clearTimeout(t);
          applied().then(() => {
            this.answered = true;
            resolve();
            this.settle();
          });
        },
      });
    });
    // a change made on a page that went away before it was published: published now
    if (Object.keys(this.patch).length) this.flush().catch(() => {});
    return this;
  }

  stop() {
    this.stopped = true;
    this.sub?.close();
    this.offStore?.();
    this.offRoot?.();
    if (this.offStore) {
      const name = `${this.pk}:${this.d}`;
      live.get(name)?.delete(this);
      if (!live.get(name)?.size) live.delete(name);
      this.offStore = null;
    }
  }

  /** An event of the namespace, applied after the ones before it. */
  receive(ev) {
    this.applying = this.applying.then(() => this.apply(ev)).catch(() => {});
    return this.applying;
  }

  /** The newest event wins, not the last call: a read of the store can hand over an older version after a newer one came in live. */
  async apply(ev) {
    const d = dTag(ev);
    const form = d === this.d ? 1 : d === this.d2 ? 2 : 0;
    if (!form) return;
    if (this.newest[form] && !supersedes(ev, this.newest[form])) return;
    this.newest[form] = ev;
    if (form === 2 && !this.key2) return this.flag('moved', true); // under a second secret this device does not have
    let data;
    let stale = false; // sealed with a second secret this device held before
    try {
      data = await open(form === 2 ? this.key2 : this.key, ev.content);
    } catch {
      if (form !== 2) return;
      for (const key of this.old2) {
        try {
          data = await open(key, ev.content);
          stale = true;
          break;
        } catch {
          /* not that one */
        }
      }
      if (!stale) {
        if (this.newest[2]?.id === ev.id) this.flag('locked', true); // another second secret sealed it
        return;
      }
    }
    if (this.newest[form]?.id !== ev.id || !data || typeof data !== 'object') return;
    if (form === 1) {
      this.first = data;
      if (data.moved) return this.flag('moved', true); // a tombstone: the settings are in the second form
      if (this.form === 2 || this.newest[2]) {
        // read from the second form from now on; a device that had not seen the tombstone wrote here: it is put back
        if (this.key2 && this.answered) this.settle();
        return;
      }
      if ((data.u || 0) < (this.base.u || 0)) return this.stale(data);
    } else {
      this.flag('locked', false);
      this.flag('moved', true);
      if (stale) {
        // it is sealed again with the secret that counts, so the person's other devices read it too
        this.owes = true;
        if (this.answered) this.settle();
      }
      // the second form takes over from the first whatever their dates; within it the newer content wins
      if (this.form === 2 && (data.u || 0) < (this.base.u || 0)) return this.stale(data);
    }
    const was = this.base;
    this.base = data;
    this.form = form;
    this.data = { ...this.base, ...(this.sending || {}), ...this.patch };
    this.persist();
    this.replaced(was, data);
  }

  /**
   * An older version of the namespace arrived after a newer one (a relay this device had not heard from when the
   * newer was written): nothing of it counts, and whoever must not lose what it says is told.
   */
  stale(data) {
    this.replaced(data, this.base);
  }

  /** A version of the namespace gave way to another, here: the namespace's watchers are told (watchNamespace). */
  replaced(was, now) {
    for (const fn of watchers.get(this.d) || []) {
      try {
        fn(this, was || {}, now || {});
      } catch {
        /* a watcher's trouble is its own */
      }
    }
  }

  /** `moved` or `locked` changed: the runtime looks at them (ui/kiwi.ts), so the listeners are told. */
  flag(name, value) {
    if (this[name] === value) return;
    this[name] = value;
    for (const fn of this.listeners) fn(this.data);
  }

  /**
   * The second secret arrived on this page: the second form is read with it (an event seen before, unreadable
   * then, is applied now), what the first form holds moves over, and a change that waited is published.
   */
  adoptRoot(root, previous = []) {
    if (!isHex64(root)) return;
    const key2 = selfKey2(root);
    if (sameKey(this.key2, key2)) return;
    // the secret it takes the place of, and any before that: what this device sealed with them is still read
    const old = [...(this.key2 ? [this.key2] : []), ...previous.filter(isHex64).map(selfKey2), ...this.old2];
    this.old2 = old.filter((k, i) => !sameKey(k, key2) && old.findIndex((x) => sameKey(x, k)) === i);
    this.key2 = key2;
    this.locked = false;
    const seen = this.newest[2];
    this.newest[2] = null;
    if (seen) this.receive(seen);
    this.applying
      .then(() => {
        for (const fn of this.listeners) fn(this.data);
        if (this.answered) this.settle();
        if (Object.keys(this.patch).length) return this.flush();
      })
      .catch(() => {});
  }

  /**
   * With the second secret, once the relays have answered: what the first form holds and the second does not have
   * yet is published in the second form; then the first form gets its tombstone. Resolves when both are done.
   */
  settle() {
    this.settling = this.settling
      .then(async () => {
        if (!this.key2 || this.locked || !this.answered) return;
        if (this.form !== 2 && !this.newest[2]) {
          // nothing in the second form yet: the first form's content goes there (a tombstone without a second form
          // here means it is on its way; a change made meanwhile is written over what this device has)
          if (!this.newest[1] || !this.first || this.first.moved) return;
          this.owes = true;
          await this.flush();
        } else {
          if (this.owes) await this.flush(); // read with a previous second secret: sealed again with this one
          await this.bury();
        }
      })
      .catch(() => {});
    return this.settling;
  }

  /** The first form's tombstone, when it still holds content and the second form is there. */
  async bury() {
    if (!this.key2 || !this.answered || this.burying) return;
    if (!this.newest[1] || !this.first || this.first.moved) return;
    this.burying = true;
    try {
      const event = makeAddressable(KINDS.SETTINGS, this.d, await seal(this.key, { moved: 2, u: Date.now() }), this.sk);
      await this.net.sync.publish(event);
    } finally {
      this.burying = false;
    }
  }

  /**
   * The newest event is sealed with a second secret no device of the person holds any more: this device's own copy
   * is published over it. Only on the person's word (the page asks), since a device that still has that secret
   * would seal it again by itself.
   */
  async reclaim() {
    if (!this.locked || !this.key2) return;
    this.locked = false;
    this.owes = true;
    for (const fn of this.listeners) fn(this.data);
    await this.flush();
  }

  get(key, fallback) {
    return this.data[key] === undefined ? fallback : this.data[key];
  }

  /** A change: shown here at once, published over the newest event once the relays have answered. */
  async set(patch) {
    this.patch = { ...this.patch, ...patch };
    this.keepPatch();
    this.data = { ...this.base, ...(this.sending || {}), ...this.patch };
    this.persist();
    await this.flush();
  }

  /**
   * A value written only where there is none (a vault's wrapped key): once the relays have really answered about this
   * namespace (`heard`, so never from a device that has not been given the account's settings yet, and never
   * offline), and only if nothing is under `key` at the moment it is written (`taken` says what counts as something).
   * It is never kept in localStorage for a later page to publish: either it is stored now, on top of the account's
   * newest version, or not at all. A plain set() would publish over whatever arrives while its caller was busy (a
   * key derivation takes seconds), and after four seconds without an answer over what has not arrived at all.
   * @param {string} key
   * @param {any} value
   * @param {(v: any) => boolean} [taken]
   * @returns {Promise<boolean>} true: stored; false: something was there, and nothing was written
   */
  async setNew(key, value, taken = (v) => v !== undefined && v !== null) {
    await this.heard;
    const run = this.flushing.then(() => this.flushNow({ key, value, taken }));
    this.flushing = run.catch(() => {});
    return run;
  }

  /**
   * What no stored event carries yet, in localStorage: the changes that wait and those a flush has taken and not
   * stored. A page that goes away finds them on its next start and publishes them (start).
   */
  keepPatch() {
    const waiting = { ...(this.sending || {}), ...this.patch };
    if (Object.keys(waiting).length) store.set(this.patchKey, waiting);
    else store.remove(this.patchKey);
  }

  /**
   * Publish what is changed here, on top of the newest event known; in the second form when this device has the
   * second secret. One flush at a time: until 0.34 two could be under way at once (a device's entry in the list of
   * devices, then the account's name a moment later), the first one's end took the second one's change out of
   * localStorage before it was stored, and a page that went away right then had lost it.
   */
  flush() {
    const run = this.flushing.then(() => this.flushNow());
    this.flushing = run.catch(() => {});
    return run;
  }

  /** `only`: a value for setNew(), written with this flush or not at all. */
  async flushNow(only = null) {
    await this.synced;
    if (only) {
      // what the relays sent has been applied; from the look below to the payload nothing else runs
      await this.applying;
      if (this.stopped) throw new Error('These settings are no longer in use.');
      if (this.blocked) throw new Error('The settings wait for the second secret.');
      if (only.taken(this.data[only.key])) return false;
    }
    if (this.blocked) return; // it waits for the second secret (adoptRoot publishes it)
    if (!only && !Object.keys(this.patch).length && !this.owes) return; // a change made meanwhile went out with an earlier call
    const form = this.key2 ? 2 : 1;
    const key = form === 2 ? this.key2 : this.key;
    const d = form === 2 ? this.d2 : this.d;
    const before = only ? { base: this.base, form: this.form } : null;
    const payload = { ...this.base, ...this.patch, ...(only ? { [only.key]: only.value } : {}), u: Math.max(Date.now(), (this.base.u || 0) + 1) };
    this.sending = this.patch;
    this.patch = {};
    this.owes = false;
    this.base = payload;
    this.form = form;
    this.data = { ...this.base };
    this.persist();
    try {
      const event = makeAddressable(KINDS.SETTINGS, d, await seal(key, payload), this.sk);
      await this.net.sync.publish(event); // stored and owed to the relays in one step: from here on nothing is lost
    } catch (err) {
      // not stored: the change waits again (one made meanwhile to the same key counts over it)
      this.patch = { ...this.sending, ...this.patch };
      this.sending = null;
      this.keepPatch();
      if (before && this.base === payload) {
        // the value that was to be written with this flush or not at all: taken back, it is nowhere
        this.base = before.base;
        this.form = before.form;
        this.data = { ...this.base, ...this.patch };
        this.persist();
      }
      throw err;
    }
    this.sending = null;
    this.keepPatch();
    if (form === 2) await this.bury();
    return true;
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  persist() {
    store.set(this.cacheKey, this.base);
    if (this.form === 2) store.set(this.formKey, 2);
    for (const fn of this.listeners) fn(this.data);
  }

  forgetLocal() {
    store.remove(this.cacheKey);
    store.remove(this.patchKey);
    store.remove(this.formKey);
  }
}

/**
 * With the second secret: every namespace of this key that is still in the first form moves to the second, also
 * those no page has open (an app not visited since). Namespaces with an instance on this page move themselves.
 * @returns {Promise<string[]>} the namespaces looked after here
 */
export async function migrateStray(identity, net) {
  if (!isHex64(identity?.root)) return [];
  const { db, pool } = onHub(net);
  const filter = [{ kinds: [KINDS.SETTINGS], authors: [identity.pk] }];
  const fetched = typeof pool.fetch === 'function' ? await pool.fetch(filter, { ms: 5000 }).catch(() => []) : [];
  for (const ev of fetched) await Promise.resolve(db.put(ev)).catch(() => {});
  const names = new Set((await db.query(filter)).map(dTag).filter((d) => d && !d.endsWith('/2')));
  const done = [];
  for (const d of names) {
    if (live.get(`${identity.pk}:${d}`)?.size) continue;
    const s = new AccountSettings(identity, net, d);
    try {
      await s.start();
      await s.synced;
      await s.applying;
      await s.settling;
      done.push(d);
    } finally {
      s.stop();
    }
  }
  return done;
}

/** Every namespace this page has open whose newest event no second secret here opens: this device's copy goes over it (AccountSettings.reclaim). */
export async function reclaimLocked(pk) {
  for (const [name, instances] of live) {
    if (!name.startsWith(`${pk}:`)) continue;
    for (const s of instances) await s.reclaim().catch(() => {});
  }
}
