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
// Where it lives (0.38): a group keeps its id (`pub`, its first address: in links, pins and the store), and moves
// whenever someone goes. Until then the one who went still held the group's own secret: they could post messages
// dated before their removal, which every device took as said in time, and fill the address everyone was reading.
// Now the host makes a new secret with every new read key, so the group has a new address (`at`) only those still in
// know. The first word there is the host's (GROUP_MOVE): who is in, and the ids of the old address's events that are
// real. Of an address the group has left, a device reads what that list names, by id, and nothing else: it does not
// ask for the address again, a new device fetches the history by the list, and a message of someone gone that is not
// on it is dropped. What a member had written that the host had not received yet (they were offline) their own device
// says again at the new address (lookBack). The host hands the keys to everyone in (`due`, kept until done), then
// says at the old address that the group moved, and nothing more; a member's device that sees this, or a removal,
// without having been handed keys asks the host for them. Someone removed is not let in by an open door again, only
// by the host. Who comes and goes, and what the host says of the group, names the address it is said at (`at`, beside
// `h`): a member cannot copy an old join or an old word of the host's from one address to the next.
//
// Whoever has gone still holds the old address's secret and can have the relays delete what lies there. So a device
// of the host's looks once a day whether it is still there, and says what is not once more where the group is now
// (GROUP_PAST: the members' own signed messages, many in one event), where they cannot reach it (mend, 0.38.1).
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
import { randomId, readJson, store } from './util.js';

export const GROUP_KINDS = [KINDS.GROUP_INFO, KINDS.GROUP_MESSAGE, KINDS.GROUP_JOIN, KINDS.GROUP_LEAVE, KINDS.GROUP_KICK, KINDS.GROUP_MOVE, KINDS.GROUP_PAST];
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
const LIST_CHUNK = 400; // ids of real events in one GROUP_MOVE (relays take events of 64 KB at least)
const ROSTER_CHUNK = 150; // people in one GROUP_MOVE
const MAX_LISTED = 8000; // real events of an old address the host vouches for, the newest
const MAX_PAST = 20; // addresses a group has left that a device still knows, like the read keys it keeps
const MAX_AWAITED = 50; // people let in whose joining has not been seen yet
const MAX_CARRIED = 200; // messages of mine said again after a move
const FETCH_CHUNK = 200; // events asked for by id at once
const FETCH_TRIES = 10; // pages on which a device asks for old events its relays do not have
const LOOK_BACK_AFTER = 400; // ms the host's word on a move has to be quiet before the old address is gone through
const MAX_HELD = 200; // messages kept back until their writer is seen to be in
const DROP_WITHIN = 600; // seconds before a move from which on what someone gone said here counts only when the host vouches for it
const ASK_AFTER = 5000; // ms a member waits for the keys after seeing that the group moved, before asking the host
const ASK_AGAIN = 6 * 3600; // seconds between two such questions
const MEND_AGAIN = 86_400; // seconds between two looks of a host's device at whether the relays still have an old address's events
const MEND_ASK = 80; // of those events asked for in one look: the host's words and the newest first, then any
const MEND_SIZE = 32_000; // characters of messages in one GROUP_PAST
const MEND_MOST = 40; // GROUP_PAST events in one look; the rest on another day
const MAX_CARRIED_IN = 500; // messages taken out of one GROUP_PAST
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
/** The address a secret signs for. */
const addressFor = (w) => getPublicKey(hexToBytes(w));
/** Where a group's events are now: its id is its first address, and it has another since someone went. */
export const addrOf = (g) => g.at || g.pub;
/** Events in the order they are read again: the host's words, then who came and went, then what was said. */
const rank = (ev) => (ev.kind === KINDS.GROUP_MOVE || ev.kind === KINDS.GROUP_INFO ? 0 : ev.kind === KINDS.GROUP_MESSAGE ? 2 : 1);
const inOrder = (events) => [...events].sort((a, b) => rank(a) - rank(b) || a.created_at - b.created_at);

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
    this.backFor = new Set(); // groups whose old address is to be gone through (lookBack)
    this.backing = Promise.resolve();
    this.backKey = `groups.past.${this.pk.slice(0, 16)}`; // per old address: gone through, and how often its events were asked for
    this.askedKey = `groups.asked.${this.pk.slice(0, 16)}`; // per old address: when I asked the host for the new keys
    this.mendKey = `groups.mend.${this.pk.slice(0, 16)}`; // per group of mine: when its old addresses were looked at, and the address by which all of it had been said again
    this.askAfter = ASK_AFTER;
    this.state = new Map(); // pub -> { at, name, host, closed, open, infoAt, members: Map(pk -> { name, since, left }) }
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
    if (this.backTimer) clearTimeout(this.backTimer);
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
   * once the group has moved: at (where it is now, the address of `w`) and past (where it was, newest first);
   * on the host's side out and outAt (whose leaving it came after: { <16 hex of a person>: when }, and a time by
   * which everyone gone is counted), due (who is still to be handed the present keys), was (the address just left,
   * until it says so), let (people let in who have not come yet) and barred ({ <16 hex of a person put out>: when }).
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

  /** The group whose events are, or were, at this address: the one that lives there first. */
  entryAt(address) {
    const all = this.list();
    return all.find((g) => addrOf(g) === address) || all.find((g) => g.pub === address || (g.past || []).includes(address)) || null;
  }

  /** Is this address another group's of mine, now or before? No host can say that their group lives there. */
  taken(address, pub) {
    return this.list().some((g) => g.pub !== pub && (addrOf(g) === address || g.pub === address || (g.past || []).includes(address)));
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
    // whom the host put out is in again on the host's yes alone, whatever joining of theirs a friend in the group posts
    const barred = this.isHost(pub) ? this.entry(pub)?.barred || {} : {};
    return [...st.members.entries()]
      .filter(([pk, m]) => !m.left && !barred[pk.slice(0, 16)])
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
    return GROUP_KINDS.includes(ev.kind) && Boolean(this.entryAt(ev.pubkey));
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
      const had = this.state.get(g.pub);
      if (had?.at === addrOf(g)) continue; // else the page has just started, or the group has moved since
      this.state.set(g.pub, this.freshState(g, had));
      // what the store holds, seen before or not: the members and the rest are this page's to rebuild. Who is in comes
      // first (whoever holds the group's secret chooses the outer events' times, and so the order by time). The
      // addresses it has left come after, the last one first: the host's list for each is at the one after it
      for (const address of [addrOf(g), ...(g.past || []).filter((a) => a !== addrOf(g))])
        for (const ev of inOrder(await db.query([{ kinds: GROUP_KINDS, authors: [address] }], g.network || 'hub'))) await this.handle(ev, { replay: true }).catch(() => {}); // one event that cannot be handled keeps no other from being
    }
    // one subscription per network: a group's events are asked for, and healed, on its own network alone
    const byNetwork = new Map();
    for (const g of groups) {
      const n = g.network || 'hub';
      if (!byNetwork.has(n)) byNetwork.set(n, []);
      byNetwork.get(n).push(addrOf(g)); // where it is now, never where it was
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
      if (guests.length) this.subs.push(pool.subscribeAt(guests, [{ kinds: GROUP_KINDS, authors: [addrOf(g)] }], { onevent: (ev) => db.put(ev, g.network || 'hub') }));
    }
    for (const g of groups) for (const a of g.past || []) if (a !== addrOf(g)) sync.unwatch?.(a); // healing reads all there is at an address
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

  /**
   * A group's state as a page starts it, or as the group arrives at a new address: from its entry, which keeps the
   * host's last info. `had`: the state at the address before, whose members are shown until the host's word is here.
   */
  freshState(g, had = null) {
    const info = g.info && typeof g.info === 'object' ? g.info : {};
    const at = addrOf(g);
    const known = new Map([...(had?.members || [])].filter(([, m]) => !m.left).map(([pk, m]) => [pk, { ...m }]));
    return {
      at,
      name: g.name || '',
      host: g.host,
      closed: false,
      open: Boolean(info.open),
      expire: cleanTimer(info.expire),
      infoAt: (info.a || g.pub) === at ? Number(info.at) || 0 : 0, // an info at another address says nothing about this one's
      rostered: at === g.pub, // who is in: from the joins alone at the first address, at a later one from the host's word on the move
      names: new Map(had?.names || []), // pk -> the name they went by, also of those who have gone
      words: new Set(), // ids of the host's words on a move, in `good` too
      held: [], // messages here from someone not seen to be in (their joining may be on its way)
      good: new Set(), // ids of this address's events that counted: what the host vouches for when the group moves on
      inners: new Set(), // ids of what was said here
      listed: new Set(), // ids the host vouches for, of addresses the group has left
      lists: new Map(), // `<address>:<batch>` -> { from, n, got, ids }: the host's lists, whole once got has all n parts
      members: known, // pk -> { name, since, left }: drawn from joins and fences (settle)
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
    if (inside && st.held.some((x) => x.pk === pk)) {
      const theirs = st.held.filter((x) => x.pk === pk);
      st.held = st.held.filter((x) => x.pk !== pk);
      for (const x of theirs) this.receive(x.ev);
    }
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
    const g = this.entryAt(ev.pubkey);
    const st = g && this.state.get(g.pub);
    if (!g || !st) return;
    const pub = g.pub;
    // at an address the group has left, only what the host vouches for counts (not marked seen: the list may come later)
    const here = ev.pubkey === st.at;
    if (!here && !st.listed.has(ev.id)) return;
    if (this.tendFor.has(pub)) this.tendSoon(pub); // the look for a new key waits until the group is quiet
    const exp = expiryOf(ev); // a disappearing message: gone when it says, whatever the relay still holds
    if (exp && exp <= now()) return this.markSeen(ev.id);
    const opened = await this.unseal(g, ev.content);
    // a key from before my time, or one still to come: not marked seen, the key may arrive after the event
    if (!opened && (!here || ev.kind === KINDS.GROUP_PAST)) return;
    const inner = opened?.inner;
    // inside a message's seal, the member's event: a message, or a change to one (a reaction, an edit, a pin, a deletion)
    const kindOk = inner && (inner.kind === ev.kind || (ev.kind === KINDS.GROUP_MESSAGE && (CHANGE_KINDS.includes(inner.kind) || inner.kind === KINDS.CHAT_CALL)));
    if (!kindOk || !isHex64(inner.pubkey) || !verifyEvent(inner)) return this.markSeen(ev.id);
    // dated far ahead: it waits for its time (not marked seen: a later page takes it then)
    if (inner.created_at > now() + AHEAD) return;
    // the group the member's event was made for: one copied from another group is no event of this one; once the host
    // has been seen to name the group, an info or a removal that names none is not taken either
    const named = inner.tags.find((t) => t[0] === 'h')?.[1];
    if (named !== undefined && named !== pub) return this.markSeen(ev.id);
    // where it was said: only what someone wrote is said again at the next address (sayAgain), by the writer
    const place = inner.tags.find((t) => t[0] === 'at')?.[1] ?? pub;
    if (ev.kind !== KINDS.GROUP_MESSAGE && place !== ev.pubkey) return this.markSeen(ev.id);
    const hostOnly = ev.kind === KINDS.GROUP_INFO || ev.kind === KINDS.GROUP_KICK || ev.kind === KINDS.GROUP_MOVE || ev.kind === KINDS.GROUP_PAST;
    if (hostOnly && named === undefined && (g.bound || g.at)) return this.markSeen(ev.id);
    if (hostOnly && named !== undefined && inner.pubkey === g.host && !g.bound) this.update(pub, { bound: true }).catch(() => {});
    // of an address left behind: what was said there, and the names people went by; who is in is the present one's to say
    if (!here && ev.kind !== KINDS.GROUP_MESSAGE) {
      if (ev.kind === KINDS.GROUP_JOIN && !st.names.has(inner.pubkey)) st.names.set(inner.pubkey, String(parse(inner.content).name || '').slice(0, NAME));
      if (ev.kind === KINDS.GROUP_MOVE && inner.pubkey === g.host) this.moved(g, st, opened.kid, parse(inner.content), false, inner.created_at);
      if (ev.kind === KINDS.GROUP_PAST && inner.pubkey === g.host) await this.carried(g, st, ev.id, parse(inner.content), here);
      return this.markSeen(ev.id);
    }
    // what others say waits until the relays have answered about the group: who is in comes first (a removal the relay
    // hands over after a removed person's message must still hold for that message). What my own key wrote counts at
    // once: a group made, or written to, without a relay shows it (the first form held every message, and an offline
    // device never showed its own: the chat suite's offline step)
    if (here && !replay && ev.kind === KINDS.GROUP_MESSAGE && inner.pubkey !== this.pk) {
      const caught = this.caught.get(g.network || 'hub');
      if (caught && !caught.heard) {
        caught.promise.then(() => this.receive(ev));
        return;
      }
    }
    const body = parse(inner.content);
    const nameNow = st.members.get(inner.pubkey)?.name || st.names.get(inner.pubkey) || '';
    if (ev.kind === KINDS.GROUP_MESSAGE) {
      // said after they left or were removed (at an old address the host has judged that already)
      if (here && !this.speaks(st, inner.pubkey, inner.created_at)) return this.markSeen(ev.id);
      // since the group has moved, everyone in it is on the host's word or has joined here: a member posting for
      // someone gone changes nothing (kept back, not marked seen: a new member's joining may still be on its way)
      if (here && st.at !== pub && inner.pubkey !== this.pk && !st.members.has(inner.pubkey)) {
        if (!st.held.some((x) => x.ev.id === ev.id)) st.held = [...st.held, { pk: inner.pubkey, ev }].slice(-MAX_HELD);
        return;
      }
      if (here) {
        st.good.add(ev.id);
        st.inners.add(inner.id);
      }
    }
    if (ev.kind === KINDS.GROUP_MOVE) {
      if (inner.pubkey !== g.host) return this.markSeen(ev.id);
      st.good.add(ev.id);
      st.words.add(ev.id);
      this.moved(g, st, opened.kid, body, true, inner.created_at);
    } else if (ev.kind === KINDS.GROUP_INFO) {
      if (inner.pubkey !== g.host || (st.infoAt || 0) > inner.created_at) return this.markSeen(ev.id);
      st.infoAt = inner.created_at;
      st.name = String(body.name || '').slice(0, NAME);
      st.closed = Boolean(body.closed);
      st.open = Boolean(body.open);
      // the timer: a line in the group says when the host changed it
      const expire = cleanTimer(body.expire);
      if (expire !== (st.expire || 0) && !(await this.net.db.hasMessage(inner.id)))
        await this.net.db.putMessage({ id: inner.id, conv: pub, group: true, from: inner.pubkey, name: nameNow, at: inner.created_at, t: inner.created_at * 1000, seq: Date.now(), text: '', system: 'timer', timer: expire, wrap: ev.id });
      st.expire = expire;
      // kept in the entry: an older info put back on the relays (whoever holds the group's secret can) changes nothing
      if ((g.info?.a || g.pub) !== st.at || (Number(g.info?.at) || 0) < inner.created_at) this.update(pub, { info: { at: inner.created_at, open: st.open, expire, a: st.at } }).catch(() => {});
      if (st.name && st.name !== g.name) this.update(pub, { name: st.name }).catch(() => {});
      if (st.closed) await this.gone(pub, 'closed');
      else if (body.moved) this.askSoon(pub); // the group is somewhere else now, and this device has not been told where
    } else if (ev.kind === KINDS.GROUP_JOIN) {
      // a person's best join: the one that opened with the newest key (a removed person has only old ones), the later
      // of two with one key; whether it lets them in is settled against their removals and leaves, in any order
      const had = st.joins.get(inner.pubkey);
      st.good.add(ev.id);
      st.names.set(inner.pubkey, String(body.name || '').slice(0, NAME));
      if (this.isHost(pub) && (g.let || []).includes(inner.pubkey)) this.update(pub, { let: g.let.filter((pk) => pk !== inner.pubkey) }).catch(() => {});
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
      if (this.isHost(pub) && inner.pubkey !== this.pk) this.tendSoon(pub);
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
        if (!old) await this.gone(pub, 'removed');
      }
      else if (after && !this.isHost(pub) && this.keyAge(g, after) === Infinity) this.askSoon(pub, after); // new keys are on their way to me; if they get lost, I ask
      else if (this.isHost(pub)) this.tendSoon(pub); // a removal whose new key never went out (the page went away in between)
    } else if (ev.kind === KINDS.GROUP_PAST) {
      if (inner.pubkey !== g.host) return this.markSeen(ev.id);
      st.good.add(ev.id);
      await this.carried(g, st, ev.id, body, here);
    } else if (ev.kind === KINDS.GROUP_MESSAGE && inner.kind === KINDS.CHAT_CALL) {
      // a call in the group: its line; ringing only for what happens while the page is open
      if (this.isBlocked(inner.pubkey)) return this.markSeen(ev.id);
      const line = callLine(parse(inner.content), { conv: pub, from: inner.pubkey, group: true, expires: exp });
      if (line) {
        const merged = await this.net.db.putCall(line);
        if (!replay) this.inbox.callArrived?.(merged);
      }
    } else if (ev.kind === KINDS.GROUP_MESSAGE) await this.said(pub, st, inner, { wrap: ev.id, name: nameNow, exp });
    this.markSeen(ev.id);
    this.emit();
  }

  /** What a member said, into the store: a message, or a change to one. `wrap`: the event it came in; `exp`: when it goes. */
  async said(pub, st, inner, { wrap, name, exp = 0 }) {
    if (this.isBlocked(inner.pubkey)) return;
    const ms = Math.min(999, Math.max(0, Number(inner.tags.find((x) => x[0] === 'ms')?.[1]) || 0));
    if (inner.kind !== KINDS.GROUP_MESSAGE) {
      const change = changeOf(inner, { conv: pub, from: inner.pubkey, t: inner.created_at * 1000 + ms });
      if (change) await this.net.db.putChange({ ...change, seq: Date.now(), ...(exp ? { expires: exp } : {}) });
      return;
    }
    const reply = replyOf(inner);
    // a file: NIP-17's file tags on the inner event, its URL as the content (shared/files.js)
    const file = inner.tags.some((x) => x[0] === 'decryption-key') ? fileFromRumor(inner) : null;
    const message = {
      id: inner.id,
      conv: pub,
      group: true,
      ...(file ? { file } : {}),
      from: inner.pubkey,
      name,
      at: inner.created_at,
      t: inner.created_at * 1000 + ms,
      seq: Date.now(),
      text: file ? '' : String(inner.content || '').slice(0, TEXT),
      ...(reply ? { reply } : {}),
      ...(exp ? { expires: exp } : {}),
      wrap,
    };
    if (await this.net.db.hasMessage(message.id)) return;
    await this.net.db.putMessage(message);
    // announced when it is news: not what a relay hands a device that has just joined or signed in
    if (this.ready && inner.pubkey !== this.pk && isNews(message.at)) for (const fn of this.messageListeners) fn({ ...message, groupName: st.name });
  }

  /**
   * What the host says once more of an address the group has left (GROUP_PAST): messages and changes as their writers
   * signed them. The host vouches that they were said in time, as its list does; it cannot say anything for anyone.
   */
  async carried(g, st, wrap, body, here) {
    const names = body.names && typeof body.names === 'object' ? body.names : {};
    for (const inner of (Array.isArray(body.events) ? body.events : []).slice(0, MAX_CARRIED_IN)) {
      if (!inner || !isHex64(inner.id) || !isHex64(inner.pubkey) || !(inner.kind === KINDS.GROUP_MESSAGE || CHANGE_KINDS.includes(inner.kind))) continue;
      if (!st.names.has(inner.pubkey) && names[inner.pubkey]) st.names.set(inner.pubkey, String(names[inner.pubkey]).slice(0, NAME));
      // most of the time this device has it: what the store holds is asked for, not what was seen once
      if (!(await (inner.kind === KINDS.GROUP_MESSAGE ? this.net.db.hasMessage(inner.id) : this.net.db.hasChange(g.pub, inner.id)))) {
        if (!verifyEvent(inner) || inner.created_at > now() + AHEAD || expiryOf(inner)) continue;
        if ((inner.tags.find((t) => t[0] === 'h')?.[1] ?? g.pub) !== g.pub) continue;
        await this.said(g.pub, st, inner, { wrap, name: st.members.get(inner.pubkey)?.name || st.names.get(inner.pubkey) || '' });
      }
      if (here) st.inners.add(inner.id);
    }
  }

  /**
   * The host's word on a move: who is in (`here`: said at the group's present address), and which events of the address
   * before are real. `kid`: the key it opened with.
   */
  moved(g, st, kid, body, here, when) {
    if (here && Array.isArray(body.members)) {
      if (!st.rostered) {
        st.rostered = true;
        st.members = new Map(); // until now those of the address before
        for (const pk of st.joins.keys()) this.settle(g, st, pk);
      }
      for (const row of body.members.slice(0, ROSTER_CHUNK)) {
        const [pk, name, since] = Array.isArray(row) ? row : [];
        if (!isHex64(pk)) continue;
        const called = String(name || '').slice(0, NAME);
        st.names.set(pk, called);
        if (!st.joins.has(pk)) st.joins.set(pk, { at: Number(since) || 0, kid, name: called });
        this.settle(g, st, pk);
      }
    }
    const from = body.from;
    const mine = this.keyAge(g, String(body.key || '')) !== Infinity; // else it is from before my time in the group
    if (mine && isHex64(from) && from !== st.at && !this.taken(from, g.pub) && st.listed.size < MAX_LISTED * 5) {
      const ids = (String(body.ids || '').match(/[0-9a-f]{64}/g) || []).slice(0, LIST_CHUNK);
      const key = `${from}:${String(body.b || '').slice(0, 40)}`;
      if (!st.lists.has(key)) st.lists.set(key, { from, when, n: Math.max(1, Number(body.n) || 1), got: new Set(), ids: new Set() });
      const list = st.lists.get(key);
      list.got.add(Number(body.i) || 0);
      for (const id of ids) {
        list.ids.add(id);
        st.listed.add(id);
      }
      if (!(g.past || []).includes(from)) this.update(g.pub, { past: [...(g.past || []), from].slice(0, MAX_PAST) }).catch(() => {});
    }
    this.lookBackSoon(g.pub);
  }

  lookBackSoon(pub) {
    if (this.stopped) return;
    this.backFor.add(pub);
    if (this.backTimer) clearTimeout(this.backTimer);
    this.backTimer = setTimeout(() => {
      this.backTimer = null;
      const pubs = [...this.backFor];
      this.backFor.clear();
      for (const p of pubs) this.backing = this.backing.then(() => this.lookBack(p)).catch(() => {});
    }, LOOK_BACK_AFTER);
    this.backTimer.unref?.();
  }

  /**
   * After a move, once the relays have answered about the group: the old addresses' real events this device lacks are
   * fetched by their ids; a message of someone gone that the host does not vouch for is dropped here, when it came
   * around the move or after it (one this device has had for longer was said in time, whether or not the host's device
   * knew it: one that has just signed in is given the newest few hundred events by many relays); one of mine the host
   * had not received when the group moved is said again where the group is now; and if I was let in before the move
   * and the host had not seen me come, I say so there.
   */
  async lookBack(pub) {
    const st = this.state.get(pub);
    const g = this.entry(pub);
    if (this.stopped || !st || !g) return;
    const network = g.network || 'hub';
    const caught = this.caught.get(network);
    if (caught && !caught.heard) return void caught.promise.then(() => this.lookBackSoon(pub));
    const db = baseStore(this.net.db);
    const past = store.get(this.backKey, {}) || {};
    const lists = [...st.lists.values()];
    const whole_ = (l) => l.got.size >= l.n;
    for (const from of new Set(lists.map((l) => l.from))) {
      const about = lists.filter((l) => l.from === from);
      const held = new Map((await db.byAuthor(from)).map((ev) => [ev.id, ev]));
      const ids = [...new Set(about.flatMap((l) => [...l.ids]))];
      // here already, and not read because the list was not
      for (const ev of inOrder(ids.map((id) => held.get(id)).filter((ev) => ev && !this.seen.has(ev.id)))) this.receive(ev);
      const note = past[from.slice(0, 16)] || {};
      const lacking = ids.filter((id) => !held.has(id));
      if (lacking.length && (note.tries || 0) < FETCH_TRIES) {
        await this.fetchPast(g, from, lacking);
        note.tries = (note.tries || 0) + 1;
      }
      if (st.rostered && !note.done && about.some(whole_)) {
        const unlisted = [...held.values()].filter((ev) => ev.kind === KINDS.GROUP_MESSAGE && !st.listed.has(ev.id));
        const mine = [];
        const since = (Math.min(...about.map((l) => l.when)) - DROP_WITHIN) * 1000;
        for (const ev of unlisted) {
          const inner = (await this.unseal(this.entry(pub) || g, ev.content))?.inner;
          if (!inner || !isHex64(inner.pubkey) || !verifyEvent(inner)) continue;
          const m = st.members.get(inner.pubkey);
          if (inner.pubkey === this.pk) mine.push(inner);
          else if (!m || m.left) await this.net.db.dropChat(inner.kind === KINDS.GROUP_MESSAGE ? inner.id : `x:${pub}:${inner.id}`, since);
        }
        for (const inner of mine.sort((a, b) => a.created_at - b.created_at).slice(-MAX_CARRIED)) await this.sayAgain(pub, inner);
        note.done = 1;
      }
      past[from.slice(0, 16)] = note;
    }
    const me = st.members.get(this.pk);
    if (st.rostered && g.host !== this.pk && lists.some(whole_) && (!me || me.left) && this.entry(pub)) await this.join(pub, st.names.get(this.pk) || this.alias);
    store.set(this.backKey, Object.fromEntries(Object.entries(past).slice(-200)));
    this.emit();
  }

  /** Real events of an address the group has left, by their ids: nothing else that is there is asked for. */
  async fetchPast(g, from, ids) {
    const network = g.network || 'hub';
    const pool = whole(this.net.pool);
    const guests = this.guestRelays(g);
    const wanted = new Set(ids);
    for (let i = 0; i < ids.length && !this.stopped; i += FETCH_CHUNK) {
      const filters = [{ ids: ids.slice(i, i + FETCH_CHUNK) }];
      const got = [...(await pool.fetch(filters, { network }).catch(() => [])), ...(guests.length ? await pool.fetchAt(guests, filters).catch(() => []) : [])];
      for (const ev of inOrder(got)) if (ev.pubkey === from && wanted.has(ev.id)) await baseStore(this.net.db).put(ev, network);
    }
    await this.queue;
  }

  /** What I had said at an address the group has left, before the host had it: the same event of mine, sealed and sent where the group is now. */
  async sayAgain(pub, inner) {
    const g = this.entry(pub);
    const exp = expiryOf(inner);
    if (!g || inner.kind === KINDS.CHAT_CALL || (exp && exp <= now()) || this.state.get(pub)?.inners.has(inner.id)) return;
    await this.send(g, sign({ kind: KINDS.GROUP_MESSAGE, content: await seal(hexToBytes(g.k), inner), tags: exp ? [['expiration', String(exp)]] : [] }, g.w));
  }

  /**
   * This device sees that the group has moved, or that someone was removed and a key made after it (`after`), and has
   * not been handed the keys: after a moment, it asks the host for them. (Someone removed can take the word at the old
   * address away, they hold its secret; who saw them removed asks all the same.)
   */
  askSoon(pub, after = '') {
    const at = this.state.get(pub)?.at;
    const t = setTimeout(async () => {
      await this.settings.heard;
      await this.queue;
      const g = this.entry(pub);
      if (this.stopped || !g || addrOf(g) !== at || g.host === this.pk || (after && this.keyAge(g, after) !== Infinity)) return;
      const asked = store.get(this.askedKey, {}) || {};
      if (now() - (Number(asked[at.slice(0, 16)]) || 0) < ASK_AGAIN) return;
      await this.inbox.sendRumor(g.host, KINDS.GROUP_KNOCK, { pub, ask: 1, name: this.state.get(pub)?.names.get(this.pk) || this.alias });
      store.set(this.askedKey, Object.fromEntries([...Object.entries(asked).filter(([, when]) => now() - when < ASK_AGAIN), [at.slice(0, 16), now()]]));
    }, this.askAfter);
    t.unref?.();
  }

  markSeen(id) {
    this.seen.add(id);
    if (this.seen.size > SEEN_MAX) this.seen = new Set([...this.seen].slice(-SEEN_MAX / 2));
    store.set(this.seenKey, [...this.seen]);
  }

  /**
   * An event signed by me, sealed with the group's current read key, signed by the group. `inner`: the kind of my
   * event inside when it is not the outer one (a change inside a message); `expires`: when it goes (NIP-40, inside and out);
   * `key`: another of the group's read keys, for what only those who were in then may read.
   */
  async publish(g, kind, content, { tags = [], addressable = false, inner: innerKind = kind, expires = 0, key = g.k } = {}) {
    const exp = expires ? [['expiration', String(expires)]] : [];
    // names its group (0.35), and all but what people write the address too (0.38)
    const place = kind === KINDS.GROUP_MESSAGE ? [] : [['at', addrOf(g)]];
    const inner = sign({ kind: innerKind, content, tags: [['h', g.pub], ...place, ...tags, ...exp] }, this.sk);
    const sealed = await seal(hexToBytes(key), inner);
    await this.send(g, addressable ? makeAddressable(kind, INFO_D, sealed, g.w) : sign({ kind, content: sealed, tags: exp }, g.w));
    return inner;
  }

  /** An event under the group's key, on its way. */
  async send(g, event) {
    await whole(this.net.sync).publish(event, { network: g.network || 'hub' }); // stored here first and shown; the outbox carries it to the group's relays, now or when they are back
    const guests = this.guestRelays(g);
    if (guests.length) whole(this.net.pool).publishAt(guests, event).catch(() => {}); // and where it lives, when that is another hub's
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
      const barred = Boolean((g.barred || {})[rumor.pubkey.slice(0, 16)]);
      const isIn = this.members(body.pub).some((m) => m.pk === rumor.pubkey);
      const known = this.answered().includes(`${body.pub}:${rumor.pubkey}:${rumor.created_at}`);
      if (body.ask) {
        // a member's device saw that the group moved and has no keys for where it is now. Who is in is known once the
        // relays have answered about the group
        const caught = this.caught.get(g.network || 'hub');
        if (caught && !caught.heard) return void caught.promise.then(() => this.rumor(rumor, network));
        // (marked apart from a knock of theirs in the same second)
        if (barred || this.answered().includes(`${body.pub}:${rumor.pubkey}:${rumor.created_at}:ask`)) return;
        if (isIn || (g.let || []).includes(rumor.pubkey)) {
          await this.sendKeys(rumor.pubkey, g);
          return this.answer(body.pub, rumor.pubkey, `${rumor.created_at}:ask`);
        }
      }
      if (isIn) return; // in already
      // let in or declined already, maybe on another device of mine (a device that never read it reads it now)
      if (known) return;
      const name = String(body.name || '').slice(0, NAME);
      // an open door is open to whoever has the link, but not to someone the host put out: they wait for a yes
      if (st.open && body.invite === g.invite && !barred && !body.ask) return this.admit(body.pub, rumor.pubkey, rumor.created_at);
      const all = this.waiting();
      const had = all.find((r) => r.pub === body.pub && r.pk === rumor.pubkey);
      if (had && had.at >= rumor.created_at) return;
      const others = all.filter((r) => r !== had);
      await this.settings.set({ requests: [...others, { pub: body.pub, pk: rumor.pubkey, name, at: rumor.created_at }].slice(-MAX_REQUESTS) });
      this.emit();
    } else if (rumor.kind === KINDS.GROUP_KEYS) {
      // the host, or a friend who invited me, hands me a group; the host's keys arriving again are a re-key
      if (!isHex64(body.w) || !isHex64(body.k) || !isHex64(body.host)) return;
      const at = body.at === undefined ? body.pub : body.at; // where it lives, when it has moved since it was made
      if (addressFor(body.w) !== at) return; // the keys must be the group's
      if (this.taken(at, body.pub) || this.taken(body.pub, body.pub)) return; // and no other group's of mine
      // my own copy of keys I handed out (sent until 0.34.2) tells my devices nothing: they share a group's keys
      // through the account's settings. Read as a re-key, such copies walked a host's new device back to the first key.
      if (rumor.pubkey === this.pk) return;
      const kn = Number.isInteger(body.n) && body.n > 0 ? body.n : null; // which key of the group this is, by the host's count
      const have = this.entry(body.pub);
      // keys from before I left that group, said no to it, or it was closed: old news, however often a relay hands
      // the wrap to a device of mine that has not read it
      // (not while I am knocking at it again: then its keys are what I asked for)
      const knocking = this.knocks().some((x) => x.pub === body.pub);
      const leftAt = Number((this.settings.get('left', {}) || {})[body.pub]) || 0;
      if (!have && !knocking && rumor.created_at <= leftAt) return;
      if (!have && !knocking && leftAt && body.m) {
        // I left while the group was moving, and the host had not seen it (`m`: keys for people who are in, no
        // invitation): said again where the group is now, so it goes on without me
        if (rumor.pubkey === body.host) await this.publish({ pub: body.pub, at, w: body.w, k: body.k, network: network || this.network, relays: [] }, KINDS.GROUP_LEAVE, '{}');
        return;
      }
      if (have) {
        if (rumor.pubkey !== have.host) return;
        // a key I have is no news, whenever it was handed out: a device that has just signed in is handed the
        // hand-outs of the last month again, newest first, and until 0.34.2 ended up writing with the oldest
        if (body.k === have.k || (have.keys || []).includes(body.k)) return;
        // a key I do not have: the group's new one when it is later than mine, by the host's count where both
        // say it, else by its time; an earlier one is kept for reading what was written under it
        const newer = kn && Number.isInteger(have.kn) ? kn > have.kn : rumor.created_at >= (Number(have.kat) || Number(have.joined) || 0);
        const elsewhere = at !== addrOf(have);
        if (!newer) {
          await this.update(body.pub, { keys: [...(have.keys || []), body.k].slice(0, 20), ...(elsewhere && !(have.past || []).includes(at) ? { past: [...(have.past || []), at].slice(0, MAX_PAST) } : {}) });
          // what was written under it may be here, or on the host's lists, and could not be read until now
          const st = this.state.get(body.pub);
          if (st) st.at = null;
          await this.resubscribe();
          return this.emit();
        }
        await this.update(body.pub, {
          k: body.k,
          keys: [have.k, ...(have.keys || [])].slice(0, 20),
          kat: rumor.created_at,
          ...(elsewhere ? { at, w: body.w, past: [addrOf(have), ...(have.past || []).filter((a) => a !== at)].slice(0, MAX_PAST) } : {}),
          ...(kn ? { kn } : {}),
          ...(body.invite ? { invite: String(body.invite) } : {}),
        });
        if (elsewhere) await this.resubscribe(); // the group has moved: this device goes along
        else this.resettle(body.pub); // a key a removal named may be here now
        return this.emit();
      }
      const knock = this.knocks().find((x) => x.pub === body.pub);
      if (knock && body.host !== knock.host) return; // I knocked at another host's door: nobody else answers for them
      // the group lives where its keys reached me: the network I knocked on, or the one the invitation came over
      const relays = readHints(new URLSearchParams((Array.isArray(body.relays) ? body.relays : []).map((r) => `r=${encodeURIComponent(r)}`).join('&')));
      const entry = { pub: body.pub, ...(at === body.pub ? {} : { at }), w: body.w, k: body.k, keys: [], host: body.host, name: String(body.name || knock?.name || '').slice(0, NAME), invite: String(body.invite || ''), network: knock?.network || network || this.network, relays: relays.length ? relays : knock?.relays || [], kat: rumor.created_at, ...(kn ? { kn } : {}) };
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
      const asked = this.invites().find((i) => i.type === 'group' && i.pub === body.pub);
      if (asked) {
        // the group moved on while its invitation waited for my yes: the invitation's keys follow, on the host's word
        if (rumor.pubkey === asked.host && body.host === asked.host && kn && kn > (Number(asked.kn) || 0))
          await this.settings.set({ invites: this.invites().map((i) => (i === asked || i.id === asked.id ? { ...i, ...entry, name: entry.name || i.name } : i)) });
        return;
      }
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
  async sendKeys(toPk, g, { moved = false } = {}) {
    const st = this.state.get(g.pub);
    // `n`: which key this is by the host's count, so a reader tells a new key from an old one handed over late.
    // No copy for my other devices: they have the keys from the account's settings.
    const n = Number.isInteger(g.kn) ? { n: g.kn } : {};
    const sent = await this.inbox.sendRumor(toPk, KINDS.GROUP_KEYS, { pub: g.pub, ...(addrOf(g) === g.pub ? {} : { at: addrOf(g) }), w: g.w, k: g.k, host: g.host, name: st?.name || g.name || '', invite: g.invite || '', relays: this.relaysOf(g), ...n, ...(moved ? { m: 1 } : {}) }, { self: false });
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
    // until they have come, they are handed the keys again should the group move; put out once, they are welcome again
    const cur = this.entry(pub) || g;
    const { [pk.slice(0, 16)]: _was, ...barred } = cur.barred || {};
    await this.update(pub, { let: [...(cur.let || []).filter((x) => x !== pk), pk].slice(-MAX_AWAITED), barred });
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

  /** The host puts someone out: everyone marks them gone, their device drops the group, and the rest move on without them. */
  async kick(pub, pk) {
    if (!this.isHost(pub)) throw new Error('only the host removes');
    await this.caughtUp(pub); // who is in, and what was said, as far as the relays know: the others take it along
    await this.queue;
    const made = this.tending.then(async () => {
      const g = this.entry(pub);
      const st = this.state.get(pub);
      if (!g || !st) return;
      // what counts is written down before the removal is said: whatever they date back afterwards is not on the list
      const real = [...st.good];
      // the key that follows is made first, and the removal names it: a join after this counts only with that key or a
      // newer one, which the person removed is never given
      const next = this.nextKeys(g);
      const after = keyId(hexToBytes(next.k));
      const inner = await this.publish(g, KINDS.GROUP_KICK, JSON.stringify({ pk, after }));
      st.gone.set(pk, Math.max(st.gone.get(pk) ?? -1, inner.created_at)); // the new key comes after this removal, and says so
      st.fences.set(pk, { at: inner.created_at, after });
      this.settle(g, st, pk);
      const barred = Object.entries({ ...(g.barred || {}), [pk.slice(0, 16)]: now() }).sort((a, b) => b[1] - a[1]);
      await this.update(pub, { barred: Object.fromEntries(barred.slice(0, MAX_OUT)), let: (g.let || []).filter((x) => x !== pk) });
      await this.move(pub, next, real);
    });
    this.tending = made.catch(() => {}); // the line of keys goes on whatever became of this one
    await made;
  }

  /** The relays have answered about a group, or a moment has passed (offline, a slow one). */
  async caughtUp(pub, ms = CAUGHT_WAIT) {
    const caught = this.caught.get(this.networkOf(pub));
    if (!caught || caught.heard) return;
    let t;
    await Promise.race([caught.promise, new Promise((r) => (t = setTimeout(r, ms)))]);
    clearTimeout(t);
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
    // someone gone since the present keys were made; or gone before 0.38, when the group stayed where it was: they
    // still hold the secret of its address, so it moves once
    const stayed = !g.at && (Object.keys(g.out || {}).length > 0 || Number(g.outAt) > 0 || [...this.state.get(pub).gone.keys()].some((pk) => pk !== this.pk));
    if (this.uncovered(pub).length || stayed) await this.move(pub);
    else if (g.due?.length || g.was) await this.handOut(pub); // a page that went away in the middle of it
    // a group of mine from before 0.35: its info is said once more, naming the group, and from then on an info or a
    // removal that names no group is no word of mine (a member could copy one over from another group of mine)
    const now_ = this.entry(pub);
    if (now_ && !now_.bound) {
      const st = this.state.get(pub);
      await this.publishInfo(now_, { name: st?.name || now_.name, open: Boolean(st?.open) });
      await this.update(pub, { bound: true });
    }
    await this.sealKey(pub);
    await this.mend(pub);
  }

  /**
   * Are the messages of the addresses this group has left still on the relays? Whoever has gone holds those addresses'
   * secrets and can have them deleted there, and some relays forget by themselves; a device that signs in later would
   * not get them. A host's device that has them asks for a few, and when one is gone from every relay it says all that
   * is only there once more at the present address, each message sealed with the read key it had been sealed with:
   * someone let in later was never given that one, and reads no more than before. A relay's silence is no answer: only
   * one that hands over the host's word at the present address, asked for along with them, counts as having looked.
   */
  async mend(pub) {
    const g = this.entry(pub);
    const st = this.state.get(pub);
    const pool = whole(this.net.pool);
    if (this.stopped || !g || !st || g.host !== this.pk || st.closed || !g.past?.length || !pool.fetchFrom) return;
    const notes = store.get(this.mendKey, {}) || {};
    const note = notes[pub.slice(0, 16)] || {};
    if (note.all === st.at.slice(0, 16) || now() - (Number(note.at) || 0) < MEND_AGAIN) return;
    const remember = (more) => store.set(this.mendKey, { ...(store.get(this.mendKey, {}) || {}), [pub.slice(0, 16)]: { at: now(), ...more } });
    await this.backing; // what this device lacks of them is fetched first
    const db = baseStore(this.net.db);
    const past = [];
    for (const from of g.past) if (from !== st.at) past.push(...(await db.byAuthor(from)).filter((ev) => st.listed.has(ev.id)));
    const control = [...st.words][0];
    if (!past.length || !control) return;
    past.sort((a, b) => b.created_at - a.created_at);
    const words = past.filter((ev) => ev.kind === KINDS.GROUP_MOVE);
    const rest = past.filter((ev) => ev.kind !== KINDS.GROUP_MOVE);
    const some = [...words.slice(0, MEND_ASK / 4), ...rest.slice(0, MEND_ASK / 4)];
    for (const ev of rest.slice(MEND_ASK / 4).sort(() => Math.random() - 0.5)) {
      if (some.length >= MEND_ASK) break;
      some.push(ev);
    }
    const there = new Set();
    let answered = 0;
    for (const url of pool.urlsOf(g.network || 'hub')) {
      const got = await pool.fetchFrom(url, [{ ids: [control, ...some.map((ev) => ev.id)] }]).catch(() => []);
      if (!got.some((ev) => ev.id === control)) continue;
      answered++;
      for (const ev of got) there.add(ev.id);
    }
    if (!answered || this.stopped) return; // nobody to ask: on another page
    if (some.every((ev) => there.has(ev.id))) return void remember({});
    // together what was sealed with one key, the newest first
    const batches = [];
    const packed = new Set(); // one may lie at two of the old addresses: where it was said, and where it was said again
    let more = false;
    for (const ev of rest) {
      const { key, events } = await this.toCarry(pub, st, ev);
      for (const inner of events) {
        if (packed.has(inner.id)) continue;
        const n = JSON.stringify(inner).length;
        let batch = batches.findLast((x) => x.key === key);
        if (!batch || batch.size + n > MEND_SIZE) {
          if (batches.length === MEND_MOST) {
            more = true;
            break;
          }
          batch = { key, size: 0, events: [] };
          batches.push(batch);
        }
        batch.events.push(inner);
        packed.add(inner.id);
        batch.size += n;
      }
      if (more) break;
    }
    for (const { key, events } of batches) {
      if (this.stopped || !this.entry(pub) || addrOf(this.entry(pub)) !== st.at) return; // gone, or moved on meanwhile
      const names = Object.fromEntries([...new Set(events.map((e) => e.pubkey))].map((pk) => [pk, st.members.get(pk)?.name || st.names.get(pk) || '']));
      await this.publish(this.entry(pub), KINDS.GROUP_PAST, JSON.stringify({ names, events }), { key });
    }
    if (!this.stopped) remember(more ? {} : { all: st.at.slice(0, 16) });
  }

  /**
   * What of an old address's event is to be said again, and the read key it was sealed with: nothing that has been,
   * that was deleted, or that goes by itself; of calls, nothing.
   */
  async toCarry(pub, st, ev) {
    const g = this.entry(pub);
    const opened = g && !expiryOf(ev) ? await this.unseal(g, ev.content) : null;
    const inner = opened?.inner;
    const out = [];
    if (!inner) return { key: '', events: out };
    const events = ev.kind === KINDS.GROUP_PAST ? (inner.pubkey === g.host && parse(inner.content).events) || [] : ev.kind === KINDS.GROUP_MESSAGE ? [inner] : [];
    for (const e of events) {
      if (!e || !isHex64(e.id) || st.inners.has(e.id) || !(e.kind === KINDS.GROUP_MESSAGE || CHANGE_KINDS.includes(e.kind)) || !verifyEvent(e) || expiryOf(e)) continue;
      if (e.kind === KINDS.GROUP_MESSAGE && (await this.net.db.getMessage(e.id))?.deleted) continue;
      out.push(e);
    }
    return { key: [g.k, ...(g.keys || [])].find((k) => keyId(hexToBytes(k)) === opened.kid), events: out };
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
    await this.move(pub);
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

  /** What the group has after this: its next read key and the secret of its next address, the same on every device of the host's. */
  nextKeys(g) {
    const w = this.root ? bytesToHex(rootKey(this.root, `group-at/v1/${g.pub}/${keyId(hexToBytes(g.k))}`)) : newKey();
    return { k: this.nextKey(g), w, at: addressFor(w) };
  }

  /**
   * The group moves: a new address and a new read key, for everyone still in. At the new address the host first says
   * who is in and which of the old one's events are real (`real`: their ids; what counted there, unless given), then
   * the info; only then does the entry change, so a page that goes away before that has changed nothing, and one that
   * goes away after it hands out the keys on the next page (`due`).
   */
  async move(pub, next = null, real = null) {
    const g = this.entry(pub);
    const st = this.state.get(pub);
    if (!g || !st || g.host !== this.pk || st.closed) return;
    const { k, w, at } = next || this.nextKeys(g);
    const from = addrOf(g);
    // what this key comes after: everyone gone so far, by when; beyond MAX_OUT people the oldest become a time
    let outAt = Number(g.outAt ?? st?.infoAt ?? 0) || 0;
    const out = { ...(g.out || {}) };
    for (const [pk, at] of st?.gone || []) if (pk !== this.pk) out[pk.slice(0, 16)] = Math.max(Number(out[pk.slice(0, 16)]) || 0, at);
    const byTime = Object.entries(out).sort((a, b) => a[1] - b[1]);
    while (byTime.length > MAX_OUT) outAt = Math.max(outAt, byTime.shift()[1]);
    // the key's number: one more than the last (a group from before 0.34.2 starts counting at the keys it has kept)
    const kn = Math.max(Number(g.kn) || 0, (g.keys || []).length + 1) + 1;
    const members = this.members(pub);
    // people let in who have not come yet get the new keys too: those they were sent open an address nobody reads
    const awaited = (g.let || []).filter((pk) => !st.gone.has(pk) && !members.some((m) => m.pk === pk));
    const there = { ...g, at, w, k };
    // the newest, and in any case its words on earlier moves: without them nobody could go further back than here
    const good = real || [...st.good];
    const words = good.filter((id) => st.words.has(id));
    const ids = [...words, ...good.filter((id) => !st.words.has(id)).slice(words.length - MAX_LISTED)];
    const parts = Math.max(1, Math.ceil(ids.length / LIST_CHUNK), Math.ceil(members.length / ROSTER_CHUNK));
    const b = randomId();
    for (let i = 0; i < parts; i++)
      await this.publish(
        there,
        KINDS.GROUP_MOVE,
        JSON.stringify({
          from,
          key: keyId(hexToBytes(g.k)),
          b,
          i,
          n: parts,
          ids: ids.slice(i * LIST_CHUNK, (i + 1) * LIST_CHUNK).join(''),
          members: members.slice(i * ROSTER_CHUNK, (i + 1) * ROSTER_CHUNK).map((m) => [m.pk, m.name, m.since]),
        }),
      );
    await this.publishInfo(there, { name: st.name || g.name, open: Boolean(st.open), expire: st.expire });
    await this.update(pub, {
      at,
      w,
      k,
      keys: [g.k, ...(g.keys || [])].slice(0, 20),
      past: [from, ...(g.past || [])].slice(0, MAX_PAST),
      out: Object.fromEntries(byTime.filter(([, when]) => when > outAt)),
      outAt,
      kn,
      kq: kqOf(k), // it has gone to nobody yet: a hand-out in a plain wrap clears this (sendKeys)
      due: [...members.filter((m) => !m.me).map((m) => m.pk), ...awaited],
      let: awaited,
      was: { at: from, w: g.w, k: g.k, name: st.name || g.name || '' },
      bound: true,
    });
    await this.resubscribe();
    await this.handOut(pub);
    this.emit();
  }

  /**
   * The present keys to everyone who is to have them, one by one; those they did not reach (a friend whose key
   * changed) stay `due`. Then the word at the address left behind that the group has moved: a member whose keys got
   * lost asks for them.
   */
  async handOut(pub) {
    const g = this.entry(pub);
    if (!g || g.host !== this.pk) return;
    if (g.due?.length) {
      const left = [];
      for (const pk of g.due) {
        if (this.state.get(pub)?.gone.has(pk)) continue;
        await this.sendKeys(pk, this.entry(pub) || g, { moved: true }).catch(() => left.push(pk));
      }
      await this.update(pub, { due: left });
    }
    const was = this.entry(pub)?.was;
    if (!was || !isHex64(was.w) || !isHex64(was.k)) return;
    await this.publish({ ...g, at: was.at, w: was.w, k: was.k }, KINDS.GROUP_INFO, JSON.stringify({ name: was.name || '', host: g.host, closed: false, open: false, moved: true }), { addressable: true });
    await this.update(pub, { was: null });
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
    const g = this.entry(pub);
    const name = this.state.get(pub)?.name || g?.name || '';
    this.state.delete(pub);
    await this.settings.set({ groups: this.list().filter((g) => g.pub !== pub), left: this.leftWith(pub) });
    await this.net.db.removeConversation(pub);
    for (const address of new Set([pub, ...(g ? [addrOf(g), ...(g.past || [])] : [])])) {
      await this.net.db.removeByAuthor(address).catch(() => {});
      whole(this.net.sync).unwatch?.(address);
    }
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
    return readJson(json || '{}') || {};
  } catch {
    return {};
  }
}

