// Who can read what someone posts: an audience. A person's audiences are
// 'me' (only their own devices), 'friends', and each of their circles
// ('c:<circle id>'). A post for an audience is sealed with that audience's key
// in its current epoch, and the event names the key by its id (`key` tag), so
// a reader knows which of the keys they hold opens it.
//
// The keys are derived, never stored, so every device of the person has every
// key they ever used, and two devices that start a new epoch at the same moment
// start the same one. Until 0.34 from the nostr secret key,
// k = HKDF(sk, "wjs/audience/v1/<audience>/<epoch>"): whoever can one day
// compute that key from the public one would have every audience key with it.
// Since 0.34 from the second secret (shared/account.js),
// k = HKDF(root, "wjs/root/audience/v2/<audience>/<epoch>"): each audience gets
// one new epoch, the first of the new kind, and the settings say which it is
// (`r:<audience>`), so earlier epochs are still derived the old way and what
// was posted under them stays readable.
//
// The epoch of each audience and whom its key went to are in the person's
// account settings (kind 30791, d = 'audiences'). The key of the current epoch
// goes to each member once, as a gift-wrapped rumor (kind 7805, { kid, k }), in
// a post-quantum envelope to members who have a key for one (shared/pq.js);
// someone added later gets it then, and reads what was posted under it before.
// Someone who leaves (unfriended, blocked, taken out of the circle) starts a
// new epoch: its key goes to those still in, so they read what comes next and
// the one who left does not. So does the day the last member who got the key
// in a plain wrap (`plain`) has a post-quantum key: a key that went out in a
// plain wrap is as exposed as that wrap. Nothing is re-encrypted: what someone
// could read stays readable to them. An epoch that begins for another reason
// than someone leaving does not shut out who comes later: the settings keep
// the first epoch of the present membership (`m:<audience>`, set anew when
// someone leaves), and a member is given every key from there on.
//
// A second secret that gave way to the account's (two devices each made one)
// derived other keys: the device that held it keeps those in the settings
// (`kept`), so every device of the person opens what was posted under them.
//
// A reader keeps the keys they were given, per author (the last few), in their
// own account settings under `got:<author>`, so every device of theirs reads
// what one of them was given.
//
// The space key is not anyone's: shared/spaces.js derives it from the space's
// address, so everyone using a hub that serves the space reads what is posted
// to "the space", and relays and crawlers see ciphertext.
//
//   const audiences = await new Audiences(identity, hubNet, { inbox, people, isBlocked }).start();
//   const { k, kid } = await audiences.current('friends');   // seal(k, …), tag ['key', kid]
//   audiences.key(author, kid)                                // the key to open it with, or null
import { onRoot, previousRoots, rootKey } from './account.js';
import { deriveKey, isHex64, KINDS, keyId } from './events.js';
import { bytesToHex, hexToBytes } from './nostr.mjs';
import { AccountSettings } from './settings.js';
import { readJson } from './util.js';

export const AUDIENCE = /^(me|friends|c:[A-Za-z0-9_-]{1,32})$/;
const LABEL = 'wjs/audience/v1';
const KEEP = 12; // keys kept per author: enough for a long time of rotations
const AUTHORS = 300; // authors whose keys are kept; strangers go first when there are more
const SEND_AT_ONCE = 8;
const KEPT = 60; // keys of a second secret that gave way: a handful in practice

/** The key of one of my audiences in one epoch, as it was derived until 0.34: from the nostr secret key. */
export const audienceKey = (skHex, audience, epoch) => deriveKey(skHex, `${LABEL}/${audience}/${epoch}`);

/** The key of one of my audiences in one epoch, from the second secret: every epoch from the one the settings mark. */
export const audienceKey2 = (rootHex, audience, epoch) => rootKey(rootHex, `audience/v2/${audience}/${epoch}`);

/** This device cannot derive an audience's key: the audience has moved to the second secret, which this device lacks. */
const needsSecret = () => Object.assign(new Error('This audience’s keys come from the second secret, which this device does not have.'), { code: 'audience.needsSecret' });

export class Audiences {
  /**
   * @param {{ sk: string, pk: string, root?: string | null, prevRoots?: string[] }} identity  root: the second secret, when this device has it
   * @param {{ db: any, pool: any, sync: any }} net  the hub's own network (where the account's settings live)
   * @param {{ inbox?: any, people?: any, isBlocked?: (pk: string) => boolean }} [options]
   *   inbox: the DirectMessages that unwraps gift wraps (keys arrive through it, and go out through it);
   *   people: friends and circles, the members of the audiences
   */
  constructor(identity, net, { inbox = null, people = null, isBlocked = () => false } = {}) {
    this.sk = identity.sk;
    this.pk = identity.pk;
    this.root = isHex64(identity.root) ? identity.root : null;
    this.prevRoots = previousRoots(identity); // second secrets this device held before: the keys they gave are kept
    this.net = net;
    this.inbox = inbox;
    this.people = people;
    this.isBlocked = isBlocked;
    this.settings = new AccountSettings(identity, net, 'audiences');
    this.listeners = new Set();
    this.mine = new Map(); // kid -> { k, audience, epoch }: my own keys, derived on demand
    this.pending = [];
    this.ready = false;
    this.queue = Promise.resolve();
    this.timer = null;
    // keys come as rumors through the inbox; it replays what the device holds when it starts, which may be before we do
    this.offRumor = inbox?.onRumor(KINDS.AUDIENCE_KEY, (rumor) => (this.ready ? this.receive(rumor) : new Promise((done) => this.pending.push([rumor, done]))));
  }

  async start() {
    await this.settings.start();
    this.offSettings = this.settings.onChange(() => {
      this.mine.clear();
      this.emit();
    });
    this.ready = true;
    // the second secret arriving while this page is open: the audiences move to it (align), and the keys of one
    // that gave way are kept
    this.offRoot = onRoot((pk, root, previous = []) => {
      if (pk !== this.pk || !isHex64(root) || root === this.root) return;
      this.root = root;
      this.prevRoots = previous.filter(isHex64);
      this.mine.clear();
      this.emit();
      this.soon();
    });
    for (const [r, done] of this.pending.splice(0)) done(this.receive(r));
    // friends and circles change on any page: the audiences follow (after the people settings have synced)
    this.offPeople = this.people?.onChange(() => this.soon());
    this.soon(4000);
    return this;
  }

  stop() {
    this.offRumor?.();
    this.offRoot?.();
    this.offPeople?.();
    this.offSettings?.();
    clearTimeout(this.timer);
    this.settings.stop();
    this.listeners.clear();
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    for (const fn of this.listeners) fn();
  }

  // ---- my audiences ----

  /** The audiences I have posted to (each has an epoch). */
  used() {
    return Object.keys(this.settings.data || {})
      .filter((k) => k.startsWith('ep:') && this.settings.get(k))
      .map((k) => k.slice(3));
  }

  epoch(audience) {
    return Number(this.settings.get(`ep:${audience}`)) || 0;
  }

  /** The first epoch of an audience whose key comes from the second secret (0: it has not moved yet). */
  rootFrom(audience) {
    return Number(this.settings.get(`r:${audience}`)) || 0;
  }

  /** The key of one of my audiences in one epoch, or null when it comes from a second secret this device lacks. */
  keyFor(audience, epoch, root = this.root) {
    const from = this.rootFrom(audience);
    if (!from || epoch < from) return audienceKey(this.sk, audience, epoch);
    return root ? audienceKey2(root, audience, epoch) : null;
  }

  /**
   * How an audience stands, for a page to say: { moved, readers, plain }. moved: its key comes from the second
   * secret; readers: how many people are in it; plain: how many of them have no post-quantum key, so the key
   * goes to them the old way.
   */
  sealing(audience) {
    const members = this.members(audience);
    const has = (pk) => Boolean(this.inbox?.pq?.known?.(pk));
    return { moved: this.rootFrom(audience) > 0, readers: members.length, plain: this.inbox?.pq ? members.filter((pk) => !has(pk)).length : 0 };
  }

  /** Who is in one of my audiences now: friends, a circle's members, nobody for 'me'; never someone blocked. */
  members(audience) {
    if (audience === 'me' || !this.people) return [];
    const list = audience === 'friends' ? this.people.friends().map((f) => f.pk) : this.people.membersOf(audience.slice(2));
    return [...new Set(list)].filter((pk) => isHex64(pk) && pk !== this.pk && !this.isBlocked(pk));
  }

  /**
   * The key my posts to `audience` are sealed with now. On first use the audience starts at epoch 1; when
   * someone left since its key went out, a new epoch starts; the key goes to members who lack it.
   * @returns {Promise<{ audience: string, epoch: number, k: Uint8Array, kid: string }>}
   */
  async current(audience) {
    if (!AUDIENCE.test(audience)) throw new Error(`no such audience: ${audience}`);
    await this.settings.synced; // the newest epoch and list of whom it went to, not this device's old copy
    await this.reconcile(audience, { create: true });
    const epoch = this.epoch(audience);
    // no epoch: the settings are under a second secret this device lacks, and nothing could be started
    const k = epoch ? this.keyFor(audience, epoch) : null;
    if (!k) throw needsSecret();
    return { audience, epoch, k, kid: keyId(k) };
  }

  /** Every audience I use, brought in line with its members; the keys a second secret that gave way derived are kept. */
  async reconcileAll() {
    await this.settings.synced;
    await this.keepPrevious();
    for (const audience of this.used()) await this.reconcile(audience);
  }

  /**
   * A second secret this device held before derived keys of its own for the epochs since an audience moved: they go
   * into the settings (once), so every device opens what this one posted under them.
   */
  async keepPrevious() {
    if (!this.root || !this.prevRoots.length || this.settings.blocked) return;
    const kept = { ...(this.settings.get('kept') || {}) };
    let added = false;
    for (const audience of new Set(['me', ...this.used()])) {
      const from = this.rootFrom(audience);
      for (let e = from || Infinity; e <= this.epoch(audience); e++) {
        for (const root of this.prevRoots) {
          const k = audienceKey2(root, audience, e);
          const kid = keyId(k);
          if (kept[kid]) continue;
          kept[kid] = { k: bytesToHex(k), a: audience, e };
          added = true;
        }
      }
    }
    if (added) await this.settings.set({ kept: Object.fromEntries(Object.entries(kept).slice(-KEPT)) });
  }

  soon(ms = 1500) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.reconcileAll().catch(() => {}), ms);
  }

  /** One audience: a new epoch when someone left, the key to whoever lacks it. One at a time. */
  reconcile(audience, { create = false } = {}) {
    const run = this.queue.then(() => this.align(audience, create));
    this.queue = run.catch(() => {});
    return run;
  }

  async align(audience, create) {
    let epoch = this.epoch(audience);
    if (!epoch && !create) return;
    const from = this.rootFrom(audience);
    // an audience that has moved to the second secret is another device's to look after while this one lacks it
    if (from && !this.root) return;
    if (this.settings.blocked) return;
    const members = this.members(audience);
    const sent = this.settings.get(`to:${audience}`) || { e: 0, pks: [] };
    const has = (pk) => Boolean(this.inbox?.pq?.known?.(pk));
    const patch = {};
    // the first epoch of the present membership: someone given a key is given every key from there on, so a friend
    // added later reads what was posted since the last time someone left, whatever new epochs began for other reasons
    let since = Math.min(Number(this.settings.get(`m:${audience}`)) || 1, epoch || 1);
    // the current key went out, and is the one this device derives: those it went to hold every key from `since` on.
    // Not so when another device started the epoch and went away, or what went out was another second secret's key
    // for it (two devices each made one): then everyone is given everything again.
    const current = epoch > 0 && sent.e === epoch && !(sent.kid && sent.kid !== keyId(this.keyFor(audience, epoch)));
    const holders = current ? sent.pks.filter((pk) => members.includes(pk)) : [];
    let plain = current ? (sent.plain || []).filter((pk) => members.includes(pk)) : [];
    const before = epoch;
    if (!epoch) {
      epoch = 1;
      patch[`ep:${audience}`] = epoch;
      if (this.root) patch[`r:${audience}`] = epoch;
    } else if (this.root && !from) {
      // the one new epoch every audience gets: from here on its key comes from the second secret. The epoch before it
      // stays part of the present membership, so a friend added later still reads what was posted under it.
      if (!this.settings.get(`m:${audience}`)) {
        since = epoch;
        patch[`m:${audience}`] = since;
      }
      epoch += 1;
      patch[`ep:${audience}`] = epoch;
      patch[`r:${audience}`] = epoch;
    } else if (current && sent.pks.some((pk) => !members.includes(pk))) {
      epoch += 1; // someone who had the key is out: what comes next is sealed with a key they never get
      patch[`ep:${audience}`] = epoch;
      since = epoch; // and the membership begins anew: nobody added from now on is given a key from before
      patch[`m:${audience}`] = since;
    } else if (current && this.root && plain.length && plain.every((pk) => has(pk))) {
      // everyone who got this key in a plain wrap has a post-quantum key now: a key that none got that way
      epoch += 1;
      patch[`ep:${audience}`] = epoch;
    }
    if (epoch !== before) plain = []; // a new key: who gets it in a plain wrap is found out as it goes out
    const first = patch[`r:${audience}`] || from; // the first epoch whose key comes from the second secret
    const keyOf = (e) => (first && e >= first ? audienceKey2(this.root, audience, e) : audienceKey(this.sk, audience, e));
    // what each member lacks: a holder the epochs that began just now, anyone else every epoch of the membership
    // (the last few: a reader keeps so many per author)
    const lacks = (pk) => {
      const lo = Math.max(holders.includes(pk) ? before + 1 : since, epoch - KEEP + 1, 1);
      return Array.from({ length: Math.max(0, epoch - lo + 1) }, (_, i) => lo + i);
    };
    const to = members.filter((pk) => lacks(pk).length);
    if (!to.length && !Object.keys(patch).length) return;
    const delivered = [];
    // stored and owed to the relays in one step each (the outbox delivers them later when offline); a member's keys
    // one after the other, the oldest first
    const give = async (pk) => {
      let sealed = true;
      for (const e of lacks(pk)) {
        const k = keyOf(e);
        const how = await this.inbox.sendRumor(pk, KINDS.AUDIENCE_KEY, { kid: keyId(k), k: bytesToHex(k) }, { self: false, wait: false });
        if (!how?.pq) sealed = false;
      }
      delivered.push(pk);
      if (!sealed) plain.push(pk); // in a plain wrap: they have no post-quantum key (yet)
    };
    for (let i = 0; i < to.length; i += SEND_AT_ONCE) {
      // one that is not sent (their key changed and waits to be accepted, the store is full) is tried again
      await Promise.all(to.slice(i, i + SEND_AT_ONCE).map((pk) => (this.inbox ? give(pk).catch(() => {}) : null)));
    }
    const pks = [...new Set([...holders.filter((pk) => !to.includes(pk)), ...delivered])];
    plain = [...new Set(plain)].filter((pk) => pks.includes(pk));
    patch[`to:${audience}`] = { e: epoch, kid: keyId(keyOf(epoch)), pks, ...(plain.length ? { plain } : {}) };
    await this.settings.set(patch);
  }

  /**
   * A key of mine by its id: derived, for every audience I use and every epoch it had (also from a second secret
   * this device held before), or kept in the settings by the device that held such a secret.
   */
  own(kid) {
    if (!this.mine.size) {
      for (const audience of new Set(['me', ...this.used()])) {
        for (let e = 1; e <= Math.max(1, this.epoch(audience)); e++) {
          for (const root of [this.root, ...this.prevRoots]) {
            const k = this.keyFor(audience, e, root);
            if (k && !this.mine.has(keyId(k))) this.mine.set(keyId(k), { k, audience, epoch: e });
          }
        }
      }
      for (const [id, entry] of Object.entries(this.settings.get('kept') || {})) {
        if (!this.mine.has(id) && isHex64(String(entry?.k || '')) && keyId(hexToBytes(entry.k)) === id) this.mine.set(id, { k: hexToBytes(entry.k), audience: String(entry.a || ''), epoch: Number(entry.e) || 0 });
      }
    }
    return this.mine.get(kid) || null;
  }

  /** Which of my audiences a key of mine belongs to ('friends', 'c:…', 'me'), or null. */
  audienceOf(kid) {
    return this.own(kid)?.audience || null;
  }

  // ---- keys others gave me ----

  /** The key an event by `author` names, when this device can have it: mine (derived), or given to me. */
  key(author, kid) {
    if (!kid) return null;
    if (author === this.pk) return this.own(kid)?.k || null;
    const hex = this.settings.get(`got:${author}`)?.[kid];
    return hex ? hexToBytes(hex) : null;
  }

  /** Has `author` given me any key (am I in one of their audiences)? */
  hasKeysFrom(author) {
    return Object.keys(this.settings.get(`got:${author}`) || {}).length > 0;
  }

  /**
   * A key someone gave me. Taken once the relays have answered about the settings, never before: `got:<author>` is
   * one list per author, and a device that has just signed in would write the few keys of the last 30 days over the
   * list the account holds (until 0.34.1 it did, and what that author had posted under the keys handed out earlier
   * could no longer be read on any device). In a line of its own: posting waits for `queue`, and must not wait for
   * a relay's answer.
   */
  receive(rumor) {
    this.taking = (this.taking || Promise.resolve())
      .then(() => this.settings.heard)
      .then(() => this.take(rumor))
      .catch(() => {});
    return this.taking;
  }

  async take(rumor) {
    const from = rumor?.pubkey;
    if (!isHex64(from) || from === this.pk || this.isBlocked(from)) return; // my own copy, or someone I blocked
    let body;
    try {
      body = readJson(rumor.content || '{}');
    } catch {
      return;
    }
    if (!isHex64(String(body?.k || ''))) return;
    const kid = keyId(hexToBytes(body.k));
    if (body.kid && body.kid !== kid) return; // a key that is not what it says
    const slot = `got:${from}`;
    const have = this.settings.get(slot) || {};
    if (have[kid]) return;
    const patch = { [slot]: Object.fromEntries([...Object.entries(have), [kid, body.k]].slice(-KEEP)) };
    // too many authors: forget strangers' keys first, then the oldest
    const authors = Object.keys(this.settings.data || {}).filter((k) => k.startsWith('got:') && this.settings.get(k));
    if (!have || !Object.keys(have).length) authors.push(slot);
    if (authors.length > AUTHORS) {
      const friend = (k) => Boolean(this.people?.isFriend(k.slice(4)));
      const victims = [...authors.filter((k) => !friend(k) && k !== slot), ...authors.filter((k) => friend(k) && k !== slot)].slice(0, authors.length - AUTHORS);
      for (const v of victims) patch[v] = undefined;
    }
    await this.settings.set(patch);
  }
}
