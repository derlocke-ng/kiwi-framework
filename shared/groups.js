// Groups: a chat that stays until its host closes it, with members by their
// keys. A group is a key pair: its pubkey is where its events live and its
// secret (w) signs them, so relays see one anonymous author; the content is
// sealed with a read key (k). Inside each event is one signed by the member,
// so members see who wrote. Neither key is in the invite link. The link
// names the group, its host and an invite token: opening it knocks (a sealed
// note to the host, NIP-59), the host admits (or lets anyone with the link
// in), and only then do the keys travel to that person, sealed to their own
// key. The host can reset the link. When someone leaves or is removed, the
// host hands the others a fresh read key: what came before stays readable to
// them, what comes after does not. Members keep every read key they were
// given, newest first. Whether a new key is due is read from the group's
// entry, never from an event arriving: the entry says whose leaving the
// present key came after (`out`, `outAt`), so a device of the host's that is
// handed the group's history again makes no key for what has long been
// answered, and one that was away when someone left makes it on its return
// (tend). With the second secret the next key is derived from it and the key
// before, so two devices of the host make the same one. Messages go into the store's `chat` table like
// private messages, under the group's pubkey, so unread counts, notices and
// read marks are the same code. The groups a person is in, and the knocks
// they are waiting on, live in the account's settings (kind 30791, d = chat),
// with the conversations pinned to the top of the chat's lists.
//
// Who is in (0.35): a member's device holds the group's secret and every
// read key it was given, so a removed member can still sign, seal and post.
// What they post no longer counts. A kick names the first key made after it
// (`after`), and a join after a kick counts only when it opened with that
// key or a newer one, which only someone let back in has been given; what a
// removed person posts after their removal is dropped. Every inner event names
// its group (`["h", <group pub>]`): one copied from another group is dropped,
// and once a host's tagged info has been seen, an untagged info or kick is
// too. Inner events dated more than ten minutes ahead wait. The host's last
// info is kept in the group's entry, so an older one put back on the relays
// changes nothing. Until 0.35 a removed member could post, send a fresh join
// and be handed the next key, and a "group closed" could be copied from one
// group into another of the same host.
//
// Reactions, edits, pins and deletions (0.30, shared/chatlog.js) are events
// like a message to the relays (kind 7820, sealed); inside is the member's
// event of that kind. The host's info can make messages disappear (`expire`,
// seconds): each message then carries NIP-40's `expiration`, inside and out.
//
//   const groups = new Groups(identity, net, { isBlocked, inbox });  await groups.start();
//   const pub = await groups.create('Crew');  groups.inviteLink(pageUrl, pub)
//   await groups.knock({ pub, host, invite, name, myName });   // from a link
//   await groups.say(pub, 'hi');  groups.admit(pub, pk);  groups.kick(pub, pk)

import { onRoot, rootKey } from './account.js';
import { CHANGE_KINDS, callLine, changeOf, cleanTimer, isNews, myReactions, replyOf } from './chatlog.js';
import { expiryOf, isHex64, KINDS, keyId, makeAddressable, now, OPEN_SMALL, open, seal, sign } from './events.js';
import { cleanFile, fileFromRumor, fileTags } from './files.js';
import { bytesToHex, generateSecretKey, getPublicKey, hexToBytes, verifyEvent } from './nostr.mjs';
import { baseStore, whole } from './peers.js';
import { hintQuery, hintsAllowed, readHints } from './relaylists.js';
import { AccountSettings } from './settings.js';
import { randomId, store } from './util.js';

export const GROUP_KINDS = [KINDS.GROUP_INFO, KINDS.GROUP_MESSAGE, KINDS.GROUP_JOIN, KINDS.GROUP_LEAVE, KINDS.GROUP_KICK];
const ROOM_INVITE_DAYS = 1; // a room invitation older than this is forgotten: the room is long empty
const SEAL_AGAIN = 86_400; // seconds between two tries to replace a group's key that went out in a plain wrap
/** What `kq` holds for a read key: its id, which says nothing of the key. */
const kqOf = (k) => (typeof k === 'string' && k ? keyId(hexToBytes(k)) : null);
const MAX_INVITES = 50;
export const NAME = 60;
export const TEXT = 4000;
const INFO_D = 'info';
const SEEN_MAX = 4000;
const MAX_REQUESTS = 100;
const MAX_ANSWERED = 300;
const MAX_LEFT = 200; // groups left, closed or declined, by when: keys handed out before that are old news
const MAX_ROOMS = 100; // room invitations answered, by their secret
const MAX_PINNED = 50;
const MAX_OUT = 100; // people gone from a group whose leaving its key is known to have come after, each by when
const AHEAD = 600; // seconds an inner event may be dated after this device's clock before it waits for its time
const CAUGHT_WAIT = 3000; // ms the other relays have to answer about the groups after the first
const TEND_AFTER = 800; // ms a group of mine has to be quiet before it is looked at for a new key (what a relay hands over after an absence comes in a burst: the joins with the leaves)

/** The invite link: where the group lives, who hosts it, the token that opens the door, its name to show, and where its events are (hints). */
export const groupLink = (pageUrl, { pub, host, invite, name, relays = [] }) => {
  const q = hintQuery(relays);
  return `${pageUrl}#/group/${pub}/${host}/${invite}/${encodeURIComponent(name || '')}${q ? `?${q}` : ''}`;
};

/** The parts of a pasted link or fragment, or null; a member's own link has no token ('-'). */
export function parseGroupLink(text) {
  const m = String(text || '').match(/#\/group\/([0-9a-f]{64})\/([0-9a-f]{64})(?:\/([A-Za-z0-9_-]{8,}|-))?(?:\/([^/?\s#]*))?/i);
  if (!m) return null;
  let name = '';
  try {
    name = decodeURIComponent(m[4] || '');
  } catch {}
  const query = String(text || '').match(/\?([^#\s]*)/)?.[1] || '';
  return { pub: m[1].toLowerCase(), host: m[2].toLowerCase(), invite: m[3] && m[3] !== '-' ? m[3] : '', name: name.slice(0, NAME), relays: readHints(new URLSearchParams(query)) };
}

const newKey = () => bytesToHex(generateSecretKey());

export class Groups {
  /**
   * @param {{ sk: string, pk: string, alias?: string|null }} identity
   * @param {{ pool: any, db: any, sync: any }} net
   * @param {{ isBlocked?: (pk: string) => boolean, inbox: any, network?: string }} options
   *   inbox: the DirectMessages that unwraps gift wraps (knocks and keys arrive through it);
   *   network: this page's ('hub' or 'public'): a group made or knocked at here lives on it
   */
  constructor(identity, net, { isBlocked = () => false, inbox, network = 'hub' }) {
    this.sk = identity.sk;
    this.pk = identity.pk;
    this.alias = String(identity.alias || '');
    this.net = net;
    this.network = network;
    this.isBlocked = isBlocked;
    this.inbox = inbox;
    // the second secret, when this device has it (it can arrive while the page is open): a host's next read key comes from it
    this.root = isHex64(identity.root) ? identity.root : null;
    this.offRoot = onRoot((pk, root) => {
      if (pk === this.pk && isHex64(root)) this.root = root;
    });
    this.settings = new AccountSettings(identity, net, 'chat');
    this.caught = new Map(); // network -> { heard, promise, say }: its relays have answered about the groups there, and that was handled
    this.tendFor = new Set(); // groups of mine to look at: is a new key due?
    this.tending = Promise.resolve(); // one group, one key at a time
    this.state = new Map(); // pub -> { name, host, closed, open, infoAt, members: Map(pk -> { name, since, left }) }
    this.seenKey = `groups.seen.${this.pk.slice(0, 16)}`;
    this.seen = new Set(store.get(this.seenKey, []));
    this.listeners = new Set();
    this.messageListeners = new Set();
    this.goneListeners = new Set();
    this.joinedListeners = new Set();
    this.queue = Promise.resolve();
    this.pendingRumors = [];
    this.watching = '';
    this.ready = false;
    // knocks and keys come as rumors in gift wraps, through the inbox; before start() they wait
    this.inviteListeners = new Set();
    this.offRumors = [
      inbox.onRumor(KINDS.GROUP_KNOCK, (rumor, _ev, network) => this.rumor(rumor, network)),
      inbox.onRumor(KINDS.GROUP_KEYS, (rumor, _ev, network) => this.rumor(rumor, network)),
      inbox.onRumor(KINDS.ROOM_INVITE, (rumor, _ev, network) => this.rumor(rumor, network)),
    ];
  }

  async start() {
    await this.settings.start();
    this.settings.onChange(() => {
      this.resubscribe().catch(() => {});
      this.emit();
    });
    this.offStore = baseStore(this.net.db).subscribe((ev) => this.mine(ev) && this.receive(ev)); // groups live on either network
    await this.resubscribe();
    await this.queue;
    this.ready = true;
    // Knocks, keys and invitations are looked at once the relays have answered about the settings, never before: a
    // device that has just signed in knows none of its groups for a moment, and until 0.34.1 the keys of a group it
    // was in long since (or had left, or said no to) came up as a new invitation, written over the account's list.
    // Not waited for: a page that starts offline must not wait for a relay.
    this.settings.heard
      .then(() => {
        this.heard = true;
        const waiting = this.pendingRumors;
        this.pendingRumors = [];
        for (const [r, network] of waiting) this.rumor(r, network);
        // someone may have left a group of mine while no device of mine was there to answer it
        for (const g of this.list()) if (g.host === this.pk) this.tendSoon(g.pub);
      })
      .catch(() => {});
    return this;
  }

  /** Every knock, key and invitation received so far has been looked at (which waits for the relays' answer about the settings). */
  async idle() {
    await this.settings.heard;
    return this.queue;
  }

  stop() {
    this.stopped = true;
    if (this.tendTimer) clearTimeout(this.tendTimer);
    this.offRoot?.();
    for (const sub of this.subs || []) sub.close();
    this.offStore?.();
    for (const off of this.offRumors) off();
    this.settings.stop();
  }

  // ---- what the person has ----

  /**
   * The groups this person is in: { pub, w, k, keys, host, name, invite?, open?, joined, network?, relays? }, and
   * about the read key: kn (which key of the group `k` is, by the host's count), kat (when it was handed to me);
   * on the host's side out and outAt (whose leaving it came after: { <16 hex of a person>: when }, and a time by
   * which everyone gone is counted).
   */
  list() {
    return this.settings.get('groups', []) || [];
  }

  /** Links opened whose host has not answered yet: { pub, host, invite, name, myName, at }. */
  knocks() {
    return this.settings.get('knocks', []) || [];
  }

  /**
   * Invitations waiting for a yes or no: a group a friend put me in ({ id, type: 'group', pub, w, k, host, name, from, at })
   * or a live room a friend wants me in ({ id, type: 'room', secret, name, from, at }); room ones a day at most.
   */
  invites() {
    const cut = now() - ROOM_INVITE_DAYS * 86_400;
    return (this.settings.get('invites', []) || []).filter((i) => i.type !== 'room' || i.at > cut);
  }

  entry(pub) {
    return this.list().find((g) => g.pub === pub) || null;
  }

  /** The conversations (people's keys and groups') pinned to the top of the chat's lists, the last pinned first. */
  pinned() {
    return this.settings.get('pinned', []) || [];
  }

  async setPinned(conv, on) {
    const rest = this.pinned().filter((c) => c !== conv);
    await this.settings.set({ pinned: on ? [conv, ...rest].slice(0, MAX_PINNED) : rest });
    this.emit();
  }

  /** The group's timer in seconds (0: messages stay), as its host set it. */
  timerOf(pub) {
    return this.state.get(pub)?.expire || 0;
  }

  info(pub) {
    return this.state.get(pub) || null;
  }

  isHost(pub) {
    return this.entry(pub)?.host === this.pk;
  }

  /** Who is in the group now, me first. */
  members(pub) {
    const st = this.state.get(pub);
    if (!st) return [];
    return [...st.members.entries()]
      .filter(([, m]) => !m.left)
      .map(([pk, m]) => ({ pk, name: m.name, since: m.since, me: pk === this.pk }))
      .sort((a, b) => Number(b.me) - Number(a.me) || a.name.localeCompare(b.name));
  }

  /**
   * People who knocked and wait for the host: { pub, pk, name, at }. They are kept in the host's chat settings, not
   * in the page: the inbox hands a knock over once per device (it remembers the wraps it has read), so a knock that
   * arrived while the host was on another page of the hub must still be there on the next one, and on their other
   * devices (until 0.32.1 it lived in the page and was gone after a reload).
   */
  requests(pub) {
    const members = this.state.get(pub)?.members;
    return this.waiting().filter((r) => r.pub === pub && !(members?.get(r.pk) && !members.get(r.pk).left));
  }

  waiting() {
    return this.settings.get('requests', []) || [];
  }

  inviteLink(pageUrl, pub) {
    const g = this.entry(pub);
    return g?.invite ? groupLink(pageUrl, { pub, host: g.host, invite: g.invite, name: this.state.get(pub)?.name || g.name, relays: this.relaysOf(g) }) : null;
  }

  // ---- the relay side: events under the group's key ----

  mine(ev) {
    return GROUP_KINDS.includes(ev.kind) && Boolean(this.entry(ev.pubkey));
  }

  /** The network a group lives on: where it was made, or where its keys reached me. */
  networkOf(pub) {
    return this.entry(pub)?.network || 'hub';
  }

  /** Where a group's events are, as hints for a link or for keys: its network's relays and those it was found on (none on a locked hub). */
  relaysOf(g) {
    const network = g.network || 'hub';
    if (!hintsAllowed(network)) return [];
    return [...new Set([...whole(this.net.pool).urlsOf(network), ...(g.relays || [])])].slice(0, 3);
  }

  /** The relays a group was found on that are not this hub's: read and written as guests. */
  guestRelays(g) {
    return hintsAllowed(g.network || 'hub') ? whole(this.net.pool).guestUrls(g.relays || [], 3) : [];
  }

  async resubscribe() {
    const db = baseStore(this.net.db);
    const pool = whole(this.net.pool);
    const sync = whole(this.net.sync);
    const groups = this.list();
    for (const g of groups) {
      if (this.state.has(g.pub)) continue;
      this.state.set(g.pub, this.freshState(g));
      // what the store holds, seen before or not: the members and the rest are this page's to rebuild. Who is in comes
      // first (whoever holds the group's secret chooses the outer events' times, and so the order by time)
      const membership = (ev) => (ev.kind === KINDS.GROUP_MESSAGE ? 1 : 0);
      for (const ev of (await db.query([{ kinds: GROUP_KINDS, authors: [g.pub] }], g.network || 'hub')).sort((a, b) => membership(a) - membership(b) || a.created_at - b.created_at))
        await this.handle(ev, { replay: true });
    }
    // one subscription per network: a group's events are asked for, and healed, on its own network alone
    const byNetwork = new Map();
    for (const g of groups) {
      const n = g.network || 'hub';
      if (!byNetwork.has(n)) byNetwork.set(n, []);
      byNetwork.get(n).push(g.pub);
    }
    const key = [...byNetwork].map(([n, pubs]) => `${n}:${[...pubs].sort().join(',')}`).join('|') + groups.map((g) => (g.relays || []).join(',')).join('|');
    if (key === this.watching) return;
    this.watching = key;
    for (const sub of this.subs || []) sub.close();
    this.subs = [...byNetwork].map(([network, pubs]) => {
      // what the relays hold is stored, and handled as the store takes it (receive); once they have answered and
      // that is done, this device knows the group as far as its relays do (tend waits for it)
      let arriving = [];
      const oneose = this.catchUp(network, () => {
        const all = arriving || [];
        arriving = null;
        return Promise.all(all).then(() => this.queue);
      });
      const onevent = (ev) => {
        const put = Promise.resolve(db.put(ev, network)).catch(() => {});
        arriving?.push(put);
      };
      // the relay's own word where the pool tells it from a wait that ran out (shared/relays.js, `answers`)
      return pool.subscribe([{ kinds: GROUP_KINDS, authors: pubs }], pool.answers ? { network, onevent, onanswer: oneose } : { network, onevent, oneose });
    });
    // a group from another hub is also read where it lives
    for (const g of groups) {
      const guests = this.guestRelays(g);
      if (guests.length) this.subs.push(pool.subscribeAt(guests, [{ kinds: GROUP_KINDS, authors: [g.pub] }], { onevent: (ev) => db.put(ev, g.network || 'hub') }));
    }
    for (const [network, pubs] of byNetwork) sync.watch(pubs, network);
  }

  /**
   * Says when a network's relays have answered about the groups there: every one this device is connected to, or a
   * little while after the first (as the settings do it, `heard`). Gives the subscription its `oneose`; `settled`:
   * what they handed over has been stored and handled.
   */
  catchUp(network, settled) {
    const before = this.caught.get(network);
    const entry = { heard: false, promise: null, say: null };
    entry.promise = new Promise((resolve) => {
      entry.say = () => {
        entry.heard = true;
        resolve();
        if (before && !before.heard) before.say(); // who waited for the subscription this one replaced
      };
    });
    this.caught.set(network, entry);
    const pool = whole(this.net.pool);
    const from = new Set();
    let waiting = null;
    let said = false;
    const say = () => {
      if (said) return;
      said = true;
      if (waiting) clearTimeout(waiting);
      settled().then(entry.say, entry.say);
    };
    return (url) => {
      from.add(url);
      const open = [...(pool.relays?.entries?.() || [])].filter(([, e]) => e.open && (!e.networks || e.networks.has(network))).map(([u]) => u);
      if (!open.length || open.every((u) => from.has(u))) say();
      else if (!waiting) {
        waiting = setTimeout(say, CAUGHT_WAIT);
        waiting.unref?.();
      }
    };
  }

  receive(ev) {
    if (this.seen.has(ev.id)) return this.queue;
    this.queue = this.queue.then(() => this.handle(ev)).catch(() => {});
    return this.queue;
  }

  /** A group's state as a page starts it: from its entry, which keeps the host's last info. */
  freshState(g) {
    const info = g.info && typeof g.info === 'object' ? g.info : {};
    return {
      name: g.name || '',
      host: g.host,
      closed: false,
      open: Boolean(info.open),
      expire: cleanTimer(info.expire),
      infoAt: Number(info.at) || 0,
      members: new Map(), // pk -> { name, since, left }: drawn from joins and fences (settle)
      joins: new Map(), // pk -> { at, kid, name }: their join opened with the newest key
      fences: new Map(), // pk -> { at, after }: their newest removal or leave; after: the first key made after a removal
      gone: new Map(), // pk -> when they last left or were removed (the host's look for a new key reads it)
    };
  }

  /** Open with the newest read key first, then the older ones: { inner, kid } (the key it opened with, by id), or null. */
  async unseal(g, content) {
    for (const k of [g.k, ...(g.keys || [])]) {
      try {
        return { inner: await open(hexToBytes(k), content, { max: OPEN_SMALL }), kid: keyId(hexToBytes(k)) };
      } catch {}
    }
    return null;
  }

  /** Where a key stands among this device's keys of a group: 0 the present one, higher older, Infinity unknown. */
  keyAge(g, kid) {
    const i = [g.k, ...(g.keys || [])].findIndex((k) => keyId(hexToBytes(k)) === kid);
    return i < 0 ? Infinity : i;
  }

  /**
   * Whether a person is in, from their best join and their newest removal or leave. After a removal that names the
   * key made after it, a join counts only when it opened with that key or a newer one: only someone let back in was
   * given it. After a leave (or a removal by a host from before 0.35), a join counts when it is later.
   */
  settle(g, st, pk) {
    const join = st.joins.get(pk);
    if (!join) return;
    const fence = st.fences.get(pk);
    let inside = true;
    if (fence?.after) inside = this.keyAge(g, join.kid) <= this.keyAge(g, fence.after) && this.keyAge(g, fence.after) !== Infinity;
    else if (fence) inside = join.at > fence.at;
    st.members.set(pk, { name: join.name, since: join.at, left: !inside });
  }

  /** The keys changed (a new one, kept old ones): who is in is looked at again. */
  resettle(pub) {
    const g = this.entry(pub);
    const st = this.state.get(pub);
    if (!g || !st) return;
    for (const pk of st.joins.keys()) this.settle(g, st, pk);
  }

  /** Whether what someone says now counts: not after they left or were removed, unless they are in again. */
  speaks(st, pk, at) {
    const fence = st.fences.get(pk);
    if (!fence || at < fence.at) return true;
    const m = st.members.get(pk);
    return Boolean(m && !m.left);
  }

  /**
   * One of a group's events. `replay`: from the store at start, to rebuild what the page keeps in memory (members,
   * name, requests); it is handled even when seen before (the seen list outlives the page, the state does not), and
   * does nothing a second time (no re-keying for an old leave, no notice for an old message).
   */
  async handle(ev, { replay = false } = {}) {
    if (!replay && this.seen.has(ev.id)) return;
    const g = this.entry(ev.pubkey);
    const st = this.state.get(ev.pubkey);
    if (!g || !st) return;
    if (this.tendFor.has(ev.pubkey)) this.tendSoon(ev.pubkey); // the look for a new key waits until the group is quiet
    const exp = expiryOf(ev); // a disappearing message: gone when it says, whatever the relay still holds
    if (exp && exp <= now()) return this.markSeen(ev.id);
    const opened = await this.unseal(g, ev.content);
    const inner = opened?.inner;
    // inside a message's seal, the member's event: a message, or a change to one (a reaction, an edit, a pin, a deletion)
    const kindOk = inner && (inner.kind === ev.kind || (ev.kind === KINDS.GROUP_MESSAGE && (CHANGE_KINDS.includes(inner.kind) || inner.kind === KINDS.CHAT_CALL)));
    if (!kindOk || !isHex64(inner.pubkey) || !verifyEvent(inner)) return this.markSeen(ev.id);
    // dated far ahead: it waits for its time (not marked seen: a later page takes it then)
    if (inner.created_at > now() + AHEAD) return;
    // the group the member's event was made for: one copied from another group is no event of this one; once the host
    // has been seen to name the group, an info or a removal that names none is not taken either
    const named = inner.tags.find((t) => t[0] === 'h')?.[1];
    if (named !== undefined && named !== ev.pubkey) return this.markSeen(ev.id);
    const hostOnly = ev.kind === KINDS.GROUP_INFO || ev.kind === KINDS.GROUP_KICK;
    if (hostOnly && named === undefined && g.bound) return this.markSeen(ev.id);
    if (hostOnly && named !== undefined && inner.pubkey === g.host && !g.bound) this.update(ev.pubkey, { bound: true }).catch(() => {});
    // what others say waits until the relays have answered about the group: who is in comes first (a removal the relay
    // hands over after a removed person's message must still hold for that message). What my own key wrote counts at
    // once: a group made, or written to, without a relay shows it (the first form held every message, and an offline
    // device never showed its own: the chat suite's offline step)
    if (!replay && ev.kind === KINDS.GROUP_MESSAGE && inner.pubkey !== this.pk) {
      const caught = this.caught.get(g.network || 'hub');
      if (caught && !caught.heard) {
        caught.promise.then(() => this.receive(ev));
        return;
      }
    }
    const body = parse(inner.content);
    if (ev.kind === KINDS.GROUP_INFO) {
      if (inner.pubkey !== g.host || (st.infoAt || 0) > inner.created_at) return this.markSeen(ev.id);
      st.infoAt = inner.created_at;
      st.name = String(body.name || '').slice(0, NAME);
      st.closed = Boolean(body.closed);
      st.open = Boolean(body.open);
      // the timer: a line in the group says when the host changed it
      const expire = cleanTimer(body.expire);
      if (expire !== (st.expire || 0) && !(await this.net.db.hasMessage(inner.id)))
        await this.net.db.putMessage({ id: inner.id, conv: ev.pubkey, group: true, from: inner.pubkey, name: st.members.get(inner.pubkey)?.name || '', at: inner.created_at, t: inner.created_at * 1000, seq: Date.now(), text: '', system: 'timer', timer: expire, wrap: ev.id });
      st.expire = expire;
      // kept in the entry: an older info put back on the relays (whoever holds the group's secret can) changes nothing
      if ((Number(g.info?.at) || 0) < inner.created_at) this.update(ev.pubkey, { info: { at: inner.created_at, open: st.open, expire } }).catch(() => {});
      if (st.name && st.name !== g.name) this.update(ev.pubkey, { name: st.name }).catch(() => {});
      if (st.closed) await this.gone(ev.pubkey, 'closed');
    } else if (ev.kind === KINDS.GROUP_JOIN) {
      // a person's best join: the one that opened with the newest key (a removed person has only old ones), the later
      // of two with one key; whether it lets them in is settled against their removals and leaves, in any order
      const had = st.joins.get(inner.pubkey);
      const age = this.keyAge(g, opened.kid);
      const better = !had || age < this.keyAge(g, had.kid) || (age === this.keyAge(g, had.kid) && inner.created_at > had.at);
      if (better) st.joins.set(inner.pubkey, { at: inner.created_at, kid: opened.kid, name: String(body.name || '').slice(0, NAME) });
      this.settle(g, st, inner.pubkey);
    } else if (ev.kind === KINDS.GROUP_LEAVE) {
      st.gone.set(inner.pubkey, Math.max(st.gone.get(inner.pubkey) ?? -1, inner.created_at));
      const fence = st.fences.get(inner.pubkey);
      if (!fence || inner.created_at > fence.at) st.fences.set(inner.pubkey, { at: inner.created_at, after: null });
      this.settle(g, st, inner.pubkey);
      // the host gives the others a new key, once: whether one is due is read from the group's entry (tend), not
      // from this event, which a relay hands to every device of the host's that has not seen it, however old it is
      if (this.isHost(ev.pubkey) && inner.pubkey !== this.pk) this.tendSoon(ev.pubkey);
    } else if (ev.kind === KINDS.GROUP_KICK) {
      if (inner.pubkey !== g.host || !isHex64(body.pk)) return this.markSeen(ev.id);
      st.gone.set(body.pk, Math.max(st.gone.get(body.pk) ?? -1, inner.created_at));
      // the host's newest removal of a person counts, with the key the host made after it (from 0.35 on)
      const fence = st.fences.get(body.pk);
      const after = /^[0-9a-f]{16}$/.test(String(body.after || '')) ? String(body.after) : null;
      if (!fence || inner.created_at >= fence.at) st.fences.set(body.pk, { at: inner.created_at, after: after || (fence?.at === inner.created_at ? fence.after : null) });
      this.settle(g, st, body.pk);
      // a removal of me counts unless it is an old one copied over: I hold the key it names as made after it (I was let
      // in again since), or, from a host before 0.35 that names none, it is older than my joining
      if (body.pk === this.pk) {
        const old = after ? this.keyAge(g, after) !== Infinity : inner.created_at < (Number(g.joined) || 0) - AHEAD;
        if (!old) await this.gone(ev.pubkey, 'removed');
      }
      else if (this.isHost(ev.pubkey)) this.tendSoon(ev.pubkey); // a removal whose new key never went out (the page went away in between)
    } else if (ev.kind === KINDS.GROUP_MESSAGE && inner.kind === KINDS.CHAT_CALL) {
      // a call in the group: its line; ringing only for what happens while the page is open
      if (this.isBlocked(inner.pubkey) || !this.speaks(st, inner.pubkey, inner.created_at)) return this.markSeen(ev.id);
      const line = callLine(parse(inner.content), { conv: ev.pubkey, from: inner.pubkey, group: true, expires: exp });
      if (line) {
        const merged = await this.net.db.putCall(line);
        if (!replay) this.inbox.callArrived?.(merged);
      }
    } else if (ev.kind === KINDS.GROUP_MESSAGE && inner.kind !== KINDS.GROUP_MESSAGE) {
      if (this.isBlocked(inner.pubkey) || !this.speaks(st, inner.pubkey, inner.created_at)) return this.markSeen(ev.id);
      const ms = Math.min(999, Math.max(0, Number(inner.tags.find((x) => x[0] === 'ms')?.[1]) || 0));
      const change = changeOf(inner, { conv: ev.pubkey, from: inner.pubkey, t: inner.created_at * 1000 + ms });
      if (change) await this.net.db.putChange(exp ? { ...change, expires: exp } : change);
    } else if (ev.kind === KINDS.GROUP_MESSAGE) {
      if (this.isBlocked(inner.pubkey) || !this.speaks(st, inner.pubkey, inner.created_at)) return this.markSeen(ev.id);
      const ms = Math.min(999, Math.max(0, Number(inner.tags.find((x) => x[0] === 'ms')?.[1]) || 0));
      const reply = replyOf(inner);
      // a file: NIP-17's file tags on the inner event, its URL as the content (shared/files.js)
      const file = inner.tags.some((x) => x[0] === 'decryption-key') ? fileFromRumor(inner) : null;
      const message = {
        id: inner.id,
        conv: ev.pubkey,
        group: true,
        ...(file ? { file } : {}),
        from: inner.pubkey,
        name: st.members.get(inner.pubkey)?.name || '',
        at: inner.created_at,
        t: inner.created_at * 1000 + ms,
        seq: Date.now(),
        text: file ? '' : String(inner.content || '').slice(0, TEXT),
        ...(reply ? { reply } : {}),
        ...(exp ? { expires: exp } : {}),
        wrap: ev.id,
      };
      if (!(await this.net.db.hasMessage(message.id))) {
        await this.net.db.putMessage(message);
        // announced when it is news: not what a relay hands a device that has just joined or signed in
        if (this.ready && inner.pubkey !== this.pk && isNews(message.at)) for (const fn of this.messageListeners) fn({ ...message, groupName: st.name });
      }
    }
    this.markSeen(ev.id);
    this.emit();
  }

  markSeen(id) {
    this.seen.add(id);
    if (this.seen.size > SEEN_MAX) this.seen = new Set([...this.seen].slice(-SEEN_MAX / 2));
    store.set(this.seenKey, [...this.seen]);
  }

  /**
   * An event signed by me, sealed with the group's current read key, signed by the group. `inner`: the kind of my
   * event inside when it is not the outer one (a change inside a message); `expires`: when it goes (NIP-40, inside and out).
   */
  async publish(g, kind, content, { tags = [], addressable = false, inner: innerKind = kind, expires = 0 } = {}) {
    const exp = expires ? [['expiration', String(expires)]] : [];
    const inner = sign({ kind: innerKind, content, tags: [['h', g.pub], ...tags, ...exp] }, this.sk); // names its group (0.35)
    const sealed = await seal(hexToBytes(g.k), inner);
    const event = addressable ? makeAddressable(kind, INFO_D, sealed, g.w) : sign({ kind, content: sealed, tags: exp }, g.w);
    await whole(this.net.sync).publish(event, { network: g.network || 'hub' }); // stored here first and shown; the outbox carries it to the group's relays, now or when they are back
    const guests = this.guestRelays(g);
    if (guests.length) whole(this.net.pool).publishAt(guests, event).catch(() => {}); // and where it lives, when that is another hub's
    return inner;
  }

  /** The group's info: name, door, timer (kept as it is unless given), closed. */
  publishInfo(g, { name, closed = false, open = false, expire = this.state.get(g.pub)?.expire || 0 }) {
    return this.publish(
      g,
      KINDS.GROUP_INFO,
      JSON.stringify({ name: String(name || '').slice(0, NAME), host: g.host, closed, open, ...(expire ? { expire: cleanTimer(expire) } : {}) }),
      { addressable: true },
    );
  }

  // ---- the person side: knocks and keys, as rumors to one person ----

  /** A knock, keys or a room invitation from the inbox; `network`: where the wrap arrived, when known. */
  rumor(rumor, network = null) {
    if (!this.ready || !this.heard) {
      this.pendingRumors.push([rumor, network]);
      return;
    }
    this.queue = this.queue.then(() => this.handleRumor(rumor, network)).catch(() => {});
  }

  async handleRumor(rumor, network = null) {
    const body = parse(rumor.content);
    if (!isHex64(rumor.pubkey) || this.isBlocked(rumor.pubkey)) return;
    if (rumor.kind !== KINDS.ROOM_INVITE && !isHex64(body.pub)) return; // knocks and keys name a group; a room invitation names a secret
    if (rumor.kind === KINDS.GROUP_KNOCK) {
      // someone at the door of a group I host
      const g = this.entry(body.pub);
      const st = this.state.get(body.pub);
      if (!g || !st || g.host !== this.pk || st.closed) return;
      const member = st.members.get(rumor.pubkey);
      if (member && !member.left) return; // in already
      // let in or declined already, maybe on another device of mine (a device that never read it reads it now)
      if (this.answered().includes(`${body.pub}:${rumor.pubkey}:${rumor.created_at}`)) return;
      const name = String(body.name || '').slice(0, NAME);
      if (st.open && body.invite === g.invite) return this.admit(body.pub, rumor.pubkey, rumor.created_at);
      const all = this.waiting();
      const had = all.find((r) => r.pub === body.pub && r.pk === rumor.pubkey);
      if (had && had.at >= rumor.created_at) return;
      const others = all.filter((r) => r !== had);
      await this.settings.set({ requests: [...others, { pub: body.pub, pk: rumor.pubkey, name, at: rumor.created_at }].slice(-MAX_REQUESTS) });
      this.emit();
    } else if (rumor.kind === KINDS.GROUP_KEYS) {
      // the host, or a friend who invited me, hands me a group; the host's keys arriving again are a re-key
      if (!isHex64(body.w) || !isHex64(body.k) || !isHex64(body.host)) return;
      if (getPublicKey(hexToBytes(body.w)) !== body.pub) return; // the keys must be the group's
      // my own copy of keys I handed out (sent until 0.34.2) tells my devices nothing: they share a group's keys
      // through the account's settings. Read as a re-key, such copies walked a host's new device back to the first key.
      if (rumor.pubkey === this.pk) return;
      const kn = Number.isInteger(body.n) && body.n > 0 ? body.n : null; // which key of the group this is, by the host's count
      const have = this.entry(body.pub);
      // keys from before I left that group, said no to it, or it was closed: old news, however often a relay hands
      // the wrap to a device of mine that has not read it
      // (not while I am knocking at it again: then its keys are what I asked for)
      const knocking = this.knocks().some((x) => x.pub === body.pub);
      if (!have && !knocking && rumor.created_at <= (Number((this.settings.get('left', {}) || {})[body.pub]) || 0)) return;
      if (have) {
        if (rumor.pubkey !== have.host) return;
        // a key I have is no news, whenever it was handed out: a device that has just signed in is handed the
        // hand-outs of the last month again, newest first, and until 0.34.2 ended up writing with the oldest
        if (body.k === have.k || (have.keys || []).includes(body.k)) return;
        // a key I do not have: the group's new one when it is later than mine, by the host's count where both
        // say it, else by its time; an earlier one is kept for reading what was written under it
        const newer = kn && Number.isInteger(have.kn) ? kn > have.kn : rumor.created_at >= (Number(have.kat) || Number(have.joined) || 0);
        if (!newer) return this.update(body.pub, { keys: [...(have.keys || []), body.k].slice(0, 20) });
        await this.update(body.pub, { k: body.k, keys: [have.k, ...(have.keys || [])].slice(0, 20), kat: rumor.created_at, ...(kn ? { kn } : {}), ...(body.invite ? { invite: String(body.invite) } : {}) });
        this.resettle(body.pub); // a key a removal named may be here now
        return this.emit();
      }
      const knock = this.knocks().find((x) => x.pub === body.pub);
      // the group lives where its keys reached me: the network I knocked on, or the one the invitation came over
      const relays = readHints(new URLSearchParams((Array.isArray(body.relays) ? body.relays : []).map((r) => `r=${encodeURIComponent(r)}`).join('&')));
      const entry = { pub: body.pub, w: body.w, k: body.k, keys: [], host: body.host, name: String(body.name || knock?.name || '').slice(0, NAME), invite: String(body.invite || ''), network: knock?.network || network || this.network, relays: relays.length ? relays : knock?.relays || [], kat: rumor.created_at, ...(kn ? { kn } : {}) };
      if (knock && rumor.pubkey === body.host) {
        // the host answered my knock: I asked, so I am in
        await this.settings.set({ groups: [...this.list(), { ...entry, joined: now() }], knocks: this.knocks().filter((x) => x.pub !== body.pub) });
        await this.resubscribe();
        await this.join(body.pub, knock.myName || this.alias);
        this.emit();
        for (const fn of this.joinedListeners) fn({ pub: body.pub, host: body.host, invite: entry.invite, name: entry.name });
        return;
      }
      // someone put me in without my asking: the host, or a friend who is in it; it waits for my yes
      if (rumor.pubkey !== body.host && !(await this.invitedBy(rumor.pubkey))) return;
      if (this.invites().some((i) => i.type === 'group' && i.pub === body.pub)) return;
      await this.addInvite({ id: randomId(), type: 'group', ...entry, from: rumor.pubkey, at: rumor.created_at });
    } else if (rumor.kind === KINDS.ROOM_INVITE) {
      // a friend wants me in a live room: the secret travels sealed to me, never as a link anyone could pass on
      if (!(await this.invitedBy(rumor.pubkey)) || !/^[A-Za-z0-9_-]{8,}$/.test(String(body.secret || ''))) return;
      if (rumor.created_at < now() - ROOM_INVITE_DAYS * 86_400) return;
      if (this.invites().some((i) => i.type === 'room' && i.secret === body.secret)) return;
      if ((this.settings.get('rooms', []) || []).includes(body.secret)) return; // answered already, on some device of mine
      const relays = readHints(new URLSearchParams((Array.isArray(body.relays) ? body.relays : []).map((r) => `r=${encodeURIComponent(r)}`).join('&')));
      await this.addInvite({ id: randomId(), type: 'room', secret: String(body.secret), name: String(body.name || '').slice(0, NAME), relays, from: rumor.pubkey, at: rumor.created_at });
    }
  }

  async addInvite(invite) {
    await this.settings.set({ invites: [...this.invites(), invite].slice(-MAX_INVITES) });
    if (this.ready) for (const fn of this.inviteListeners) fn(invite);
    this.emit();
  }

  /** A room invitation answered: its secret is remembered, so the wrap read again on another device brings nothing back. */
  roomsWith(secret) {
    return [...new Set([...(this.settings.get('rooms', []) || []), secret])].slice(-MAX_ROOMS);
  }

  /** A group left, closed or declined, by when: keys of it handed out before that are not an invitation any more. */
  leftWith(pub) {
    const all = Object.entries({ ...(this.settings.get('left', {}) || {}), [pub]: now() });
    return Object.fromEntries(all.length > MAX_LEFT ? all.sort((x, y) => y[1] - x[1]).slice(0, MAX_LEFT) : all);
  }

  /** Yes to an invitation: a group is joined (keys kept, me announced); a room's secret is handed back to open it. */
  async acceptInvite(id) {
    const invite = this.invites().find((i) => i.id === id);
    if (!invite) return null;
    await this.settings.set({ invites: this.invites().filter((i) => i.id !== id), ...(invite.type === 'room' ? { rooms: this.roomsWith(invite.secret) } : {}) });
    if (invite.type === 'group') {
      if (!this.entry(invite.pub)) {
        const { id: _id, type: _type, from: _from, at: _at, ...entry } = invite;
        await this.settings.set({ groups: [...this.list(), { ...entry, joined: now() }] });
        await this.resubscribe();
        await this.join(invite.pub, this.alias);
      }
      this.emit();
      return { type: 'group', pub: invite.pub };
    }
    this.emit();
    return { type: 'room', secret: invite.secret, relays: invite.relays || [] };
  }

  async declineInvite(id) {
    const invite = this.invites().find((i) => i.id === id);
    await this.settings.set({
      invites: this.invites().filter((i) => i.id !== id),
      ...(invite?.type === 'room' ? { rooms: this.roomsWith(invite.secret) } : {}),
      ...(invite?.type === 'group' ? { left: this.leftWith(invite.pub) } : {}),
    });
    this.emit();
  }

  /** Friends get a sealed invitation to a live room; they open it from the chat, no link changes hands. */
  async inviteRoom(pks, { secret, name = '', relays = [] }) {
    for (const pk of pks) await this.inbox.sendRumor(pk, KINDS.ROOM_INVITE, { secret, name: String(name || '').slice(0, NAME), relays: relays.slice(0, 3) });
  }

  /** Keys from someone who is not the host count when they are a member of that group as we see it later; for now, a friend. */
  async invitedBy(pk) {
    return Boolean(this.friendCheck?.(pk));
  }

  /**
   * The group's keys to one person, with the invite token so they can pass the link on. Resolves with how they went
   * ({ pq }): a key of a group I host that went in a plain wrap is no longer one only envelopes carried (`kq`, tend).
   */
  async sendKeys(toPk, g) {
    const st = this.state.get(g.pub);
    // `n`: which key this is by the host's count, so a reader tells a new key from an old one handed over late.
    // No copy for my other devices: they have the keys from the account's settings.
    const n = Number.isInteger(g.kn) ? { n: g.kn } : {};
    const sent = await this.inbox.sendRumor(toPk, KINDS.GROUP_KEYS, { pub: g.pub, w: g.w, k: g.k, host: g.host, name: st?.name || g.name || '', invite: g.invite || '', relays: this.relaysOf(g), ...n }, { self: false });
    const now_ = this.entry(g.pub);
    if (!sent?.pq && now_?.host === this.pk && now_.k === g.k && now_.kq) await this.update(g.pub, { kq: null });
    return sent;
  }

  // ---- actions ----

  /** Make a group: its keys, its info, me as the first member. Resolves with its pubkey. */
  async create(name, { myName, open = false } = {}) {
    const w = newKey();
    const k = newKey();
    // kq: the present key has gone to nobody yet in a plain wrap (see tend)
    const g = { pub: getPublicKey(hexToBytes(w)), w, k, keys: [], host: this.pk, name: String(name).trim().slice(0, NAME), invite: randomId(), open, joined: now(), network: this.network, out: {}, outAt: 0, kn: 1, bound: true, kq: kqOf(k) };
    await this.settings.set({ groups: [...this.list(), g] });
    this.state.set(g.pub, { ...this.freshState(g), open });
    await this.publishInfo(g, { name: g.name, open });
    await this.resubscribe();
    await this.join(g.pub, myName);
    return g.pub;
  }

  /** From a link: ask the host to let me in; remembered until they answer. */
  async knock({ pub, host, invite, name, myName, relays = [] }) {
    if (this.entry(pub)) return;
    const me = String(myName || this.alias || '').slice(0, NAME);
    // the link's hints are where the group lives, and where its host reads: the knock goes there too
    if (relays.length && hintsAllowed(this.network)) this.inbox.peers?.learnRelays?.(host, this.network, relays);
    // the knock goes out first and is remembered once a relay has it: "waiting" is said of a knock that was sent (the
    // host's post-quantum key is looked up before it can be sealed, which takes a moment a person may not stay for)
    await this.inbox.sendRumor(host, KINDS.GROUP_KNOCK, { pub, invite, name: me });
    await this.settings.set({ knocks: [...this.knocks().filter((x) => x.pub !== pub), { pub, host, invite, name: String(name || '').slice(0, NAME), myName: me, at: now(), network: this.network, relays }] });
    this.emit();
  }

  async forgetKnock(pub) {
    await this.settings.set({ knocks: this.knocks().filter((x) => x.pub !== pub) });
    this.emit();
  }

  /** The host lets someone in: they get the keys; they announce themselves when the keys arrive. `at`: the knock's second. */
  async admit(pub, pk, at = null) {
    const g = this.entry(pub);
    if (!g || g.host !== this.pk) throw new Error('only the host admits');
    await this.sendKeys(pk, g);
    await this.answer(pub, pk, at);
  }

  /** The host says no: the knock is gone on every device of theirs, also after a reload; a later knock asks again. */
  decline(pub, pk) {
    return this.answer(pub, pk);
  }

  /** A knock answered, yes or no: off the list of those waiting, and remembered so it does not come back. */
  async answer(pub, pk, at = null) {
    const all = this.waiting();
    const asked = all.find((r) => r.pub === pub && r.pk === pk);
    const when = at ?? asked?.at;
    await this.settings.set({
      requests: all.filter((r) => r !== asked),
      ...(when ? { answered: [...this.answered(), `${pub}:${pk}:${when}`].slice(-MAX_ANSWERED) } : {}),
    });
    this.emit();
  }

  /** Knocks the host let in or said no to, as `<group>:<person>:<the knock's second>`. */
  answered() {
    return this.settings.get('answered', []) || [];
  }

  /** Everyone at the door of the groups I host: { pub, group, pk, name, at }. */
  allRequests() {
    return this.list()
      .filter((g) => g.host === this.pk)
      .flatMap((g) => this.requests(g.pub).map((r) => ({ ...r, pub: g.pub, group: this.state.get(g.pub)?.name || g.name || '' })));
  }

  /** A member brings friends in directly: they get the keys from me and need not knock. */
  async invite(pub, pks) {
    const g = this.entry(pub);
    if (!g) throw new Error('not in this group');
    for (const pk of pks) await this.sendKeys(pk, g);
  }

  async join(pub, myName) {
    const g = this.entry(pub);
    if (!g) throw new Error('not in this group');
    await this.publish(g, KINDS.GROUP_JOIN, JSON.stringify({ name: String(myName || this.alias || '').slice(0, NAME) }));
  }

  /** Say something in the group; `reply`: the id of the message it answers. With the group's timer on, it goes then. */
  async say(pub, text, { reply = '' } = {}) {
    const g = this.entry(pub);
    const content = String(text || '')
      .trim()
      .slice(0, TEXT);
    if (!g || !content) return null;
    if (this.state.get(pub)?.closed) throw new Error('closed');
    const ms = Date.now();
    return this.publish(g, KINDS.GROUP_MESSAGE, content, { tags: [['ms', String(ms % 1000)], ...(isHex64(reply) ? [['e', reply]] : [])], expires: this.expiresFor(pub) });
  }

  /** Send a file uploaded with shared/files.js (uploadFile) to the group. */
  async sayFile(pub, file, { reply = '' } = {}) {
    const g = this.entry(pub);
    const f = cleanFile(file);
    if (!g || !f) return null;
    if (this.state.get(pub)?.closed) throw new Error('closed');
    const ms = Date.now();
    return this.publish(g, KINDS.GROUP_MESSAGE, f.url, {
      tags: [['ms', String(ms % 1000)], ...(isHex64(reply) ? [['e', reply]] : []), ...fileTags(f)],
      expires: this.expiresFor(pub),
    });
  }

  expiresFor(pub) {
    const seconds = this.timerOf(pub);
    return seconds ? now() + seconds : 0;
  }

  /** The host makes the group's messages disappear after `seconds` (0: they stay). */
  async setTimer(pub, seconds) {
    const g = this.entry(pub);
    if (!g || g.host !== this.pk) throw new Error('only the host');
    const st = this.state.get(pub);
    await this.publishInfo(g, { name: st?.name || g.name, open: Boolean(st?.open), expire: cleanTimer(seconds) });
  }

  /** One step of a call in the group (see DirectMessages.call): the whole group rings; anyone joins. */
  async call(pub, { id, at, ms = 0, caller, video = false, secret = '', duration = 0, expires = null }, action) {
    const g = this.entry(pub);
    if (!g) throw new Error('not in this group');
    const body = { id, at, ms, caller, video: Boolean(video), action, ...(action === 'ring' ? { secret } : {}), ...(action === 'end' ? { duration } : {}) };
    return this.publish(g, KINDS.GROUP_MESSAGE, JSON.stringify(body), { inner: KINDS.CHAT_CALL, expires: (expires ?? this.expiresFor(pub)) || 0 });
  }

  // ---- changes to a message (shared/chatlog.js), inside a message to the relays; each goes when the message does ----

  react(pub, message, emoji) {
    return this.change(pub, message, KINDS.REACTION, emoji, [['k', String(KINDS.GROUP_MESSAGE)]]);
  }

  async unreact(pub, message) {
    const mine = myReactions(await this.net.db.changes(pub), message.id, this.pk);
    if (!mine.length) return null;
    return this.change(pub, message, KINDS.DELETION, '', [['k', String(KINDS.REACTION)]], mine);
  }

  edit(pub, message, text) {
    const content = String(text || '')
      .trim()
      .slice(0, TEXT);
    if (!content || message.from !== this.pk || message.file) return null;
    return this.change(pub, message, KINDS.CHAT_EDIT, content);
  }

  remove(pub, message) {
    if (message.from !== this.pk) return null;
    return this.change(pub, message, KINDS.DELETION, '', [['k', String(KINDS.GROUP_MESSAGE)]]);
  }

  pin(pub, message, on = true) {
    return this.change(pub, message, KINDS.CHAT_PIN, on ? 'pin' : 'unpin');
  }

  /** `targets`: what the change names (the message, or for taking a reaction back, my reactions). */
  change(pub, message, kind, content, extra = [], targets = [message.id]) {
    const g = this.entry(pub);
    if (!g) throw new Error('not in this group');
    if (this.state.get(pub)?.closed) throw new Error('closed');
    const ms = Date.now();
    return this.publish(g, KINDS.GROUP_MESSAGE, content, {
      inner: kind,
      tags: [...targets.map((id) => ['e', id]), ['ms', String(ms % 1000)], ...extra],
      expires: message.expires || 0,
    });
  }

  /** Leave: tell the group, forget it here and on my other devices. The host re-keys. */
  async leave(pub) {
    const g = this.entry(pub);
    if (!g) return;
    await this.publish(g, KINDS.GROUP_LEAVE, '{}').catch(() => {});
    await this.gone(pub, 'left');
  }

  /** The host puts someone out: everyone marks them gone, their device drops the group, and the rest get a new read key. */
  async kick(pub, pk) {
    const g = this.entry(pub);
    if (!g || g.host !== this.pk) throw new Error('only the host removes');
    // the key that follows is made first, and the removal names it: a join after this counts only with that key or a
    // newer one, which the person removed is never given
    const next = this.nextKey(g);
    const after = keyId(hexToBytes(next));
    const inner = await this.publish(g, KINDS.GROUP_KICK, JSON.stringify({ pk, after }));
    const st = this.state.get(pub);
    st?.gone.set(pk, Math.max(st.gone.get(pk) ?? -1, inner.created_at)); // the new key comes after this removal, and says so
    st?.fences.set(pk, { at: inner.created_at, after });
    if (st) this.settle(g, st, pk);
    const made = this.tending.then(() => this.rekey(pub, next));
    this.tending = made.catch(() => {}); // the line of keys goes on whatever became of this one
    await made;
  }

  /** A group of mine may need a new key (someone left, a removal, a page start): looked at a moment later, once. */
  tendSoon(pub) {
    if (this.stopped) return;
    this.tendFor.add(pub);
    if (this.tendTimer) clearTimeout(this.tendTimer);
    this.tendTimer = setTimeout(() => {
      this.tendTimer = null;
      const pubs = [...this.tendFor];
      this.tendFor.clear();
      for (const p of pubs) this.tending = this.tending.then(() => this.tend(p)).catch(() => {});
    }, TEND_AFTER);
    this.tendTimer.unref?.();
  }

  /**
   * The host's look at a group: has someone gone whose leaving the present key did not come after? Then the others
   * get a new one. Not before this device knows what the account and the relays know: the entry's `out` is the
   * account's (settings heard), the members are the relays' (caught up). A device of the host's that has just
   * signed in is handed every leave there ever was, newest first and before the joins; until 0.34.2 it made a new
   * key for each, gave it to whoever it knew of at that moment (often nobody), and the members could no longer
   * read their host.
   */
  async tend(pub) {
    const g = this.entry(pub);
    if (this.stopped || !g || g.host !== this.pk || !this.state.has(pub)) return;
    if (!this.heard) return void this.settings.heard.then(() => this.tendSoon(pub));
    const caught = this.caught.get(g.network || 'hub');
    if (!caught) return;
    if (!caught.heard) return void caught.promise.then(() => this.tendSoon(pub));
    await this.queue; // what is being handled this moment
    if (this.uncovered(pub).length) await this.rekey(pub);
    // a group of mine from before 0.35: its info is said once more, naming the group, and from then on an info or a
    // removal that names no group is no word of mine (a member could copy one over from another group of mine)
    const now_ = this.entry(pub);
    if (now_ && !now_.bound) {
      const st = this.state.get(pub);
      await this.publishInfo(now_, { name: st?.name || now_.name, open: Boolean(st?.open) });
      await this.update(pub, { bound: true });
    }
    await this.sealKey(pub);
  }

  /**
   * A key that went out in a plain wrap (every group's before 0.33, and one handed since to someone who had no
   * post-quantum key) is as exposed as that wrap: once every member has a key, the others get a new one, sealed in
   * envelopes, once. Not more than once a day for a group, so a hand-out that falls back to a plain wrap again (a key
   * not found in time) does not turn into a key a minute. `kq` names the present key when no plain wrap carried it.
   */
  async sealKey(pub) {
    const g = this.entry(pub);
    const pq = this.inbox?.pq;
    if (!g || g.host !== this.pk || !pq || g.kq === kqOf(g.k) || this.state.get(pub)?.closed) return;
    if (now() - (Number(g.kqTry) || 0) < SEAL_AGAIN) return;
    const others = this.members(pub).filter((m) => !m.me);
    if (!others.length) return;
    for (const m of others) if (!(await pq.keyOf(m.pk).catch(() => null))) return; // someone without a key: later
    await this.update(pub, { kqTry: now() });
    await this.rekey(pub);
  }

  /** Whose leaving the present key is known to have come after: everyone gone by `outAt`, and those in `out`, each by when. */
  coveredAt(g, st, pk) {
    // a group from before 0.34.2 has neither: its last info is the mark (a new key always ended with one)
    const floor = Number(g.outAt ?? st?.infoAt ?? 0) || 0;
    return Math.max(floor, Number((g.out || {})[pk.slice(0, 16)]) || 0);
  }

  /** The people gone from a group of mine after its present key was made: [[pk, when]]. */
  uncovered(pub) {
    const g = this.entry(pub);
    const st = this.state.get(pub);
    if (!g || !st || st.closed) return [];
    return [...st.gone].filter(([pk, at]) => pk !== this.pk && at > this.coveredAt(g, st, pk));
  }

  /** The read key after `g.k`: from the second secret and the key before, so every device of the host's makes the same; random without the secret. */
  nextKey(g) {
    return this.root ? bytesToHex(rootKey(this.root, `group/v1/${g.pub}/${keyId(hexToBytes(g.k))}`)) : newKey();
  }

  /** A fresh read key for everyone still in: sealed to each, then the info under the new key so a stale reader notices. */
  async rekey(pub, nextK = null) {
    const g = this.entry(pub);
    if (!g || g.host !== this.pk) return;
    const st = this.state.get(pub);
    // what this key comes after: everyone gone so far, by when; beyond MAX_OUT people the oldest become a time
    let outAt = Number(g.outAt ?? st?.infoAt ?? 0) || 0;
    const out = { ...(g.out || {}) };
    for (const [pk, at] of st?.gone || []) if (pk !== this.pk) out[pk.slice(0, 16)] = Math.max(Number(out[pk.slice(0, 16)]) || 0, at);
    const byTime = Object.entries(out).sort((a, b) => a[1] - b[1]);
    while (byTime.length > MAX_OUT) outAt = Math.max(outAt, byTime.shift()[1]);
    // the key's number: one more than the last (a group from before 0.34.2 starts counting at the keys it has kept)
    const kn = Math.max(Number(g.kn) || 0, (g.keys || []).length + 1) + 1;
    const next = { ...g, k: nextK || this.nextKey(g), keys: [g.k, ...(g.keys || [])].slice(0, 20), out: Object.fromEntries(byTime.filter(([, at]) => at > outAt)), outAt, kn };
    await this.update(pub, { k: next.k, keys: next.keys, out: next.out, outAt: next.outAt, kn, kq: null });
    this.resettle(pub);
    let sealed = true; // every hand-out of the new key in an envelope
    for (const m of this.members(pub)) if (!m.me) sealed = Boolean((await this.sendKeys(m.pk, next).catch(() => null))?.pq) && sealed;
    if (sealed && this.entry(pub)?.k === next.k) await this.update(pub, { kq: kqOf(next.k) });
    await this.publishInfo(next, { name: st?.name || g.name, open: Boolean(st?.open) });
  }

  /** The host's door policy: anyone with the link walks in, or every knock waits for the host. */
  async setOpen(pub, open) {
    const g = this.entry(pub);
    if (!g || g.host !== this.pk) throw new Error('only the host');
    const st = this.state.get(pub);
    if (st) st.open = Boolean(open);
    await this.publishInfo(g, { name: st?.name || g.name, open: Boolean(open) });
    this.emit();
  }

  /** A new invite token: links given out before stop opening the door. Members get the new one with the next keys. */
  async resetInvite(pub) {
    if (!this.isHost(pub)) throw new Error('only the host');
    await this.update(pub, { invite: randomId() });
    this.emit();
  }

  /** The host closes the group: every member's device drops it. */
  async close(pub) {
    const g = this.entry(pub);
    if (!g || g.host !== this.pk) throw new Error('only the host closes a group');
    const st = this.state.get(pub);
    await this.publishInfo(g, { name: st?.name || g.name, closed: true });
    await this.gone(pub, 'closed');
  }

  async rename(pub, name) {
    const g = this.entry(pub);
    if (!g || g.host !== this.pk) throw new Error('only the host renames a group');
    const st = this.state.get(pub);
    await this.publishInfo(g, { name, open: Boolean(st?.open) });
  }

  async gone(pub, why) {
    const name = this.state.get(pub)?.name || this.entry(pub)?.name || '';
    this.state.delete(pub);
    await this.settings.set({ groups: this.list().filter((g) => g.pub !== pub), left: this.leftWith(pub) });
    await this.net.db.removeConversation(pub);
    await this.net.db.removeByAuthor(pub).catch(() => {});
    whole(this.net.sync).unwatch?.(pub);
    for (const fn of this.goneListeners) fn({ pub, name, why });
    this.emit();
  }

  update(pub, patch) {
    return this.settings.set({ groups: this.list().map((g) => (g.pub === pub ? { ...g, ...patch } : g)) });
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Every message from someone else that arrives while the page is open, with `groupName`. */
  onMessage(fn) {
    this.messageListeners.add(fn);
    return () => this.messageListeners.delete(fn);
  }

  /** An invitation that just arrived (a group or a room), while the page is open. */
  onInvite(fn) {
    this.inviteListeners.add(fn);
    return () => this.inviteListeners.delete(fn);
  }

  /** The host of a group I knocked at let me in, while the page is open: { pub, host, invite, name }. */
  onJoined(fn) {
    this.joinedListeners.add(fn);
    return () => this.joinedListeners.delete(fn);
  }

  /** A group left, closed by its host, or that put me out: { pub, name, why: 'left' | 'closed' | 'removed' }. */
  onGone(fn) {
    this.goneListeners.add(fn);
    return () => this.goneListeners.delete(fn);
  }

  emit() {
    for (const fn of this.listeners) fn();
  }
}

function parse(json) {
  try {
    return JSON.parse(json || '{}') || {};
  } catch {
    return {};
  }
}

