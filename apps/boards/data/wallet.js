// Your boards and their keys: one encrypted event per board under your own
// key, so any device signed in as you sees the same boards. Each board sits
// in a slot named by a hash of its address, so relays can't tell which boards
// you have. Per-device extras (last opened, counts) stay in localStorage.
// The order on the start page is the person's: pinned boards first, then
// boards not sorted yet (newest first), then the sorted ones by `o`, which
// syncs with each board's entry like a list item's order.
//
// Two forms (0.33), as the settings have (shared/settings.js): the first is
// sealed with a key derived from the nostr key, in a slot anyone could
// compute from a board's address; the second with a key from the person's
// second secret, in a slot only that secret names. A device with the second
// secret writes the second form, and moves what it finds in the first once
// the relays have answered, leaving { moved: 2 } in the old slot. A device
// without it keeps the boards it knows and cannot read the others until it
// has the secret (the hub asks for it).

import { KINDS, isHex64, makeAddressable, seal, open, dTag, hex, supersedes } from '../../../shared/events.js';
import { sha256 } from '../../../shared/nostr.mjs';
import { onRoot, previousRoots, rootKey, selfKey, selfKey2 } from '../../../shared/account.js';
import { store } from '../../../shared/util.js';
import { between } from '../../../shared/items.js';

const SYNCED = ['pub', 'w', 'k', 'type', 'title', 'mode', 'pinned', 'added', 'o', 'u', 'relays']; // relays: where the board was found, when another hub's
const sorted = (e) => typeof e.o === 'number';
const te = new TextEncoder();
const FILTER = (pk) => ({ kinds: [KINDS.LOADOUT_WALLET], authors: [pk] });

export class Wallet {
  /**
   * @param {{ sk: string, pk: string, root?: string | null }} identity  root: the second secret, when this device has it
   * @param {{ pool: any, db: any, sync: any }} net
   */
  constructor(identity, net) {
    this.net = net;
    this.sk = identity.sk;
    this.pk = identity.pk;
    this.key = selfKey(identity.sk); // the first form's
    this.root = isHex64(identity.root) ? identity.root : null;
    this.key2 = this.root ? selfKey2(this.root) : null; // the second form's
    this.old2 = previousRoots(identity).map(selfKey2); // of second secrets this device held before: read, then moved
    this.firsts = new Map(); // slot -> { data, key }: an entry in the first form (or under a previous secret), until it has moved
    this.seconds = new Set(); // boards that have an entry in the second form
    this.answered = false; // the relays have answered: what is still in the first form can move
    this.moving = Promise.resolve();
    this.cacheKey = `loadout.wallet.${this.pk.slice(0, 16)}`;
    this.localKey = `loadout.local.${this.pk.slice(0, 16)}`;
    this.entries = new Map(Object.entries(store.get(this.cacheKey, {})));
    this.local = store.get(this.localKey, {});
    this.slots = new Map(); // slot -> pub
    this.listeners = new Set();
    this.seq = new Map();
  }

  async start() {
    const { db, pool, sync } = this.net;
    for (const pub of this.entries.keys()) this.slots.set(this.slot(pub), pub);
    // listen first, then read: an event stored between the two would be lost to this page otherwise
    this.offStore = db.subscribe((ev) => {
      if (ev.kind === KINDS.LOADOUT_WALLET && ev.pubkey === this.pk) this.receive(ev);
    });
    for (const ev of (await db.query([FILTER(this.pk)])).reverse()) await this.receive(ev);
    const arriving = [];
    this.sub = pool.subscribe([FILTER(this.pk)], {
      onevent: (ev) => {
        arriving.push(Promise.resolve(db.put(ev)).catch(() => {}));
      },
      oneose: () => {
        Promise.all(arriving).then(() => {
          this.answered = true;
          this.settle();
        });
      },
    });
    // the second secret arriving while this page is open: entries it seals are read now, the others move
    this.offRoot = onRoot((pk, root, previous = []) => {
      if (pk === this.pk) this.adoptRoot(root, previous).catch(() => {});
    });
    sync.watch([this.pk]);
  }

  stop() {
    this.sub?.close();
    this.offStore?.();
    this.offRoot?.();
  }

  /** The first form's slot: a hash of the board's address. */
  slot(pub) {
    return hex(sha256(te.encode(`wjs/loadout/wallet|${pub}`))).slice(0, 32);
  }

  /** The second form's slot: named under the second secret, so nobody else can tell which board it is. */
  slot2(pub) {
    return hex(rootKey(this.root, `wallet/v1|${pub}`)).slice(0, 32);
  }

  async adoptRoot(root, previous = []) {
    if (!isHex64(root) || root === this.root) return;
    // the secret it takes the place of: what this device sealed with it is read once more, and moved
    this.old2 = [...(this.key2 ? [this.key2] : []), ...previous.filter(isHex64).map(selfKey2), ...this.old2];
    this.root = root;
    this.key2 = selfKey2(root);
    this.seq = new Map(); // what this device could not open before is looked at again
    for (const ev of (await this.net.db.query([FILTER(this.pk)])).reverse()) await this.receive(ev);
    if (this.answered) await this.settle();
  }

  /**
   * With the second secret, once the relays have answered: every entry still in the first form is written in the
   * second (unless that has it already) and its old slot gets a tombstone.
   */
  settle() {
    this.moving = this.moving
      .then(async () => {
        if (!this.key2 || !this.answered) return;
        const { sync } = this.net;
        for (const [slot, { data, key }] of [...this.firsts]) {
          const entry = data.pub ? this.entries.get(data.pub) : null;
          if (entry && !this.seconds.has(entry.pub)) {
            this.seconds.add(entry.pub);
            await sync.publish(makeAddressable(KINDS.LOADOUT_WALLET, this.slot2(entry.pub), await seal(this.key2, pick(entry)), this.sk));
          }
          this.firsts.delete(slot);
          await sync.publish(makeAddressable(KINDS.LOADOUT_WALLET, slot, await seal(key, { moved: 2, u: Date.now() }), this.sk));
        }
      })
      .catch(() => {});
    return this.moving;
  }

  /** The newest event per slot wins, not the last call (see Board.receive). */
  async receive(ev) {
    const slot = dTag(ev);
    const have = this.seq.get(slot);
    if (have && !supersedes(ev, have)) return;
    this.seq.set(slot, ev);
    let data;
    let opened = null; // the key that opens it: the second secret's, a previous one's, or the first form's
    for (const key of [...(this.key2 ? [this.key2] : []), ...this.old2, this.key]) {
      try {
        data = await open(key, ev.content);
        opened = key;
        break;
      } catch {
        /* not that one */
      }
    }
    if (!opened) return; // sealed with a second secret this device does not have
    if (this.seq.get(slot)?.id !== ev.id) return;
    if (opened !== this.key2) {
      if (data.moved) return void this.firsts.delete(slot); // a tombstone: the entry is in the second form
      if (this.key2) {
        this.firsts.set(slot, { data, key: opened });
        if (this.answered) this.settle(); // a device that had not heard of the move wrote here: it moves too
      }
    } else if (data.pub) this.seconds.add(data.pub);
    if (data.del) {
      const pub = this.slots.get(slot);
      if (pub && this.entries.has(pub) && (this.entries.get(pub).u || 0) <= (data.u || 0)) {
        this.entries.delete(pub);
        this.persist();
      }
      return;
    }
    if (!data.pub) return;
    this.slots.set(slot, data.pub);
    const mine = this.entries.get(data.pub);
    if (mine && (mine.u || 0) > (data.u || 0)) return;
    this.entries.set(data.pub, merge(mine, data));
    this.persist();
  }

  list() {
    const recent = (e) => this.localOf(e.pub).opened || e.added || 0;
    return [...this.entries.values()].sort(
      (a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || sorted(a) - sorted(b) || (sorted(a) ? a.o - b.o : recent(b) - recent(a)),
    );
  }

  /**
   * `pub` was moved; `pubs` are its group (pinned or not) top to bottom as
   * shown now. One board gets a new order between its neighbours; the first
   * time, or when the gap runs out, the whole group is numbered as shown.
   */
  async reorder(pubs, pub) {
    const o = (p) => this.entries.get(p)?.o;
    const i = pubs.indexOf(pub);
    if (i < 0) return;
    const all = pubs.every((p) => typeof o(p) === 'number');
    const next = all ? between(o(pubs[i - 1]) ?? null, o(pubs[i + 1]) ?? null) : null;
    if (next != null) return void (await this.upsert({ pub, o: next }));
    await Promise.all(pubs.map((p, k) => (o(p) === k ? null : this.upsert({ pub: p, o: k }))));
  }

  get(pub) {
    return this.entries.get(pub) || null;
  }

  pubs() {
    return [...this.entries.keys()];
  }

  /** Add or update a board; keys are only ever added, never dropped. */
  async upsert(patch) {
    const entry = merge(this.entries.get(patch.pub), { ...patch, u: Date.now() });
    entry.added ||= Date.now();
    this.entries.set(entry.pub, entry);
    this.persist();
    const { slot, key } = this.place(entry.pub);
    this.slots.set(slot, entry.pub);
    if (this.key2) this.seconds.add(entry.pub);
    const { sync } = this.net;
    await sync.publish(makeAddressable(KINDS.LOADOUT_WALLET, slot, await seal(key, pick(entry)), this.sk));
    sync.watch([entry.pub]);
    return entry;
  }

  /** Where an entry is written: the second form with the second secret, else the first. */
  place(pub) {
    return this.key2 ? { slot: this.slot2(pub), key: this.key2 } : { slot: this.slot(pub), key: this.key };
  }

  async remove(pub) {
    this.entries.delete(pub);
    delete this.local[pub];
    this.persist();
    const { sync } = this.net;
    sync.unwatch(pub);
    const { slot, key } = this.place(pub);
    this.slots.set(slot, pub);
    await sync.publish(makeAddressable(KINDS.LOADOUT_WALLET, slot, await seal(key, { del: 1, u: Date.now() }), this.sk));
  }

  localOf(pub) {
    return this.local[pub] || {};
  }

  /** Per-device info: { opened, total, done, showDone, … } */
  setLocal(pub, patch) {
    this.local[pub] = { ...this.local[pub], ...patch };
    store.set(this.localKey, this.local);
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  persist() {
    store.set(this.cacheKey, Object.fromEntries(this.entries));
    for (const fn of this.listeners) fn();
  }

  forgetLocal() {
    store.remove(this.cacheKey);
    store.remove(this.localKey);
  }
}

function pick(entry) {
  const out = {};
  for (const k of SYNCED) if (entry[k] != null) out[k] = entry[k];
  return out;
}

function merge(a, b) {
  if (!a) return pick(b);
  const out = { ...pick(a), ...pick(b) };
  out.w = b.w || a.w || null;
  out.k = b.k || a.k || null;
  out.added = Math.min(a.added || Infinity, b.added || Infinity);
  if (!Number.isFinite(out.added)) delete out.added;
  return out;
}
