// Friends, circles and sharing for every app. Friends are mutual: a request
// and an accept, both delivered as NIP-59 gift wraps, so relays see neither
// who asked nor who answered, only that some key received a wrapped note.
// Friends, circles, pending requests and received shares are one encrypted
// settings event under the user's key (kind 30791, d = 'people'), so every
// device signed in as you agrees. Nothing here is ever public.
//
// A wrap is read once the relays have answered about those settings, never
// before: a device that has just signed in holds 30 days of old wraps and, for
// a moment, none of the lists. Until 0.34.1 it read them against empty lists:
// requests answered long ago came back as new ones, an old "accepted" looked
// like a request, an old "removed" wrote an empty friends list over the real
// one, and the list of wraps already read was replaced by its own. What a
// person's notes have led to is also kept by time (`since`, their own clock):
// one that is not newer than the last one applied is old news, on any device,
// however often a relay hands it out again.
//
//   const people = await new People(identity, net, { isBlocked }).start();
//   people.request(pk) · accept(pk) · ignore(pk) · cancel(pk) · remove(pk)
//   people.friends() · isFriend(pk) · nameOf(pk) · circles() · circleCreate(name) · membersOf(id)
//   people.share('loadout', { type: 'board', url, … }, pks)   // to friends (a circle's members via membersOf)
//   people.onShare('loadout', (share) => { …; people.consume(share.id); })
import { KINDS, now, fingerprint, isHex64 } from './events.js';
import { unwrapRumor, wrapRumor } from './pq.js';
import { baseStore, whole } from './peers.js';
import { myRelays, relaysTag } from './relaylists.js';
import { AccountSettings } from './settings.js';
import { randomId, fail, readJson, store } from './util.js';

const INBOX_DAYS = 30; // gift wraps carry a date randomised up to two days back; this is how far an inbox looks
const MAX_SEEN = 500;
const MAX_SKIP = 6000; // wraps known not to be People's, by the first 16 characters of their id (this device only)
const MAX_SHARES = 100;
const MAX_SINCE = 400; // people whose last friend note is remembered by its time
const NAME = 40;

export class People {
  /**
   * @param {{ sk: string, pk: string, alias?: string|null }} identity
   * @param {{ pool: import('./relays.js').RelayPool, db: import('./store.js').LocalStore, sync: import('./sync.js').Sync }} net
   * @param {{ isBlocked?: (pk: string) => boolean, peers?: import('./peers.js').PeerNetworks | null, reach?: any, pq?: import('./pq.js').PostQuantum | null }} [options]
   *   peers: which network each person is reached on (a hub with a public area); none: the hub's
   *   reach: their inbox relays (shared/relaylists.js)
   *   pq: the post-quantum keys (shared/pq.js); none: plain wraps
   */
  constructor(identity, net, { isBlocked = () => false, peers = null, reach = null, pq = null } = {}) {
    this.sk = identity.sk;
    this.pk = identity.pk;
    this.alias = String(identity.alias || '').slice(0, NAME);
    this.net = net;
    this.peers = peers;
    this.reach = reach;
    this.pq = pq; // the post-quantum keys (shared/pq.js): a note goes in an envelope to someone who has one
    // Wraps that turned out to be another module's (chat messages, mostly): remembered on this device by the start
    // of their id, so the next page does not open every one of them again to find that out.
    this.skipKey = `people.skip.${this.pk.slice(0, 16)}`;
    this.skip = new Set(store.get(this.skipKey, []) || []);
    this.isBlocked = isBlocked;
    this.settings = new AccountSettings(identity, net, 'people');
    this.listeners = new Set();
    this.shareListeners = new Map(); // app -> Set(fn)
    this.waiting = new Map(); // wrap id -> { ev, network }: a note that cannot be judged yet (pq.unwrap's `waits`)
    this.queue = Promise.resolve();
  }

  get filter() {
    return { kinds: [KINDS.GIFT_WRAP], '#p': [this.pk], since: now() - INBOX_DAYS * 86_400 };
  }

  async start() {
    await this.settings.start();
    this.settings.onChange(() => this.emit());
    // wraps for me arrive on every network the hub has; each tells where its writer is reached
    const db = baseStore(this.net.db);
    const pool = whole(this.net.pool);
    const forMe = (ev) => ev.kind === KINDS.GIFT_WRAP && ev.tags.some((x) => x[0] === 'p' && x[1] === this.pk);
    // listen first, then read: a wrap stored between the two would be lost to this page otherwise (`seen` keeps it to one handling)
    this.offStore = db.subscribe((ev, network) => forMe(ev) && this.receive(ev, network));
    for (const ev of (await db.query([{ kinds: [KINDS.GIFT_WRAP], '#p': [this.pk] }])).reverse()) this.receive(ev);
    this.sub = pool.subscribe([this.filter], { onevent: (ev, url) => db.put(ev, pool.networkOf?.(url) || 'hub') });
    this.offJudge = this.pq?.onJudge?.(() => this.again());
    // not waited for: the wraps are read once the relays have answered about the settings (receive), and a page
    // that starts offline must not wait for that
    this.settings.heard.then(() => this.tidy()).catch(() => {});
    return this;
  }

  /** Everything received so far has been looked at (which waits for the relays' answer about the settings). */
  idle() {
    return this.queue;
  }

  /** A request from someone who is a friend by now is no request any more (left behind by a version before 0.34.1). */
  async tidy() {
    const stale = this.incoming().filter((r) => this.isFriend(r.pk));
    if (stale.length) await this.settings.set({ incoming: this.incoming().filter((r) => !this.isFriend(r.pk)) });
  }

  stop() {
    this.stopped = true;
    if (this.skipping) clearTimeout(this.skipping);
    this.sub?.close();
    this.offStore?.();
    this.offJudge?.();
    this.settings.stop();
  }

  /** The second secret arrived: wraps left unread for want of it are read now. */
  async retry() {
    for (const ev of (await baseStore(this.net.db).query([{ kinds: [KINDS.GIFT_WRAP], '#p': [this.pk] }])).reverse()) this.receive(ev);
    await this.queue;
  }

  // ---- what we hold ----

  friends() {
    return [...this.settings.get('friends', [])];
  }

  isFriend(pk) {
    return this.friends().some((f) => f.pk === pk);
  }

  /** A friend's name (what they called themselves), else the key's fingerprint. */
  nameOf(pk) {
    return this.friends().find((f) => f.pk === pk)?.name || fingerprint(pk);
  }

  incoming() {
    return [...this.settings.get('incoming', [])];
  }

  outgoing() {
    return [...this.settings.get('outgoing', [])];
  }

  circles() {
    return [...this.settings.get('circles', [])];
  }

  membersOf(id) {
    return [...(this.circles().find((c) => c.id === id)?.members || [])];
  }

  /** Shares received and not yet taken by their app. */
  shares(app = null) {
    return this.settings.get('shares', []).filter((s) => !app || s.app === app);
  }

  // ---- friends ----

  /** Ask someone to be friends; accepts them instead when they asked first. */
  async request(pk) {
    if (!isHex64(pk) || pk === this.pk) throw fail('people.error.key', 'That is not someone else’s public key.');
    await this.settings.synced; // the lists as the account has them, not as this device last saw them
    if (this.isFriend(pk)) return 'friends';
    if (this.incoming().some((r) => r.pk === pk)) return this.accept(pk);
    // Marked as asked before the wrap goes out, so a request crossing ours is recognised as mutual.
    await this.settings.set({ outgoing: [...this.outgoing().filter((r) => r.pk !== pk), { pk, at: now() }] });
    await this.send(pk, KINDS.FRIEND_REQUEST, { name: this.alias });
    if (this.incoming().some((r) => r.pk === pk)) return this.accept(pk); // they asked while we were sending
    return this.isFriend(pk) ? 'friends' : 'requested';
  }

  async accept(pk) {
    await this.settings.synced;
    const req = this.incoming().find((r) => r.pk === pk);
    await this.send(pk, KINDS.FRIEND_ACCEPT, { name: this.alias });
    await this.settings.set({
      friends: this.withFriend(pk, req?.name),
      incoming: this.incoming().filter((r) => r.pk !== pk),
      outgoing: this.outgoing().filter((r) => r.pk !== pk),
    });
    return 'friends';
  }

  /** No to a request. It does not come back when a relay hands its wrap out again: its time is remembered (`since`). */
  async ignore(pk) {
    await this.settings.synced;
    return this.settings.set({ incoming: this.incoming().filter((r) => r.pk !== pk) });
  }

  async cancel(pk) {
    await this.settings.synced;
    return this.settings.set({ outgoing: this.outgoing().filter((r) => r.pk !== pk) });
  }

  /** Friends are mutual: both sides drop each other. */
  async remove(pk) {
    await this.settings.synced;
    await this.settings.set({ friends: this.friends().filter((f) => f.pk !== pk), circles: this.without(pk) });
    this.send(pk, KINDS.FRIEND_REMOVE, {}, { wait: false }).catch(() => {});
  }

  withFriend(pk, name) {
    const known = this.friends().find((f) => f.pk === pk);
    return [...this.friends().filter((f) => f.pk !== pk), { pk, name: String(name || known?.name || '').slice(0, NAME), since: known?.since || now() }];
  }

  without(pk) {
    return this.circles().map((c) => ({ ...c, members: c.members.filter((m) => m !== pk) }));
  }

  // ---- circles ----

  async circleCreate(name) {
    await this.settings.synced;
    const id = randomId(6);
    await this.settings.set({ circles: [...this.circles(), { id, name: String(name).trim().slice(0, NAME), members: [] }] });
    return id;
  }

  async circleRemove(id) {
    await this.settings.synced;
    return this.settings.set({ circles: this.circles().filter((c) => c.id !== id) });
  }

  async circleSet(id, members) {
    await this.settings.synced;
    const keep = [...new Set(members)].filter((m) => this.isFriend(m));
    return this.settings.set({ circles: this.circles().map((c) => (c.id === id ? { ...c, members: keep } : c)) });
  }

  // ---- sharing ----

  /** Send a payload to friends; `payload.url` is what a notice opens. Returns how many it went to. */
  async share(app, payload, pks) {
    const to = [...new Set(pks)].filter((pk) => this.isFriend(pk));
    await Promise.all(to.map((pk) => this.send(pk, KINDS.SHARE, { app, payload })));
    return to.length;
  }

  /** Called with every share for `app`: those already waiting, then new ones as they arrive. */
  onShare(app, fn) {
    if (!this.shareListeners.has(app)) this.shareListeners.set(app, new Set());
    this.shareListeners.get(app).add(fn);
    for (const s of this.shares(app)) fn(s);
    return () => this.shareListeners.get(app).delete(fn);
  }

  handles(app) {
    return (this.shareListeners.get(app)?.size || 0) > 0;
  }

  /** The app took this share: it stops waiting. */
  async consume(id) {
    await this.settings.synced;
    if (!this.shares().some((s) => s.id === id)) return;
    return this.settings.set({ shares: this.shares().filter((s) => s.id !== id) });
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    for (const fn of this.listeners) fn(this);
  }

  // ---- the wire ----

  /** A sealed note to one person, on the network they are reached on. */
  async send(toPk, kind, content, { wait = true } = {}) {
    const network = this.peers?.of(toPk) || 'hub';
    const mine = myRelays(whole(this.net.pool), network);
    const rumor = { kind, created_at: now(), tags: [['p', toPk], ...(mine.length ? [['relays', ...mine]] : [])], content: JSON.stringify(content) };
    const wrap = await (this.pq ? this.pq.wrap(rumor, toPk) : wrapRumor(rumor, this.sk, toPk));
    await whole(this.net.sync).publish(wrap, { ...(wait ? { wait: 'one' } : {}), network });
    this.reach?.deliver(toPk, network, wrap).catch(() => {});
  }

  /** A note that cannot be judged yet: looked at again when a key or the pins arrive, or on the next page. */
  hold(ev, network) {
    this.waiting.set(ev.id, { ev, network });
    if (this.waiting.size > MAX_SEEN) this.waiting.delete(this.waiting.keys().next().value);
  }

  again() {
    const held = [...this.waiting.values()];
    this.waiting.clear();
    for (const { ev, network } of held) this.receive(ev, network);
  }

  /** `network`: where the wrap arrived, when known. */
  receive(ev, network = null) {
    // once the relays have answered about the settings: who is a friend, who asked, which wraps were read already
    this.queue = this.queue
      .then(() => this.settings.heard)
      .then(() => this.handle(ev, network))
      .catch(() => {});
    return this.queue;
  }

  async handle(ev, network = null) {
    if (this.stopped) return;
    const seen = this.settings.get('seen', []);
    if (seen.includes(ev.id) || this.skip.has(ev.id.slice(0, 16))) return;
    let rumor;
    let signed = null;
    let bound = false;
    let waits = false;
    try {
      // verifies the seal's signature and that the rumor is the sealer's, in or out of a post-quantum envelope
      ({ rumor, signed = null, bound = false, waits = false } = await (this.pq ? this.pq.unwrap(ev) : unwrapRumor(ev, this.sk, this.pk)));
    } catch (err) {
      if (err?.code === 'pq.needsSecret') return; // for the second secret this device does not have yet: read once it is here
      if (err?.code === 'pq.waits') return this.hold(ev, network);
      return this.markSeen(ev.id);
    }
    const OURS = [KINDS.FRIEND_REQUEST, KINDS.FRIEND_ACCEPT, KINDS.FRIEND_REMOVE, KINDS.SHARE];
    if (!OURS.includes(rumor.kind)) return this.skipNext(ev.id); // another module's rumor (a chat message): not handled, not marked seen
    // on a device that has just signed in, before the pins or a friend's key are here: a "removed" or a share waits for the verdict
    if (waits && (rumor.kind === KINDS.FRIEND_REMOVE || rumor.kind === KINDS.SHARE)) return this.hold(ev, network);
    // from a friend who signs to me (pq.unwrap's `bound`: pinned, and they have sealed and signed to me before), but
    // without that signature: a "removed" taking the friend away or a share of some board could be from whoever has
    // their nostr key, so not taken (a request or an accept from them changes nothing: they are a friend already).
    // A friend who has not found my key yet writes plain wraps, and those are taken: nothing tells them apart.
    if (signed === false && bound && (rumor.kind === KINDS.FRIEND_REMOVE || rumor.kind === KINDS.SHARE)) return this.markSeen(ev.id);
    const from = rumor.pubkey;
    if (network && isHex64(from) && from !== this.pk) this.peers?.learn(from, network);
    const told = relaysTag(rumor);
    if (told.length && isHex64(from) && from !== this.pk) this.peers?.learnRelays?.(from, network, told);
    if (!isHex64(from) || from === this.pk || this.isBlocked(from)) return this.markSeen(ev.id);
    let body = {};
    try {
      body = readJson(rumor.content || '{}') || {};
    } catch {
      body = {};
    }
    const name = String(body.name || '').slice(0, NAME);
    // Old news: a friend note of theirs older than the last one applied (asked, accepted, removed), by their own
    // clock, or that very note again; and something shared before that last note, in a friendship that has since
    // ended or begun anew. `since` keeps, per person, the time of that note and the start of its id.
    const since = this.settings.get('since', {}) || {};
    const [lastAt, lastId] = String(since[from] || '').split(':');
    const last = Number(lastAt) || 0;
    const tag = String(rumor.id || '').slice(0, 16);
    const old = rumor.kind === KINDS.SHARE ? rumor.created_at < last : rumor.created_at < last || (rumor.created_at === last && tag === lastId);
    if (old) return this.markSeen(ev.id);
    const patch = {};
    if (rumor.kind !== KINDS.SHARE) {
      const all = Object.entries({ ...since, [from]: `${rumor.created_at}:${tag}` });
      const time = (v) => Number(String(v).split(':')[0]) || 0;
      patch.since = Object.fromEntries(all.length > MAX_SINCE ? all.sort((x, y) => time(y[1]) - time(x[1])).slice(0, MAX_SINCE) : all);
    }
    if (rumor.kind === KINDS.FRIEND_REQUEST) {
      if (this.isFriend(from)) {
        this.send(from, KINDS.FRIEND_ACCEPT, { name: this.alias }).catch(() => {}); // they asked again; we still are
      } else if (this.outgoing().some((r) => r.pk === from)) {
        patch.friends = this.withFriend(from, name); // both asked: friends
        patch.outgoing = this.outgoing().filter((r) => r.pk !== from);
        this.send(from, KINDS.FRIEND_ACCEPT, { name: this.alias }).catch(() => {});
      } else {
        patch.incoming = [...this.incoming().filter((r) => r.pk !== from), { pk: from, name, at: rumor.created_at }];
      }
    } else if (rumor.kind === KINDS.FRIEND_ACCEPT) {
      if (this.outgoing().some((r) => r.pk === from) || this.isFriend(from)) {
        patch.friends = this.withFriend(from, name);
        patch.outgoing = this.outgoing().filter((r) => r.pk !== from);
      } else {
        patch.incoming = [...this.incoming().filter((r) => r.pk !== from), { pk: from, name, at: rumor.created_at }]; // an accept we never asked for is a request
      }
    } else if (rumor.kind === KINDS.FRIEND_REMOVE) {
      patch.friends = this.friends().filter((f) => f.pk !== from);
      patch.incoming = this.incoming().filter((r) => r.pk !== from);
      patch.outgoing = this.outgoing().filter((r) => r.pk !== from);
      patch.circles = this.without(from);
    } else if (rumor.kind === KINDS.SHARE) {
      if (this.isFriend(from) && typeof body.app === 'string' && body.payload && typeof body.payload === 'object') {
        const share = { id: ev.id, app: body.app.slice(0, 32), from, name: this.nameOf(from), payload: body.payload, at: rumor.created_at };
        patch.shares = [...this.shares().filter((s) => s.id !== ev.id), share].slice(-MAX_SHARES);
        for (const fn of this.shareListeners.get(share.app) || []) fn(share);
      }
    }
    await this.settings.set({ ...patch, seen: [...seen, ev.id].slice(-MAX_SEEN) });
  }

  markSeen(id) {
    return this.settings.set({ seen: [...this.settings.get('seen', []), id].slice(-MAX_SEEN) });
  }

  /** Not ours: skipped on this device's next pages (written a moment later, once for a whole inbox read through). */
  skipNext(id) {
    this.skip.add(id.slice(0, 16));
    if (this.skip.size > MAX_SKIP) this.skip = new Set([...this.skip].slice(-MAX_SKIP / 2));
    if (this.skipping || this.stopped) return;
    this.skipping = setTimeout(() => {
      this.skipping = null;
      store.set(this.skipKey, [...this.skip]);
    }, 500);
    this.skipping.unref?.(); // in node (the tests), it does not keep the process alive
  }
}
