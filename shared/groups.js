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
// given, newest first. Whether a new key is due is read from the state of the
// address the group is at, never from an event arriving: someone who was in
// has gone since it came there, or the host's entry names somebody to be put
// out (tend). The next key is derived from the host's second secret and the
// key before, so two devices of the host make the same one. Messages go into the store's `chat` table like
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
// What a busy group, two devices and an ill-meaning member do to that (0.38.2): a relay hands over its newest few
// hundred events, so the older ones are asked for (older), and a host's device that does not know who is in makes no
// new key (knowsWho). Two copies of a group's entry are put together from what each knows (shared/groupentry.js); what a
// page changes before the relays have answered about the settings waits apart until then (early). Whom the host has put
// out stays out for everyone, whoever hands them the keys (`barred` in the host's word), until the host says otherwise
// (`back`). The group's id proves its host (founded). A relay's silence is not "that is all" (readOlder), and nobody
// who fills an address keeps a group from moving: the host's entry says who is in (`who`).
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
import { expiryOf, fingerprint, isHex64, KINDS, keyId, makeAddressable, now, OPEN_SMALL, open, seal, sign } from './events.js';
import { cleanFile, fileFromRumor, fileTags } from './files.js';
import { bytesToHex, generateSecretKey, getPublicKey, hexToBytes, sha256, verifyEvent } from './nostr.mjs';
import { baseStore, whole } from './peers.js';
import { addrOf, ahead, idOf, MAX_BARRED, putTogether, withBack, withBarred, withWent } from './groupentry.js';
import { cleanName, looksOf, readsLike } from './names.js';
import { readBack } from './paging.js';
import { hintQuery, hintsAllowed, readHints } from './relaylists.js';
import { AccountSettings } from './settings.js';
import { clip, encodePart, randomId, readJson, store } from './util.js';

export { addrOf };

export const GROUP_KINDS = [KINDS.GROUP_INFO, KINDS.GROUP_MESSAGE, KINDS.GROUP_JOIN, KINDS.GROUP_LEAVE, KINDS.GROUP_KICK, KINDS.GROUP_MOVE, KINDS.GROUP_PAST];
const ROOM_INVITE_DAYS = 1; // a room invitation older than this is forgotten: the room is long empty
const SEAL_AGAIN = 86_400; // seconds between two tries to replace a group's key that went out in a plain wrap
const kids = new Map();
/** A read key's id, which says nothing of the key (a hash, asked for again and again while a large group is read: remembered). */
function kidOf(k) {
  let id = kids.get(k);
  if (!id) {
    if (kids.size > 1000) kids.clear();
    kids.set(k, (id = keyId(hexToBytes(k))));
  }
  return id;
}
/** What `kq` holds for a read key: its id. */
const kqOf = (k) => (typeof k === 'string' && k ? kidOf(k) : null);
const MAX_INVITES = 50; // from friends; the newest stay
const MAX_STRANGE = 10; // and from people who are none: who came first keeps their place
const CROWDED = 44_000; // bytes of the chat's settings, about, from which on nobody else's knock is put into them: a relay takes no event of more than 64 KB
const CROWDED_STRANGE = 30_000; // and no invitation from somebody who is no friend
const ANSWERED_FEW = 50; // knocks answered that are remembered when it gets crowded, instead of MAX_ANSWERED
export const NAME = 60;
export const TEXT = 4000;
const INFO_D = 'info';
const SEEN_MAX = 4000;
const MAX_REQUESTS = 200;
const MAX_AT_DOOR = 50; // people waiting at one group's door with its present link
const MAX_OLD_LINK = 10; // and with a link from before: whoever holds a link that was reset does not fill the door
const MAX_ANSWERED = 300;
const MAX_LEFT = 200; // groups left, closed or declined, by when: keys handed out before that are old news
const MAX_ROOMS = 100; // room invitations answered, by their secret
const MAX_PINNED = 50;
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
const TEND_MOST = 5000; // ms after which it is looked at all the same: whoever holds its address could keep it noisy for ever
const LEAVE_MOVES = 5; // moves in an hour because somebody left; more leavers in that hour are answered together at its end
const KEEP_ROSTER = 30; // people still to be handed keys up to which the host's entry names them by their whole keys
const KEPT_LEAST = 30; // people the host's entry says are in, should the word on it be deleted: in each of my groups
const KEPT_MOST = 100; // in one group
const KEPT_ALL = 300; // and in all of them together, about
const WORD_AGAIN = 600; // seconds between two looks whether the relays still have the host's word on who is in
const WORD_AFTER = 120; // seconds it has to get there
const LOOK_AGAIN = 1800; // seconds after which a page that stays open looks at the groups I host once more
const MANY = 50; // events of the groups a relay hands over from which on there may be more than it said
const OLDER_PAGES = 20; // pages asked for going back, per relay, group and kind of thing, in one go
const OLDER_SAID = 4; // for messages, where I am not the host (whose device says which are real when the group moves)
const OLDER_ROUNDS = 4; // and in how many goes on one page; the next page goes on from there
const OLDER_AGAIN = 20_000; // ms between them
const OLDER_WAIT = 12_000; // ms the group waits for the older ones before what is known counts
const MAX_GAPS = 4; // stretches of an address not read yet, per relay and kind of thing
const MAX_PEOPLE = 1000; // people in a group, as far as a device keeps count: whoever is in can make up any number
const HAND_AT_ONCE = 4; // people handed their keys side by side
const ELSEWHERE_AFTER = 4000; // ms a removal or a yes on another device of mine has before this one sees to it
const ASKS = 3; // answers to one person who asks for the keys of one address, on one page
const ASKS_APART = 30_000; // ms between them
const DAY = 86_400;
const TEND_AFTER = 800; // ms a group of mine has to be quiet before it is looked at for a new key (what a relay hands over after an absence comes in a burst: the joins with the leaves)

/** The invite link: where the group lives, who hosts it, the token that opens the door, its name to show, and where its events are (hints). */
export const groupLink = (pageUrl, { pub, host, invite, name, relays = [] }) => {
  const q = hintQuery(relays);
  return `${pageUrl}#/group/${pub}/${host}/${invite}/${encodePart(name)}${q ? `?${q}` : ''}`;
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
  return { pub: m[1].toLowerCase(), host: m[2].toLowerCase(), invite: m[3] && m[3] !== '-' ? m[3] : '', name: clip(name, NAME), relays: readHints(new URLSearchParams(query)) };
}

const newKey = () => bytesToHex(generateSecretKey());
/** The address a secret signs for. */
const addressFor = (w) => getPublicKey(hexToBytes(w));
/**
 * A group made since 0.38.2 says in its id who its host is: its first secret is made of the host's key and a random
 * part (`r`), which everyone in it may know (they were given the secret itself, or its events are only read by the
 * host's list). So a member who brings a friend in cannot name themselves the host. Older groups cannot prove it.
 */
const firstSecret = (host, part) => bytesToHex(sha256(new TextEncoder().encode(`wjs/group/host/v1|${host}|${part}`)));
export const founded = (pub, host, part) => isHex64(part) && isHex64(host) && addressFor(firstSecret(host, part)) === pub;
/** Who comes and goes, and what the host says: everything but what people write, asked for apart so that talk cannot crowd it out of a relay's answer. */
const WHO_KINDS = GROUP_KINDS.filter((k) => k !== KINDS.GROUP_MESSAGE);
/** Where a group is listened to: its network and its address. */
const placeOf = (g) => `${g.network || 'hub'}|${addrOf(g)}`;
/** What is asked for at an address. */
const asked = (addresses) => [
  { kinds: WHO_KINDS, authors: addresses },
  { kinds: [KINDS.GROUP_MESSAGE], authors: addresses },
];
/** A member's name as the eye takes it: two that look alike are one, whatever letters they are written with. */
const lookOf = (m) => (m.look ??= looksOf(m.name) || cleanName(m.name).toLowerCase());
/** Of what is kept by person, what is about these. */
const awaitedOf = (map, people) => Object.fromEntries(Object.entries(map || {}).filter(([id]) => people.some((pk) => idOf(pk) === id)));
/** Relays named in a note, as other people wrote them. */
const relaysIn = (list) => readHints({ getAll: () => (Array.isArray(list) ? list.slice(0, 20) : []) });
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
    this.earlyKey = `groups.early.${this.pk.slice(0, 16)}`;
    this.early = store.get(this.earlyKey, null); // what is changed here before the relays have answered about the settings (keepEarly)
    this.caught = new Map(); // `<network>|<address>` -> { heard, promise, say }: the relays have answered about the group there, and that was handled
    this.bundles = []; // what is listened to: { network, addresses, sub }
    this.guests = new Map(); // and at relays that are not this hub's: `<network>|<address>|<relays>` -> subscription
    this.tendFor = new Map(); // groups of mine to look at (is a new key due?) -> { since, timer }
    this.tending = Promise.resolve(); // one group, one key at a time
    this.handing = Promise.resolve(); // the keys going out, person by person: the next removal does not wait for it
    this.minding = Promise.resolve(); // and what can wait: a key to be sealed anew, old messages the relays have lost
    this.best = new Map(this.list().map((g) => [g.pub, g])); // each group's entry with everything this device knows of it (reconcile)
    this.leftWhen = { ...(this.settings.get('left', {}) || {}), ...(this.early?.left || {}) };
    this.asks = new Map(); // `<group>:<person>` -> { at, n, when }: the keys handed to somebody who asked for them
    this.timers = new Set();
    this.known = new Promise((resolve) => (this.sayKnown = resolve)); // the account's list of groups is here (`heard`), with what was changed here put into it
    this.resubscribing = Promise.resolve();
    this.resubscribeNext = null;
    this.backFor = new Set(); // groups whose old address is to be gone through (lookBack)
    this.backing = Promise.resolve();
    this.backKey = `groups.past.${this.pk.slice(0, 16)}`; // per old address: gone through, and how often its events were asked for
    this.askedKey = `groups.asked.${this.pk.slice(0, 16)}`; // per old address: when I asked the host for the new keys
    this.mendKey = `groups.mend.${this.pk.slice(0, 16)}`; // per group of mine: when its old addresses were looked at, and the address by which all of it had been said again
    this.askAfter = ASK_AFTER;
    this.wordAfter = WORD_AFTER;
    this.looking = null;
    this.state = new Map(); // pub -> { at, name, host, closed, open, infoAt, members: Map(pk -> { name, since, left }) }
    this.seenKey = `groups.seen.${this.pk.slice(0, 16)}`;
    this.seen = new Set(store.get(this.seenKey, []));
    this.listeners = new Set();
    this.messageListeners = new Set();
    this.goneListeners = new Set();
    this.joinedListeners = new Set();
    this.queue = Promise.resolve();
    this.pendingRumors = [];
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
    this.settings.onChange(() => this.changed());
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
        if (this.stopped) return;
        this.heard = true;
        this.reconcile(); // what was changed here meanwhile goes into the account's list now (kept as a change of the settings before it is let go here)
        this.early = null;
        store.remove(this.earlyKey);
        this.sayKnown();
        // invitations accepted with 0.38.0 or 0.38.1 into a group that had moved: listening at its first address, alone
        for (const g of this.list()) if (!g.at && isHex64(g.w) && addressFor(g.w) !== g.pub) this.update(g.pub, { at: addressFor(g.w) }).catch(() => {});
        const waiting = this.pendingRumors;
        this.pendingRumors = [];
        for (const [r, network, done] of waiting) done(this.rumor(r, network));
        // someone may have left a group of mine while no device of mine was there to answer it
        const look = () => {
          for (const g of this.list()) if (g.host === this.pk) this.tendSoon(g.pub);
        };
        look();
        // and a page that stays open for a day does not take for granted that the relays still have the host's word
        this.looking = setInterval(look, LOOK_AGAIN * 1000);
        this.looking.unref?.();
      })
      .catch(() => {});
    return this;
  }

  /** Every knock, key and invitation received so far has been looked at (which waits for the relays' answer about the settings). */
  async idle() {
    await this.known;
    return this.queue;
  }

  stop() {
    this.stopped = true;
    for (const { timer } of this.tendFor.values()) clearTimeout(timer);
    this.tendFor.clear();
    if (this.backTimer) clearTimeout(this.backTimer);
    clearInterval(this.looking);
    for (const t of this.timers) clearTimeout(t);
    this.offRoot?.();
    for (const { sub } of this.bundles) sub.close();
    for (const sub of this.guests.values()) sub.close();
    this.offStore?.();
    for (const off of this.offRumors) off();
    this.settings.stop();
  }

  /** The account's settings, or what this page keeps apart of them, have changed. */
  changed() {
    this.reconcile();
    this.resubscribe().catch(() => {});
    this.emit();
  }

  /** In `ms`, unless the page stops before that; in node (the tests) it does not keep the process alive. */
  after(ms, fn) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.stopped) fn();
    }, ms);
    this.timers.add(t);
    t.unref?.();
  }

  // ---- what the person has ----

  /**
   * The groups this person is in: { pub, w, k, keys, host, name, invite?, open?, joined, network?, relays? }, and
   * about the read key: kn (which key of the group `k` is, by the host's count), kat (when it was handed to me);
   * once the group has moved: at (where it is now, the address of `w`) and past (where it was, newest first);
   * r: what proves the host (founded); on the host's side due (who is still to be handed the present keys: people, or
   * their first 16 hex characters where there are many) and owe ({ <16 hex>: how many keys before these they were never
   * handed }), was (the address just left, until it says so), let (people let in who have not come yet; letAs: their
   * names; letAt: when; letOld: who missed a move already), barred ({ <16 hex of a person put out>: when }) and back (let
   * in again: when), putOut (people whose removal is still to be done), inviteAt (when the link's token was made), who (who
   * is in: whoFor), moves (when it moved lately because somebody left), movedAt (when it last moved) and went (who had
   * gone then: { <16 hex>: when }).
   */
  list() {
    const list = this.settings.get('groups', []) || [];
    return this.heard || !this.early ? list : this.withEarly(list);
  }

  /** The groups with what was changed here since the page started, while the account's list may still be on its way. */
  withEarly(list) {
    const { early, earlier } = this;
    if (earlier?.list === list && earlier.early === early) return earlier.out;
    const { groups = {}, left = {} } = early;
    const stays = (g) => !(left[g.pub] >= (Number(g.joined) || 0));
    const isIn = (pub) => ({ isIn: (pk, address) => this.isIn(pub, pk, address) });
    const out = list.filter(stays).map((g) => (groups[g.pub] ? putTogether(groups[g.pub], g, isIn(g.pub)) : g));
    for (const g of Object.values(groups)) if (stays(g) && !list.some((x) => x.pub === g.pub)) out.push(g);
    this.earlier = { list, early, out };
    return out;
  }

  /**
   * A change to a group before the relays have answered about the settings. This device may have been away, and its
   * list be weeks old: written into the settings now it would take the place of the newer one, a removal made on
   * another device undone and a group joined there gone (until 0.38.2). So it waits here, also for the next page, and
   * is put together with the account's list once that has come (start). `entry`: null for a group left, at `leftAt`.
   */
  keepEarly(pub, entry, leftAt = 0) {
    const kept = store.get(this.earlyKey, null) || {}; // (another page of this device may have written here)
    const groups = { ...(kept.groups || {}), ...(this.early?.groups || {}) };
    const left = { ...(kept.left || {}), ...(this.early?.left || {}) };
    if (entry) groups[pub] = entry;
    else {
      delete groups[pub];
      left[pub] = leftAt;
    }
    this.early = { groups, left };
    store.set(this.earlyKey, this.early);
    this.changed();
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

  /** The groups whose events are, or were, at this address: one that lives there first. More than one only when a host says so of somebody else's. */
  entriesAt(address) {
    const all = this.list();
    const here = all.filter((g) => addrOf(g) === address);
    return [...here, ...all.filter((g) => !here.includes(g) && (g.pub === address || (g.past || []).includes(address)))];
  }

  /**
   * Is this address another group's of mine: where it lives, or its id? No host can say that their group was there before.
   * That another group says it was there before does not count: its host can say that of any address, and until 0.38.2
   * kept everyone in their group out of whichever group they named.
   */
  taken(address, pub) {
    return this.list().some((g) => g.pub !== pub && (addrOf(g) === address || g.pub === address));
  }

  /** Is this person seen to be in the group (at this address, where one is named)? */
  isIn(pub, pk, address = '') {
    const st = this.state?.get(pub);
    const m = st?.members.get(pk);
    return Boolean(m && !m.left && (!address || (st.at === address && st.begun)));
  }

  /**
   * The account's settings are one event and the newest counts. A device that was without a network for a moment and
   * then changed something small (a pinned conversation) writes the groups back as it knew them: the address before
   * the last move, a group left long since, a removal undone. The device that knows better says so again: a group's
   * entry is put together from both copies (putTogether), and a group is gone when it was left after it was joined.
   * Every rule goes one way, so two devices do not take turns.
   */
  reconcile() {
    const list = this.list();
    const left = this.settings.get('left', {}) || {};
    for (const [pub, at] of Object.entries(left)) if (!(this.leftWhen[pub] >= at)) this.leftWhen[pub] = Number(at) || 0;
    let lost = Object.entries(this.early?.left || {}).some(([pub, at]) => !(left[pub] >= at));
    const groups = [];
    for (const g of list) {
      if (this.leftWhen[g.pub] && this.leftWhen[g.pub] >= (Number(g.joined) || 0)) {
        lost = true; // left here or on another device, and back by an older list
        continue;
      }
      const entry = putTogether(g, this.best.get(g.pub), { isIn: (pk, address) => this.isIn(g.pub, pk, address) });
      if (entry !== g) lost = true;
      groups.push(entry);
    }
    for (const [pub, best] of this.best) {
      if (list.some((g) => g.pub === pub)) continue;
      if ((this.leftWhen[pub] || 0) >= (Number(best.joined) || 0)) this.best.delete(pub);
      else {
        groups.push(best);
        lost = true;
      }
    }
    // what the host asked for on another device, and that one has still to do: the keys for somebody let in, a removal
    const owes = (g, pk) => (g?.due || []).some((x) => idOf(x) === idOf(pk));
    const elsewhere = groups.filter((g) => g.host === this.pk && (g.putOut?.length || (g.let || []).some((pk) => owes(g, pk) && !owes(this.best.get(g.pub), pk))));
    if (!lost) for (const g of list) this.best.set(g.pub, g);
    // not before the relays have answered about the settings: what looks lost may be on its way
    if (!this.heard || this.stopped) return;
    // that one sees to it, and this one when it has gone away
    for (const g of elsewhere) if (!this.tendFor.has(g.pub)) this.tendSoon(g.pub, ELSEWHERE_AFTER);
    // somebody let in on one device while another moved the group: the keys of where it is now are still owed to them
    for (const g of groups) if (g.host === this.pk && (g.due?.length || 0) > (list.find((x) => x.pub === g.pub)?.due?.length || 0)) this.tendSoon(g.pub);
    if (!lost) return;
    for (const g of groups) this.best.set(g.pub, g);
    const known = Object.entries({ ...left, ...this.leftWhen }).sort((a, b) => b[1] - a[1]);
    this.settings.set({ groups, left: Object.fromEntries(known.slice(0, MAX_LEFT)) }).catch(() => {});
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
    const g = this.entry(pub);
    const barred = g?.host === this.pk ? g.barred || {} : {};
    return [...st.members.entries()]
      .filter(([pk, m]) => !m.left && !barred[idOf(pk)])
      .map(([pk, m]) => ({ pk, name: this.nameIn(g, st, pk), as: m.name, since: m.since, me: pk === this.pk }))
      .sort((a, b) => Number(b.me) - Number(a.me) || a.name.localeCompare(b.name));
  }

  /**
   * What a member is shown as: the name they gave, and when somebody else in the group goes by one that looks the same,
   * or it reads like the host's, the start of their key with it. The host keeps the name: until 0.38.2 any member could
   * take it and write as if they were the host.
   */
  nameIn(g, st, pk) {
    const m = st.members.get(pk);
    const name = cleanName(m?.name || st.names.get(pk) || '');
    if (!name || pk === g?.host) return name;
    if (!st.looks) {
      st.looks = new Map(); // how many of those in the group go by a name that looks like this
      for (const [x, y] of st.members) if (!y.left || x === g?.host) st.looks.set(lookOf(y), (st.looks.get(lookOf(y)) || 0) + 1);
    }
    const twins = (st.looks.get(m ? lookOf(m) : lookOf({ name })) || 0) - (m && !m.left ? 1 : 0);
    return twins > 0 || readsLike(name, cleanName(st.members.get(g?.host)?.name || '')) ? `${name} · ${fingerprint(pk)}` : name;
  }

  /** People the host let in, or invited, who hold the group's keys and have not said that they are here: { pk, name }. */
  awaited(pub) {
    const g = this.entry(pub);
    const st = this.state.get(pub);
    if (!g || !st || g.host !== this.pk) return [];
    return (g.let || []).filter((pk) => !g.barred?.[idOf(pk)] && !(st.members.get(pk) && !st.members.get(pk).left)).map((pk) => ({ pk, name: String(g.letAs?.[idOf(pk)] || '') }));
  }

  /** Did the host put this person out, before the group came to where it is now? Then nothing they say here counts. */
  barredIn(g, st, pk) {
    if (g.host === this.pk) return Boolean(g.barred?.[idOf(pk)]) && !(g.putOut || []).includes(pk);
    return st.barred.has(idOf(pk));
  }

  /**
   * Does this device know who is in: at the first address, once the host's own joining has been seen (the oldest
   * there is); at a later one, once the host's word on the move is here, all of it? Until then a host's device makes
   * no new key: whoever it does not know of would be left behind.
   */
  knowsWho(pub) {
    const g = this.entry(pub);
    const st = this.state.get(pub);
    if (!g || !st) return false;
    return st.whole || (st.at === g.pub ? Boolean(st.joins.get(g.host)?.id) : st.rostered);
  }

  /**
   * People who knocked and wait for the host: { pub, pk, name, at }. They are kept in the host's chat settings, not
   * in the page: the inbox hands a knock over once per device (it remembers the wraps it has read), so a knock that
   * arrived while the host was on another page of the hub must still be there on the next one, and on their other
   * devices (until 0.32.1 it lived in the page and was gone after a reload).
   */
  requests(pub) {
    const members = this.state.get(pub)?.members;
    const g = this.entry(pub);
    // (let in on another device in the moment this one wrote its settings: the knock is answered all the same)
    const letIn = (r) => (g?.let || []).includes(r.pk) && Number(g.letAt?.[idOf(r.pk)]) >= r.at;
    // asked before they were put out: that was no question to come back
    const old = (r) => Number(g?.barred?.[idOf(r.pk)]) >= r.at;
    return this.waiting().filter((r) => r.pub === pub && !(members?.get(r.pk) && !members.get(r.pk).left) && !letIn(r) && !old(r));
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
    return GROUP_KINDS.includes(ev.kind) && this.entriesAt(ev.pubkey).length > 0;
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

  /**
   * Listen where the groups are now, and read what the store has of them. One run at a time: a page's start and the
   * account's newer settings arriving can ask for it at once, and until 0.38.2 the run with the older list could end
   * last and close the other's subscription, which left the page listening at an address the group had left.
   */
  resubscribe() {
    if (this.resubscribeNext) return this.resubscribeNext; // one waits already, and will read the list when it starts
    const run = this.resubscribing.then(() => {
      this.resubscribeNext = null;
      return this.stopped ? undefined : this.listen();
    });
    this.resubscribeNext = run;
    this.resubscribing = run.catch(() => {});
    return run;
  }

  async listen() {
    const db = baseStore(this.net.db);
    const pool = whole(this.net.pool);
    const sync = whole(this.net.sync);
    const groups = this.list();
    for (const g of groups) {
      const had = this.state.get(g.pub);
      if (had?.at === addrOf(g)) continue; // else the page has just started, or the group has moved since
      const fresh = this.freshState(g, had);
      if (had?.before === addrOf(g)) Object.assign(fresh, { looked: had.looked, read: had.read }); // read again where it was (reread): the relays have been asked
      this.state.set(g.pub, fresh);
      // what the store holds, seen before or not: the members and the rest are this page's to rebuild. Who is in comes
      // first (whoever holds the group's secret chooses the outer events' times, and so the order by time). The
      // addresses it has left come after, the last one first: the host's list for each is at the one after it
      for (const address of [addrOf(g), ...(g.past || []).filter((a) => a !== addrOf(g))])
        for (const ev of inOrder(await db.query([{ kinds: GROUP_KINDS, authors: [address] }], g.network || 'hub'))) {
          if (this.stopped) return;
          await this.handle(ev, { replay: true }).catch(() => {}); // one event that cannot be handled keeps no other from being
        }
    }
    // a group's events are asked for, and healed, on its own network alone, and where it is now, never where it was. What
    // is listened to already goes on, whatever another group does: until 0.38.2 one address more had all of them asked
    // for anew, and a host whose group moved twice a second kept their members from hearing of any other group
    const wanted = new Set(groups.map((g) => placeOf(g)));
    const heard = new Set();
    for (const bundle of [...this.bundles]) {
      const stay = bundle.addresses.filter((a) => wanted.has(`${bundle.network}|${a}`));
      for (const a of stay) heard.add(`${bundle.network}|${a}`);
      if (stay.length === bundle.addresses.length) continue;
      bundle.sub.close();
      this.bundles = this.bundles.filter((x) => x !== bundle);
      for (const a of bundle.addresses.filter((x) => !stay.includes(x))) {
        const place = `${bundle.network}|${a}`;
        this.caught.get(place)?.say(); // whoever waited for it looks at where the group is now
        this.caught.delete(place);
      }
      if (stay.length) this.bundle(bundle.network, stay);
    }
    const byNetwork = new Map();
    for (const place of wanted) {
      if (heard.has(place)) continue;
      const [network, address] = place.split('|');
      byNetwork.set(network, [...(byNetwork.get(network) || []), address]);
    }
    for (const [network, addresses] of byNetwork) this.bundle(network, addresses);
    // a group from another hub is also read where it lives
    const guests = new Map(groups.map((g) => [g, this.guestRelays(g)]).filter(([, urls]) => urls.length).map(([g, urls]) => [`${placeOf(g)}|${urls.join(',')}`, [g, urls]]));
    for (const [key, sub] of [...this.guests])
      if (!guests.has(key)) {
        sub.close();
        this.guests.delete(key);
      }
    for (const [key, [g, urls]] of guests)
      if (!this.guests.has(key)) this.guests.set(key, pool.subscribeAt(urls, asked([addrOf(g)]), { onevent: (ev) => db.put(ev, g.network || 'hub') }));
    for (const g of groups) for (const a of g.past || []) if (a !== addrOf(g)) sync.unwatch?.(a); // healing reads all there is at an address
    for (const [network, addresses] of byNetwork) sync.watch(addresses, network);
  }

  /** One subscription for some addresses on one network. */
  bundle(network, addresses) {
    const db = baseStore(this.net.db);
    const pool = whole(this.net.pool);
    // what the relays hold is stored, and handled as the store takes it (receive); once they have answered and
    // that is done, this device knows the group as far as its relays do (tend waits for it)
    let arriving = [];
    const got = { who: { n: 0, oldest: Infinity }, said: { n: 0, oldest: Infinity } };
    const caught = this.catchUp(network, addresses, () => {
      const all = arriving || [];
      arriving = null;
      return Promise.all(all).then(() => this.queue);
    });
    const onevent = (ev) => {
      const about = ev.kind === KINDS.GROUP_MESSAGE ? got.said : got.who;
      about.n++;
      about.oldest = Math.min(about.oldest, ev.created_at);
      const put = Promise.resolve(db.put(ev, network)).catch(() => {});
      arriving?.push(put);
    };
    // a relay has answered: with its newest few hundred events, so it is asked for the older ones first
    const oneose = (url) => {
      Promise.all(arriving || [])
        .then(() => this.queue)
        .then(() => {
          const older = this.older(url, network, addresses, got).catch(() => {});
          // not for ever: whoever can fill the address, or a relay that has gone silent, does not keep the group from being shown
          return Promise.race([older, new Promise((resolve) => this.after(OLDER_WAIT, resolve))]);
        })
        .then(() => caught(url));
    };
    // the relay's own word where the pool tells it from a wait that ran out (shared/relays.js, `answers`)
    const sub = pool.subscribe(asked(addresses), pool.answers ? { network, onevent, onanswer: oneose } : { network, onevent, oneose });
    this.bundles.push({ network, addresses, sub });
  }

  /** What is known of the relays' answer about a group where it is now: { heard, promise }. */
  caughtOf(g) {
    return g ? this.caught.get(placeOf(g)) : undefined;
  }

  /**
   * A relay answers with its newest few hundred events and does not say that there are more. In a group where much is
   * said, the joins and the host's word on who is in are the oldest: a device that has just signed in, or was away for
   * a few days, did not have them, and a host's device moved the group without the people it did not know of (until
   * 0.38.2). So where a relay may hold more, it is asked for the older ones, page by page, back to where this device
   * was up to date with it; who comes and goes apart from what is said (readOlder). Once that is done the group's
   * state says so: `looked` for who is in, `read` for all of it. A relay that does not answer, or that holds more than
   * one go reads, is gone on with a little later; after a few goes what is known has to do. `got`: what the answer held.
   */
  async older(url, network, addresses, got, round = 1) {
    const last = round >= OLDER_ROUNDS;
    const rest = [];
    for (const [i, at] of addresses.entries()) {
      const here = () => this.list().filter((g) => addrOf(g) === at && this.state.get(g.pub)?.at === at);
      if (this.stopped) return;
      if (!here().length) continue;
      const done = { who: true, said: true };
      let silent = false;
      if (url && whole(this.net.pool).fetchFrom)
        try {
          for (const g of here()) await this.fetchWords(g);
          for (const what of ['who', 'said']) done[what] = await this.readOlder(url, network, at, what, got[what], here(), round === 1);
        } catch {
          silent = true;
        }
      await this.queue;
      if (this.stopped) return;
      for (const g of here()) {
        const st = this.state.get(g.pub);
        if (last || (done.who && !silent)) st.looked = true;
        if (last || (done.who && done.said && !silent)) st.read = true;
        if (g.host === this.pk && st.looked) this.tendSoon(g.pub);
      }
      if (silent) {
        rest.push(...addresses.slice(i));
        break;
      }
      if (!done.who || !done.said) rest.push(at);
    }
    if (rest.length && !last) this.after(OLDER_AGAIN, () => this.older(url, network, rest, got, round + 1).catch(() => {}));
  }

  /**
   * One kind of thing (`who` comes and goes, or what is `said`) at one address from one relay, back to where this
   * device was up to date with it. What it does not get to is written down (`gaps`), and the next go, or the next
   * page, goes on there: whoever holds the group's secret can put ten thousand events in front of the ones that
   * count. Resolves with whether nothing is left; rejects when the relay does not answer (until 0.38.2 its silence
   * counted as "that is all", and a host's device moved the group without the people it had not been told of).
   */
  async readOlder(url, network, at, what, { n, oldest }, groups, first = true) {
    const db = baseStore(this.net.db);
    const key = `groups:${url}|${idOf(at)}|${what}`;
    const kept = (await db.getMeta?.(key)) || 0;
    const note = typeof kept === 'object' ? kept : { at: Number(kept) || 0 };
    const started = now();
    let gaps = (Array.isArray(note.gaps) ? note.gaps : []).map((x) => ({ ...x }));
    const remember = () => db.setMeta?.(key, { at: started, ...(gaps.length ? { gaps } : {}) });
    if (n < MANY) {
      gaps = []; // the relay holds no more than it has said
      await remember();
      return true;
    }
    const lacking = what === 'who' && groups.some((g) => !this.knowsWho(g.pub)) && !(note.at && started - note.at < DAY); // (looked for today, and not there)
    const back = lacking || !note.at ? 0 : note.at - DAY; // (events from devices that were offline arrive with older dates)
    const host = groups.some((g) => g.host === this.pk);
    const read = (until, down) =>
      readBack(
        whole(this.net.pool),
        url,
        { kinds: what === 'who' ? WHO_KINDS : [KINDS.GROUP_MESSAGE], authors: [at] },
        {
          onpage: async (events) => {
            for (const ev of events) await Promise.resolve(db.put(ev, network)).catch(() => {});
          },
          pages: what === 'said' && !host ? OLDER_SAID : OLDER_PAGES,
          until,
          back: down,
          stopped: () => this.stopped,
        },
      );
    if (first && !(what === 'said' && note.at && oldest <= back)) {
      const until = await read(0, back);
      if (this.stopped) return false;
      if (until && (what === 'who' || host)) gaps.push({ until, back });
      // the oldest of them first: there lies what the rest hangs on
      gaps.sort((a, b) => a.back - b.back || a.until - b.until);
      while (gaps.length > MAX_GAPS) gaps.splice(0, 2, { until: Math.max(gaps[0].until, gaps[1].until), back: gaps[0].back });
      await remember();
      if (until) return !gaps.length;
    }
    if (gaps.length) {
      const until = await read(gaps[0].until, gaps[0].back);
      if (this.stopped) return false;
      if (until) gaps[0].until = until;
      else gaps.shift();
    }
    await remember();
    return !gaps.length;
  }

  /** The host's word on who is in, by its ids, when the entry has not room for all of them and names those: found however much somebody has put in front of it. */
  async fetchWords(g) {
    const ids = g.who?.at === addrOf(g) && Array.isArray(g.who.ids) ? g.who.ids.filter(isHex64).slice(0, 50) : [];
    if (!ids.length || this.state.get(g.pub)?.rostered) return;
    for (const ev of await whole(this.net.pool).fetch([{ ids }], { network: g.network || 'hub' }).catch(() => []))
      if (ev.pubkey === addrOf(g)) await Promise.resolve(baseStore(this.net.db).put(ev, g.network || 'hub')).catch(() => {});
    await this.queue;
  }

  /**
   * Says when a network's relays have answered about the groups at these addresses: every one this device is connected
   * to, or a little while after the first (as the settings do it, `heard`). Gives the subscription its `oneose`;
   * `settled`: what they handed over has been stored and handled. Once heard, an address stays so.
   */
  catchUp(network, addresses, settled) {
    const entries = addresses.map((a) => {
      const place = `${network}|${a}`;
      if (!this.caught.has(place)) {
        const entry = { heard: false, promise: null, say: null };
        entry.promise = new Promise((resolve) => {
          entry.say = () => {
            entry.heard = true;
            resolve();
          };
        });
        this.caught.set(place, entry);
      }
      return this.caught.get(place);
    });
    const pool = whole(this.net.pool);
    const from = new Set();
    let waiting = null;
    let said = false;
    const say = () => {
      if (said) return;
      said = true;
      if (waiting) clearTimeout(waiting);
      const all = () => {
        for (const entry of entries) entry.say();
      };
      settled().then(all, all);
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

  /** An event that ends the group here (closed, or I am put out): judged once the account's settings are here, with the entry as it is then. */
  whenHeard(ev) {
    this.known.then(() => {
      this.queue = this.queue.then(() => this.handle(ev, { replay: true })).catch(() => {});
    });
  }

  /** A group's events are read again, from the store, where it is: a key or a host this device did not have. */
  reread(pub) {
    const st = this.state.get(pub);
    if (st?.at) {
      st.before = st.at;
      st.at = null;
    }
    return this.resubscribe();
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
      rostered: at === g.pub, // who is in: from the joins alone at the first address, at a later one from the host's word on the move, all its parts
      begun: at === g.pub, // some of that word is here
      parts: new Map(), // the host's words here that say who is in: batch -> { n, when, from, key, got: Map(part -> its event's id), people }
      whole: false, // who is in is known from the host's entry (fromEntry)
      wordAt: 0, // ms: when the relays were last asked for the host's word (keepWord)
      findAt: 0, // and when for one this device does not have (findWord)
      looked: false, // the relays were asked for all of who comes and goes at this address (older)
      read: false, // and for all that was said
      looks: null, // how many go by names that look alike (nameIn); drawn anew when somebody comes or goes
      barred: new Map(), // <16 hex of a person> -> when: put out by the host's word at this address
      lifted: new Map(), // and let in again by it
      backs: new Map(), // <16 hex> -> the event that said so last
      leaked: new Set(), // (the host's side) people I have put out whom a word of mine at this address lists: they hold its keys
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
      goneSeen: new Map(), // and when this device heard of it, or that date where it is later (`went` in the entry)
    };
  }

  /** Somebody left, or was put out, at `when` by the word that says so. */
  hasLeft(st, pk, when) {
    if (when <= (st.gone.get(pk) ?? -1)) return;
    st.gone.set(pk, when);
    st.goneSeen.set(pk, Math.max(now(), Math.min(when, now() + DAY))); // (not later than letIn dates a yes)
  }

  /** Open with the newest read key first, then the older ones: { inner, kid } (the key it opened with, by id), or null. */
  async unseal(g, content) {
    for (const k of [g.k, ...(g.keys || [])]) {
      try {
        return { inner: await open(hexToBytes(k), content, { max: OPEN_SMALL }), kid: kidOf(k) };
      } catch {}
    }
    return null;
  }

  /** Where a key stands among this device's keys of a group: 0 the present one, higher older, Infinity unknown. */
  keyAge(g, kid) {
    const i = [g.k, ...(g.keys || [])].findIndex((k) => kidOf(k) === kid);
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
    if (this.barredIn(g, st, pk)) inside = false; // the host put them out: a friend in the group who gives them the keys does not bring them back
    // until the host's word at this address is here, nobody can tell whom the host has put out: a joining alone lets nobody in
    if (inside && !st.begun && pk !== this.pk && pk !== g.host) return;
    st.looks = null;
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

  /** Which of my groups an event is for: where a host has said that their group lives at another's address, the one it names. */
  async whose(ev) {
    const all = this.entriesAt(ev.pubkey);
    if (all.length > 1)
      for (const g of all) {
        const inner = this.state.has(g.pub) && (await this.unseal(g, ev.content))?.inner;
        if (inner && Array.isArray(inner.tags) && inner.tags.find((t) => t[0] === 'h')?.[1] === g.pub) return g;
      }
    return all[0] || null;
  }

  /**
   * One of a group's events. `replay`: from the store at start, to rebuild what the page keeps in memory (members,
   * name, requests); it is handled even when seen before (the seen list outlives the page, the state does not), and
   * does nothing a second time (no re-keying for an old leave, no notice for an old message).
   */
  async handle(ev, { replay = false } = {}) {
    if (this.stopped || (!replay && this.seen.has(ev.id))) return;
    let g = await this.whose(ev);
    const st = g && this.state.get(g.pub);
    if (!g || !st) return;
    const pub = g.pub;
    // at an address the group has left, only what the host vouches for counts (not marked seen: the list may come later)
    const here = ev.pubkey === st.at;
    if (!here && !st.listed.has(ev.id)) return;
    const outerExp = expiryOf(ev); // a disappearing message: gone when it says, whatever the relay still holds
    if (outerExp && outerExp <= now()) return this.markSeen(ev.id);
    const opened = await this.unseal(g, ev.content);
    // a key from before my time, or one still to come: not marked seen, the key may arrive after the event
    if (!opened && (!here || ev.kind === KINDS.GROUP_PAST)) return;
    const inner = opened?.inner;
    if (inner && this.tendFor.has(pub)) this.tendSoon(pub); // the look for a new key waits until the group is quiet, a while
    // inside a message's seal, the member's event: a message, or a change to one (a reaction, an edit, a pin, a deletion)
    const kindOk = inner && (inner.kind === ev.kind || (ev.kind === KINDS.GROUP_MESSAGE && (CHANGE_KINDS.includes(inner.kind) || inner.kind === KINDS.CHAT_CALL)));
    if (!kindOk || !isHex64(inner.pubkey) || !verifyEvent(inner)) return this.markSeen(ev.id);
    // its writer's own word counts too, and the earlier of the two: whoever is in can wrap it again without the date
    const innerExp = expiryOf(inner);
    if (innerExp && innerExp <= now()) return this.markSeen(ev.id);
    const exp = innerExp && outerExp ? Math.min(innerExp, outerExp) : innerExp || outerExp;
    // dated far ahead: it waits for its time (not marked seen: a later page takes it then)
    if (inner.created_at > now() + AHEAD) return;
    // the group the member's event was made for: one copied from another group is no event of this one; once the host
    // has been seen to name the group, an info or a removal that names none is not taken either
    const named = inner.tags.find((t) => t[0] === 'h')?.[1];
    if (named !== undefined && named !== pub) return this.markSeen(ev.id);
    // the group's id says who its host is (founded): whoever brought me in named somebody else, so it is read anew
    const part = inner.tags.find((t) => t[0] === 'r')?.[1];
    if (part && !g.r && g.host !== this.pk && founded(pub, inner.pubkey, part)) {
      const wrong = g.host !== inner.pubkey;
      this.update(pub, { host: inner.pubkey, r: part }).catch(() => {});
      if (wrong) return void this.reread(pub).catch(() => {});
      g = this.entry(pub) || g;
    }
    // where it was said: only what someone wrote is said again at the next address (sayAgain), by the writer
    const place = inner.tags.find((t) => t[0] === 'at')?.[1] ?? pub;
    if (ev.kind !== KINDS.GROUP_MESSAGE && place !== ev.pubkey) return this.markSeen(ev.id);
    const hostOnly = ev.kind === KINDS.GROUP_INFO || ev.kind === KINDS.GROUP_KICK || ev.kind === KINDS.GROUP_MOVE || ev.kind === KINDS.GROUP_PAST;
    if (hostOnly && named === undefined && (g.bound || g.at)) return this.markSeen(ev.id);
    if (hostOnly && named !== undefined && inner.pubkey === g.host && !g.bound) this.update(pub, { bound: true }).catch(() => {});
    // of an address left behind: what was said there, and the names people went by; who is in is the present one's to say
    if (!here && ev.kind !== KINDS.GROUP_MESSAGE) {
      if (ev.kind === KINDS.GROUP_JOIN && !st.names.has(inner.pubkey)) st.names.set(inner.pubkey, clip(parse(inner.content).name, NAME));
      if (ev.kind === KINDS.GROUP_MOVE && inner.pubkey === g.host) this.moved(g, st, opened.kid, parse(inner.content), false, inner.created_at);
      if (ev.kind === KINDS.GROUP_PAST && inner.pubkey === g.host) await this.carried(g, st, ev.id, parse(inner.content), here);
      return this.markSeen(ev.id);
    }
    // what others say waits until the relays have answered about the group: who is in comes first (a removal the relay
    // hands over after a removed person's message must still hold for that message). What my own key wrote counts at
    // once: a group made, or written to, without a relay shows it (the first form held every message, and an offline
    // device never showed its own: the chat suite's offline step)
    if (here && !replay && ev.kind === KINDS.GROUP_MESSAGE && inner.pubkey !== this.pk) {
      const caught = this.caughtOf(g);
      if (caught && !caught.heard) {
        caught.promise.then(() => this.receive(ev));
        return;
      }
    }
    const body = parse(inner.content);
    const nameNow = () => this.nameIn(g, st, inner.pubkey);
    if (ev.kind === KINDS.GROUP_MESSAGE) {
      if (here && this.barredIn(g, st, inner.pubkey)) return this.markSeen(ev.id); // put out by the host, however they came by the keys
      // said after they left or were removed (at an old address the host has judged that already)
      if (here && !this.speaks(st, inner.pubkey, inner.created_at)) return this.markSeen(ev.id);
      // since the group has moved, everyone in it is on the host's word or has joined here: a member posting for
      // someone gone changes nothing (kept back, not marked seen: a new member's joining may still be on its way)
      if (here && st.at !== pub && inner.pubkey !== this.pk && inner.pubkey !== g.host && !st.members.has(inner.pubkey)) {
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
      this.moved(g, st, opened.kid, body, true, inner.created_at, ev.id);
    } else if (ev.kind === KINDS.GROUP_INFO && body.moved && inner.pubkey === g.host) {
      // the group is somewhere else now, and this device has not been told where. The word says nothing else: read as
      // an info like any other, it turned the group's timer off for whoever came by before their new keys did
      this.askSoon(pub);
    } else if (ev.kind === KINDS.GROUP_INFO) {
      if (inner.pubkey !== g.host || (st.infoAt || 0) > inner.created_at) return this.markSeen(ev.id);
      if (body.closed && !this.heard) return this.whenHeard(ev);
      st.infoAt = inner.created_at;
      st.name = clip(body.name, NAME);
      st.closed = Boolean(body.closed);
      st.open = Boolean(body.open);
      // the timer: a line in the group says when the host changed it
      const expire = cleanTimer(body.expire);
      if (expire !== (st.expire || 0) && !(await this.net.db.hasMessage(inner.id)))
        await this.net.db.putMessage({ id: inner.id, conv: pub, group: true, from: inner.pubkey, name: nameNow(), at: inner.created_at, t: inner.created_at * 1000, seq: Date.now(), text: '', system: 'timer', timer: expire, wrap: ev.id });
      st.expire = expire;
      // kept in the entry: an older info put back on the relays (whoever holds the group's secret can) changes nothing
      if ((g.info?.a || g.pub) !== st.at || (Number(g.info?.at) || 0) < inner.created_at) this.update(pub, { info: { at: inner.created_at, open: st.open, expire, a: st.at } }).catch(() => {});
      if (st.name && st.name !== g.name) this.update(pub, { name: st.name }).catch(() => {});
      if (st.closed) await this.gone(pub, 'closed');
    } else if (ev.kind === KINDS.GROUP_JOIN) {
      // a person's best join: the one that opened with the newest key (a removed person has only old ones), the later
      // of two with one key; whether it lets them in is settled against their removals and leaves, in any order
      const had = st.joins.get(inner.pubkey);
      const expected = inner.pubkey === this.pk || inner.pubkey === g.host || (g.let || []).includes(inner.pubkey) || (g.who?.in || []).includes(inner.pubkey);
      if (!had && !expected && st.joins.size >= MAX_PEOPLE) return this.markSeen(ev.id); // made up, by somebody who is in: they fill no page
      st.good.add(ev.id);
      st.names.set(inner.pubkey, clip(body.name, NAME));
      if (this.isHost(pub) && (g.let || []).includes(inner.pubkey)) this.update(pub, { ...this.letWithout(g, inner.pubkey), ...(st.open ? {} : this.withOwn(g, inner.pubkey)) }).catch(() => {});
      const age = this.keyAge(g, opened.kid);
      const better = !had || age < this.keyAge(g, had.kid) || (age === this.keyAge(g, had.kid) && inner.created_at > had.at);
      if (better) st.joins.set(inner.pubkey, { at: inner.created_at, kid: opened.kid, name: clip(body.name, NAME), id: ev.id });
      this.settle(g, st, inner.pubkey);
      if (!had && !replay && this.isHost(pub)) this.tendSoon(pub); // the entry says who is in (keepWho)
    } else if (ev.kind === KINDS.GROUP_LEAVE) {
      this.hasLeft(st, inner.pubkey, inner.created_at);
      const fence = st.fences.get(inner.pubkey);
      if (!fence || inner.created_at > fence.at) st.fences.set(inner.pubkey, { at: inner.created_at, after: null });
      this.settle(g, st, inner.pubkey);
      // the host gives the others a new key, once: whether one is due is read from the group's entry (tend), not
      // from this event, which a relay hands to every device of the host's that has not seen it, however old it is
      if (this.isHost(pub) && inner.pubkey !== this.pk) this.tendSoon(pub);
    } else if (ev.kind === KINDS.GROUP_KICK) {
      if (inner.pubkey !== g.host || !isHex64(body.pk)) return this.markSeen(ev.id);
      this.hasLeft(st, body.pk, inner.created_at);
      // the host's newest removal of a person counts, with the key the host made after it (from 0.35 on)
      const fence = st.fences.get(body.pk);
      const after = /^[0-9a-f]{16}$/.test(String(body.after || '')) ? String(body.after) : null;
      if (!fence || inner.created_at >= fence.at) st.fences.set(body.pk, { at: inner.created_at, after: after || (fence?.at === inner.created_at ? fence.after : null) });
      this.settle(g, st, body.pk);
      // a removal of me counts unless it is an old one copied over: I hold the key it names as made after it (I was let
      // in again since), or, from a host before 0.35 that names none, it is older than my joining
      if (body.pk === this.pk) {
        const old = after ? this.keyAge(g, after) !== Infinity : inner.created_at < (Number(g.joined) || 0) - AHEAD;
        if (!old && !this.heard) return this.whenHeard(ev);
        if (!old) await this.gone(pub, 'removed', inner.created_at); // (by the host's date: they may have let me in again since)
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
    } else if (ev.kind === KINDS.GROUP_MESSAGE) await this.said(pub, st, inner, { wrap: ev.id, name: nameNow(), exp });
    this.markSeen(ev.id);
    this.emitSoon();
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
      if (!st.names.has(inner.pubkey) && names[inner.pubkey]) st.names.set(inner.pubkey, clip(names[inner.pubkey], NAME));
      // most of the time this device has it: what the store holds is asked for, not what was seen once
      if (!(await (inner.kind === KINDS.GROUP_MESSAGE ? this.net.db.hasMessage(inner.id) : this.net.db.hasChange(g.pub, inner.id)))) {
        if (!verifyEvent(inner) || inner.created_at > now() + AHEAD || expiryOf(inner)) continue;
        if ((inner.tags.find((t) => t[0] === 'h')?.[1] ?? g.pub) !== g.pub) continue;
        await this.said(g.pub, st, inner, { wrap, name: this.nameIn(g, st, inner.pubkey) });
      }
      if (here) st.inners.add(inner.id);
    }
  }

  /**
   * The host's word on a move: who is in (`here`: said at the group's present address), and which events of the address
   * before are real, whom the host has put out (`barred`) and let in again since (`back`). `kid`: the key it opened with.
   */
  moved(g, st, kid, body, here, when, id = '') {
    if (here) {
      // whom the host has put out, and whom they have let in again since
      const people = (list) => (Array.isArray(list) ? list : []).slice(0, MAX_BARRED).filter((id) => /^[0-9a-f]{16}$/.test(String(id)));
      for (const id of people(body.barred)) if (!(st.lifted.get(id) >= when)) st.barred.set(id, Math.max(st.barred.get(id) || 0, when));
      for (const one of people(body.back)) {
        if (id && when >= (st.lifted.get(one) || 0)) st.backs.set(one, id);
        st.lifted.set(one, Math.max(st.lifted.get(one) || 0, when));
        if (!(st.barred.get(one) > when)) st.barred.delete(one);
      }
      for (const pk of st.joins.keys()) if (st.barred.has(idOf(pk)) || st.lifted.has(idOf(pk))) this.settle(g, st, pk);
    }
    if (here && Array.isArray(body.members)) {
      // (`again`: said once more, by a device that no longer knows which events of the address before are real)
      const batch = String(body.b || '').slice(0, 40);
      const word = st.parts.get(batch) || { n: Math.max(1, Number(body.n) || 1), when, from: isHex64(body.from) ? body.from : '', key: String(body.key || ''), got: new Map(), people: new Set() };
      if (word.from || body.again) {
        st.parts.set(batch, word);
        word.got.set(Number(body.i) || 0, id);
        if (!st.rostered) {
          // who is in is known with the last part of it: a host's device that moved on with the first would leave the rest behind.
          // The first part names those who are out: without it nobody comes in by the others
          if (!(Number(body.i) > 0)) this.begin(g, st);
          if (word.got.size >= word.n) st.rostered = true;
        }
      }
      for (const row of body.members.slice(0, ROSTER_CHUNK)) {
        const [pk, name, since] = Array.isArray(row) ? row : [];
        // (more than from joinings: the host has seen them all, and names those longest known first)
        if (!isHex64(pk) || (!st.joins.has(pk) && st.joins.size >= 2 * MAX_PEOPLE && pk !== this.pk)) continue;
        word.people.add(pk);
        if (g.host === this.pk && this.barredIn(g, st, pk)) {
          // another device of mine moved the group in the moment I put this person out: they are on its list, and have its keys
          st.leaked.add(pk);
          this.tendSoon(g.pub);
          continue;
        }
        const called = clip(name, NAME);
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

  /** From here on the members are those at this address: until now those of the one before were shown. */
  begin(g, st) {
    if (st.begun) return;
    st.begun = true;
    st.members = new Map();
    st.looks = null;
    for (const pk of st.joins.keys()) this.settle(g, st, pk);
  }

  /** The host's newest word here on who is in of which this device has every part (`listed`: that says what counts of the address before, too). */
  lastWord(st, listed = false) {
    let last = null;
    for (const word of st.parts.values()) if (word.got.size >= word.n && (!listed || word.from) && (!last || word.when >= last.when)) last = word;
    return last;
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
    const caught = this.caughtOf(g);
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
          if ((inner.tags.find((t) => t[0] === 'h')?.[1] ?? pub) !== pub) continue; // said in another group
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
    if (st.rostered && st.at !== pub && g.host !== this.pk && (!me || me.left) && !st.barred.has(idOf(this.pk)) && this.entry(pub)) await this.join(pub, st.names.get(this.pk) || this.alias);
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
      // (a relay may hand over fewer at once than it was asked for: the rest is asked for again while something comes)
      for (let left = ids.slice(i, i + FETCH_CHUNK); left.length && !this.stopped; ) {
        const filters = [{ ids: left }];
        const got = [...(await pool.fetch(filters, { network }).catch(() => [])), ...(guests.length ? await pool.fetchAt(guests, filters).catch(() => []) : [])];
        for (const ev of inOrder(got)) if (ev.pubkey === from && wanted.has(ev.id)) await baseStore(this.net.db).put(ev, network);
        const came = new Set(got.map((ev) => ev.id));
        const missing = left.filter((id) => !came.has(id));
        if (missing.length === left.length) break;
        left = missing;
      }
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
      await this.inbox.sendRumor(g.host, KINDS.GROUP_KNOCK, { pub, ask: 1, kid: kidOf(g.k), name: this.state.get(pub)?.names.get(this.pk) || this.alias });
      store.set(this.askedKey, Object.fromEntries([...Object.entries(asked).filter(([, when]) => now() - when < ASK_AGAIN), [at.slice(0, 16), now()]]));
    }, this.askAfter);
    t.unref?.();
  }

  /** Read: not again on this device's next pages. Written a moment later, once for many; never by a page that has stopped (the person may have signed out, and the store be empty). */
  markSeen(id) {
    this.seen.add(id);
    if (this.seen.size > SEEN_MAX) this.seen = new Set([...this.seen].slice(-SEEN_MAX / 2));
    if (this.seenSoon) return;
    this.seenSoon = true;
    this.after(200, () => {
      this.seenSoon = false;
      store.set(this.seenKey, [...this.seen]);
    });
  }

  /**
   * An event signed by me, sealed with the group's current read key, signed by the group. `inner`: the kind of my
   * event inside when it is not the outer one (a change inside a message); `expires`: when it goes (NIP-40, inside and out);
   * `key`: another of the group's read keys, for what only those who were in then may read.
   */
  async publish(g, kind, content, { tags = [], addressable = false, inner: innerKind = kind, expires = 0, key = g.k } = {}) {
    const exp = expires ? [['expiration', String(expires)]] : [];
    // names its group (0.35), and all but what people write the address too (0.38)
    const place = kind === KINDS.GROUP_MESSAGE ? [] : [['at', addrOf(g)], ...(g.r && g.host === this.pk ? [['r', g.r]] : [])];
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
      JSON.stringify({ name: clip(name, NAME), host: g.host, closed, open, ...(expire ? { expire: cleanTimer(expire) } : {}) }),
      { addressable: true },
    );
  }

  // ---- the person side: knocks and keys, as rumors to one person ----

  /**
   * A knock, keys or a room invitation from the inbox; `network`: where the wrap arrived, when known. Resolves once
   * what it brought is kept: only then does the inbox mark the wrap as read. Until 0.38.2 it did so at once, while the
   * note waited here for the settings, and a page left in that moment took a knock or a group's keys with it.
   */
  rumor(rumor, network = null) {
    if (!this.ready || !this.heard) return new Promise((done) => this.pendingRumors.push([rumor, network, done]));
    const run = this.queue.then(() => this.handleRumor(rumor, network));
    this.queue = run.catch(() => {});
    return run.then((res) => res?.later);
  }

  /** `{ later }`: what is still to happen before the note counts as read, without the line waiting for it. */
  async handleRumor(rumor, network = null) {
    const body = parse(rumor.content);
    if (!isHex64(rumor.pubkey) || this.isBlocked(rumor.pubkey)) return;
    if (rumor.kind !== KINDS.ROOM_INVITE && !isHex64(body.pub)) return; // knocks and keys name a group; a room invitation names a secret
    if (rumor.kind === KINDS.GROUP_KNOCK) {
      // someone at the door of a group I host
      const g = this.entry(body.pub);
      const st = this.state.get(body.pub);
      if (!g || !st || g.host !== this.pk || st.closed) return;
      const barred = Boolean(g.barred?.[idOf(rumor.pubkey)]);
      const isIn = !barred && this.isIn(body.pub, rumor.pubkey);
      const known = this.answered().includes(`${body.pub}:${rumor.pubkey}:${rumor.created_at}`) || rumor.created_at <= (Number(this.settings.get('answeredTo', 0)) || 0);
      if (body.ask) {
        // a member's device saw that the group moved and has no keys for where it is now. Who is in is known once the
        // relays have answered about the group
        const caught = this.caughtOf(g);
        if (caught && !caught.heard) return { later: caught.promise.then(() => this.rumor(rumor, network)) };
        if (barred) return;
        if (isIn || (g.let || []).includes(rumor.pubkey)) {
          if (this.mayAsk(g, rumor.pubkey)) return { later: this.handAgain(g, rumor.pubkey, body.kid) };
          return;
        }
        // the group is moving at this moment: they are on the list of those who are handed its keys
        if ((g.due || []).some((x) => idOf(x) === idOf(rumor.pubkey))) return;
      }
      if (isIn) return; // in already
      // let in or declined already, maybe on another device of mine (a device that never read it reads it now)
      if (known) return;
      const name = clip(body.name, NAME);
      // an open door is open to whoever has the link, but not to someone the host put out: they wait for a yes
      if (st.open && body.invite === g.invite && !barred && !body.ask) return { later: this.admit(body.pub, rumor.pubkey, rumor.created_at) };
      const all = this.waiting();
      const had = all.find((r) => r.pub === body.pub && r.pk === rumor.pubkey);
      if (had && had.at >= rumor.created_at) return;
      const others = all.filter((r) => r !== had);
      // who came first keeps their place, those with the present link apart from those with an older one: a crowd of
      // made-up people pushes nobody out
      const old = body.invite !== g.invite;
      const room = this.room(CROWDED);
      if (!had && (others.filter((r) => r.pub === body.pub && Boolean(r.old) === old).length >= (old ? MAX_OLD_LINK : MAX_AT_DOOR) || !room)) return;
      const kept = this.settings.set({ ...room, requests: [...others, { pub: body.pub, pk: rumor.pubkey, name, at: rumor.created_at, ...(old ? { old: 1 } : {}) }].slice(-MAX_REQUESTS) });
      this.emit();
      return { later: kept }; // written together with those that come in the same moment
    } else if (rumor.kind === KINDS.GROUP_KEYS) {
      // the host, or a friend who invited me, hands me a group; the host's keys arriving again are a re-key
      if (!isHex64(body.w) || !isHex64(body.k) || !isHex64(body.host)) return;
      const part = body.r === undefined ? null : String(body.r);
      if (part !== null && !founded(body.pub, body.host, part)) return; // somebody naming a host who is not the group's
      const at = body.at === undefined ? body.pub : body.at; // where it lives, when it has moved since it was made
      if (addressFor(body.w) !== at) return; // the keys must be the group's
      // my own copy of keys I handed out (sent until 0.34.2) tells my devices nothing: they share a group's keys
      // through the account's settings. Read as a re-key, such copies walked a host's new device back to the first key.
      if (rumor.pubkey === this.pk) return;
      // which key of the group this is, by the host's count, on the host's word alone: a member who brings a friend in
      // could name a number no later key ever reaches, and the friend stayed behind for good
      const kn = rumor.pubkey === body.host && Number.isInteger(body.n) && body.n > 0 && body.n < 1e6 ? body.n : null;
      const kat = Math.min(rumor.created_at, now());
      let have = this.entry(body.pub);
      if (have && rumor.pubkey === body.host && rumor.pubkey !== have.host && have.host !== this.pk && !have.r && part) {
        // whoever brought me in had named themselves the host; the group's id says who is
        this.update(body.pub, { host: body.host, r: part, kn: 0 }).catch(() => {}); // (nor is their count of keys the host's)
        have = this.entry(body.pub);
        const st = this.state.get(body.pub);
        if (st?.at) Object.assign(st, { before: st.at, at: null });
      }
      // keys from before I left that group, said no to it, or it was closed: old news, however often a relay hands
      // the wrap to a device of mine that has not read it
      // (not while I am knocking at it again: then its keys are what I asked for)
      const knocking = this.knocks().some((x) => x.pub === body.pub);
      const leftAt = Number((this.settings.get('left', {}) || {})[body.pub]) || 0;
      const asked = this.invites().find((i) => i.type === 'group' && i.pub === body.pub);
      if (!have && !knocking && !asked && leftAt) {
        // `m`: keys of a move for people who are in, no invitation; `let`: the host let me in at that second, and I have
        // not come yet. Since I left (or said no) after that, the host had not seen it: said again where the group is
        // now, so it goes on without me. Also when the keys were sent just before I left: until 0.38.2 those were old
        // news here, and the group went on with somebody who had gone
        const letAt = rumor.pubkey === body.host ? Number(body.let) || 0 : 0;
        if (letAt ? letAt <= leftAt : body.m) {
          if (rumor.pubkey === body.host && rumor.created_at > leftAt - DAY)
            await this.publish({ pub: body.pub, at, w: body.w, k: body.k, network: network || this.network, relays: [] }, KINDS.GROUP_LEAVE, '{}');
          return;
        }
        if (!letAt && rumor.created_at <= leftAt) return;
      }
      if (have) {
        if (rumor.pubkey !== have.host) return;
        // a key I have is no news, whenever it was handed out: a device that has just signed in is handed the
        // hand-outs of the last month again, newest first, and until 0.34.2 ended up writing with the oldest
        // (the keys of moves I was to be told of and was not, because the next one came right after, come along: what
        // was said there)
        const between = (Array.isArray(body.older) ? body.older : []).slice(0, MAX_PAST).filter((x) => Array.isArray(x) && isHex64(x[0]) && isHex64(x[1]) && !this.taken(x[1], body.pub));
        const missed = between.filter(([k]) => k !== have.k && !(have.keys || []).includes(k));
        if (body.k === have.k && missed.length) {
          await this.update(body.pub, {
            keys: [...new Set([...between.map(([k]) => k), ...(have.keys || [])])].filter((k) => k !== have.k).slice(0, 20),
            past: [...new Set([...between.map(([, a]) => a), ...(have.past || [])])].filter((a) => a !== addrOf(have)).slice(0, MAX_PAST),
          });
          await this.reread(body.pub);
          return this.emit();
        }
        if (body.k === have.k || (have.keys || []).includes(body.k)) return;
        // a key I do not have: the group's new one when it is later than mine, by the host's count where both
        // say it, else by its time; an earlier one is kept for reading what was written under it
        // (two devices of the host's may have made one each in the same moment: everybody takes the same of the two)
        const theirs = { kn, k: body.k, pub: body.pub, at };
        const newer = kn && Number.isInteger(have.kn) ? ahead(theirs, have) : rumor.created_at >= Math.min(Number(have.kat) || Infinity, Number(have.joined) || Infinity);
        const elsewhere = at !== addrOf(have);
        const keysWith = (...first) => [...new Set([...first, ...(have.keys || [])])].slice(0, 20);
        if (!newer) {
          await this.update(body.pub, { keys: [...new Set([...(have.keys || []), body.k])].slice(0, 20), ...(elsewhere && !(have.past || []).includes(at) ? { past: [...(have.past || []), at].slice(0, MAX_PAST) } : {}) });
          // what was written under it may be here, or on the host's lists, and could not be read until now
          await this.reread(body.pub);
          return this.emit();
        }
        await this.update(body.pub, {
          k: body.k,
          keys: keysWith(...between.map(([k]) => k).filter((k) => k !== body.k), have.k),
          kat,
          ...(elsewhere ? { at, w: body.w, past: [...new Set([...between.map(([, a]) => a), addrOf(have), ...(have.past || [])])].filter((a) => a !== at).slice(0, MAX_PAST) } : {}),
          ...(kn ? { kn } : {}),
          ...(body.invite ? { invite: String(body.invite).slice(0, 100) } : {}),
        });
        if (elsewhere) await this.resubscribe(); // the group has moved: this device goes along
        else this.resettle(body.pub); // a key a removal named may be here now
        return this.emit();
      }
      const knock = this.knocks().find((x) => x.pub === body.pub);
      if (knock && body.host !== knock.host) return; // I knocked at another host's door: nobody else answers for them
      // the group lives where its keys reached me: the network I knocked on, or the one the invitation came over
      const relays = relaysIn(body.relays);
      const entry = { pub: body.pub, ...(at === body.pub ? {} : { at }), w: body.w, k: body.k, keys: [], host: body.host, name: clip(body.name || knock?.name, NAME), invite: String(body.invite || '').slice(0, 100), network: knock?.network || network || this.network, relays: relays.length ? relays : knock?.relays || [], kat, ...(kn ? { kn } : {}), ...(part ? { r: part } : {}) };
      if (knock && rumor.pubkey === body.host) {
        // the host answered my knock: I asked, so I am in
        await this.add({ ...entry, joined: this.joinedAt(body.pub) }, { knocks: this.knocks().filter((x) => x.pub !== body.pub) });
        await this.resubscribe();
        await this.join(body.pub, knock.myName || this.alias);
        this.emit();
        for (const fn of this.joinedListeners) fn({ pub: body.pub, host: body.host, invite: entry.invite, name: entry.name });
        return;
      }
      // someone put me in without my asking: the host, or a friend who is in it; it waits for my yes
      if (rumor.pubkey !== body.host && !(await this.invitedBy(rumor.pubkey))) return;
      if (asked) {
        // the group moved on while its invitation waited for my yes: the invitation's keys follow, on the host's word
        // (its address is told by its secret: `at` is when an invitation came)
        // One that names another host without the proof that the group is theirs gives way to one that has it: anybody
        // who knows a group's id can send the first
        const proven = part && !asked.r && body.host !== asked.host;
        if (proven || (rumor.pubkey === body.host && body.host === asked.host && kn && kn > (Number(asked.kn) || 0)))
          await this.settings.set({ invites: this.invites().map((i) => (i === asked || i.id === asked.id ? { ...i, ...(proven ? { kn: 0, from: rumor.pubkey } : {}), ...entry, at: i.at, name: entry.name || i.name } : i)) });
        return;
      }
      await this.addInvite({ id: randomId(), type: 'group', ...entry, from: rumor.pubkey, at: rumor.created_at });
    } else if (rumor.kind === KINDS.ROOM_INVITE) {
      // a friend wants me in a live room: the secret travels sealed to me, never as a link anyone could pass on
      if (!(await this.invitedBy(rumor.pubkey)) || !/^[A-Za-z0-9_-]{8,200}$/.test(String(body.secret || ''))) return;
      if (rumor.created_at < now() - ROOM_INVITE_DAYS * 86_400) return;
      if (this.invites().some((i) => i.type === 'room' && i.secret === body.secret)) return;
      if ((this.settings.get('rooms', []) || []).includes(body.secret)) return; // answered already, on some device of mine
      const relays = relaysIn(body.relays);
      await this.addInvite({ id: randomId(), type: 'room', secret: String(body.secret), name: clip(body.name, NAME), relays, from: rumor.pubkey, at: rumor.created_at });
    }
  }

  /**
   * The present keys to somebody who is in and asks for them, with those of the moves in between: from the key they say
   * they have (`kid`), and only as far back as they were in without a gap.
   */
  async handAgain(g, pk, kid) {
    const last = (g.keys || []).findIndex((k) => kidOf(k) === kid);
    const owe = Number(g.owe?.[idOf(pk)]) || 0;
    const owed = last < 0 ? owe : Math.max(await this.wasIn(g, pk, last), Math.min(last, owe));
    const moved = this.isIn(g.pub, pk); // (the keys of a move, no invitation: they may be leaving at this moment)
    await this.sendKeys(pk, g, { owed, moved });
    if (!(owed < last)) return;
    // a device that has just signed in does not have what was said at those addresses yet: looked at again when it has.
    // It goes back one address after the other, each time a moment after it has read the host's word there (lookBackSoon)
    for (let i = 0; i < MAX_PAST * 2 && !this.stopped; i++) {
      await this.queue;
      await this.backing;
      if (!this.backTimer) break;
      await new Promise((r) => setTimeout(r, LOOK_BACK_AFTER));
    }
    const n = await this.wasIn(g, pk, last);
    if (n > owed && this.entry(g.pub)?.k === g.k) await this.sendKeys(pk, g, { owed: n, moved });
  }

  /**
   * At how many of the addresses before this one was this person in, going back without a gap, `most` at most? The
   * host's word there says so, or their own joining there. Whoever was put out and is in again names the key they had
   * then, and what was said while they were out is not theirs to read.
   */
  async wasIn(g, pk, most) {
    let n = 0;
    for (const from of (g.past || []).slice(0, most)) {
      // (the host's word first: of joinings there can be any number)
      const said = async (kind) => {
        for (const ev of await baseStore(this.net.db).query([{ kinds: [kind], authors: [from] }], g.network || 'hub')) {
          const inner = (await this.unseal(g, ev.content))?.inner;
          if (!inner || inner.kind !== kind || inner.pubkey !== (kind === KINDS.GROUP_JOIN ? pk : g.host) || !verifyEvent(inner)) continue;
          if (kind === KINDS.GROUP_JOIN) return true;
          const people = readJson(inner.content)?.members;
          if (Array.isArray(people) && people.some((row) => row?.[0] === pk)) return true;
        }
        return false;
      };
      if (!(await said(KINDS.GROUP_MOVE)) && !(await said(KINDS.GROUP_JOIN))) break;
      n++;
    }
    return n;
  }

  /** Somebody asks for the present keys: they are handed them a few times at most, however often they ask. */
  mayAsk(g, pk) {
    const key = `${g.pub}:${pk}`;
    const had = this.asks.get(key);
    const n = had?.at === addrOf(g) ? had.n : 0;
    if (n >= ASKS || (n && Date.now() - had.when < ASKS_APART)) return false;
    this.asks.set(key, { at: addrOf(g), n: n + 1, when: Date.now() });
    return true;
  }

  /**
   * An invitation more. Those from friends push out older ones of theirs at most; anybody can send keys of a group they
   * say is their own, so people who are no friends have a few places apart (until 0.38.2 fifty such notes pushed out
   * the real invitations, and four long ones made the settings too large for a relay).
   */
  async addInvite(invite) {
    const all = this.invites();
    const known = (i) => Boolean(this.friendCheck?.(i.from));
    const room = this.room(CROWDED_STRANGE);
    if (!known(invite) && (all.filter((i) => !known(i)).length >= MAX_STRANGE || !room)) return;
    const old = known(invite) ? all.filter(known).slice(0, -(MAX_INVITES - 1)) : [];
    await this.settings.set({ ...room, invites: [...all.filter((i) => !old.includes(i)), invite] });
    if (this.ready) for (const fn of this.inviteListeners) fn(invite);
    this.emit();
  }

  /**
   * Is there room in the chat's settings for what somebody else sends? Groups made, people put out and new keys travel
   * to my other devices in the same event, and a relay takes no large ones. Null when there is none; else what is to be
   * written along: knocks answered long ago are forgotten first. (Keys in hex take half their length once packed, and
   * a letter that is not a Latin one takes two or three bytes.)
   */
  room(limit) {
    const answered = this.answered();
    const rest = [this.list(), this.invites(), this.waiting(), this.knocks(), this.settings.get('left', {})];
    const fits = (known) => new TextEncoder().encode(JSON.stringify([rest, known]).replace(/[0-9a-f]{16,}/g, (hex) => hex.slice(hex.length / 2 - 2))).length <= limit;
    if (fits(answered)) return {};
    const few = answered.slice(-ANSWERED_FEW);
    if (few.length === answered.length || !fits(few)) return null;
    // up to when they were: a device that signs in is handed the knocks of a month again, and those are no news. Not
    // later than now, else one knock with a date to come would shut the door to everybody
    const dates = answered.slice(0, -ANSWERED_FEW).map((x) => Math.min(Number(x.split(':')[2]) || 0, now()));
    return { answered: few, answeredTo: Math.max(Number(this.settings.get('answeredTo', 0)) || 0, ...dates) };
  }

  /** A room invitation answered: its secret is remembered, so the wrap read again on another device brings nothing back. */
  roomsWith(secret) {
    return [...new Set([...(this.settings.get('rooms', []) || []), secret])].slice(-MAX_ROOMS);
  }

  /** A group left, closed or declined, by when: keys of it handed out before that are not an invitation any more. */
  leftWith(pub, when = now()) {
    // not before it was joined, whatever a clock that was ahead then has said: else the group came back by itself
    const all = Object.entries({ ...(this.settings.get('left', {}) || {}), [pub]: Math.max(when, Number(this.entry(pub)?.joined) || 0) });
    return Object.fromEntries(all.length > MAX_LEFT ? all.sort((x, y) => y[1] - x[1]).slice(0, MAX_LEFT) : all);
  }

  /** When a group is joined: after it was last left. */
  joinedAt(pub) {
    return Math.max(now(), (Number(this.leftWhen[pub]) || 0) + 1);
  }

  /** Yes to an invitation: a group is joined (keys kept, me announced); a room's secret is handed back to open it. */
  async acceptInvite(id) {
    const invite = this.invites().find((i) => i.id === id);
    if (!invite) return null;
    await this.settings.set({ invites: this.invites().filter((i) => i.id !== id), ...(invite.type === 'room' ? { rooms: this.roomsWith(invite.secret) } : {}) });
    if (invite.type === 'group') {
      if (!this.entry(invite.pub)) {
        // an invitation's `at` is when it came; where the group lives, its secret says (until 0.38.2 it was lost here:
        // whoever accepted an invitation into a group that had moved listened at its first address, alone)
        const { id: _id, type: _type, from: _from, at: _at, ...entry } = invite;
        const at = addressFor(invite.w);
        await this.add({ ...entry, ...(at === invite.pub ? {} : { at }), joined: this.joinedAt(invite.pub) });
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
    for (const pk of pks) await this.inbox.sendRumor(pk, KINDS.ROOM_INVITE, { secret, name: clip(name, NAME), relays: relays.slice(0, 3) });
  }

  /** Keys from someone who is not the host count when they are a member of that group as we see it later; for now, a friend. */
  async invitedBy(pk) {
    return Boolean(this.friendCheck?.(pk));
  }

  /**
   * The group's keys to one person, with the invite token so they can pass the link on. Resolves with how they went
   * ({ pq }): a key of a group I host that went in a plain wrap is no longer one only envelopes carried (`kq`, tend).
   */
  async sendKeys(toPk, g, { moved = false, owed = 0 } = {}) {
    const st = this.state.get(g.pub);
    // `n`: which key this is by the host's count, so a reader tells a new key from an old one handed over late.
    // No copy for my other devices: they have the keys from the account's settings.
    const n = Number.isInteger(g.kn) ? { n: g.kn } : {};
    // what they were to have of the moves before this one and may not: the read key and the address of each
    // whom I let in and who has not come yet: since when, so their device tells it from a leaving of theirs before that
    const let_ = g.host === this.pk && (g.let || []).includes(toPk) ? Number(g.letAt?.[idOf(toPk)]) || 0 : 0;
    const older = owed && g.keys?.length && g.past?.length ? { older: g.keys.slice(0, Math.min(owed, g.past.length)).map((k, i) => [k, g.past[i]]) } : {};
    const sent = await this.inbox.sendRumor(toPk, KINDS.GROUP_KEYS, { pub: g.pub, ...(g.r ? { r: g.r } : {}), ...older, ...(addrOf(g) === g.pub ? {} : { at: addrOf(g) }), w: g.w, k: g.k, host: g.host, name: st?.name || g.name || '', invite: g.invite || '', relays: this.relaysOf(g), ...n, ...(let_ ? { let: let_ } : moved ? { m: 1 } : {}) }, { self: false });
    const now_ = this.entry(g.pub);
    if (!sent?.pq && now_?.host === this.pk && now_.k === g.k && now_.kq) await this.update(g.pub, { kq: null });
    return sent;
  }

  // ---- actions ----

  /** Make a group: its keys, its info, me as the first member. Resolves with its pubkey. */
  async create(name, { myName, open = false } = {}) {
    const part = newKey();
    const w = firstSecret(this.pk, part); // the group's id says who its host is (founded)
    const k = newKey();
    // kq: the present key has gone to nobody yet in a plain wrap (see tend)
    const g = { pub: getPublicKey(hexToBytes(w)), w, k, keys: [], host: this.pk, name: clip(String(name).trim(), NAME), invite: randomId(), open, joined: now(), network: this.network, kn: 1, inviteAt: now(), bound: true, kq: kqOf(k), r: part };
    this.state.set(g.pub, { ...this.freshState(g), open });
    await this.add(g);
    await this.publishInfo(g, { name: g.name, open });
    await this.resubscribe();
    await this.join(g.pub, myName);
    return g.pub;
  }

  /** From a link: ask the host to let me in; remembered until they answer. */
  async knock({ pub, host, invite, name, myName, relays = [] }) {
    if (this.entry(pub)) return;
    const me = clip(myName || this.alias, NAME);
    // the link's hints are where the group lives, and where its host reads: the knock goes there too
    if (relays.length && hintsAllowed(this.network)) this.inbox.peers?.learnRelays?.(host, this.network, relays);
    // the knock goes out first and is remembered once a relay has it: "waiting" is said of a knock that was sent (the
    // host's post-quantum key is looked up before it can be sealed, which takes a moment a person may not stay for)
    await this.inbox.sendRumor(host, KINDS.GROUP_KNOCK, { pub, invite, name: me });
    await this.settings.set({ knocks: [...this.knocks().filter((x) => x.pub !== pub), { pub, host, invite, name: clip(name, NAME), myName: me, at: now(), network: this.network, relays }] });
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
    await this.letIn(pub, pk, this.waiting().find((r) => r.pub === pub && r.pk === pk)?.name || '');
    await this.answer(pub, pk, at);
  }

  /**
   * The host's yes to someone, asked or not: the keys, and they are waited for. Put out once, they are welcome again.
   * It stands in the line of moves (`tending`): said in the middle of one, the group left without them all the same.
   */
  async letIn(pub, pk, name = '') {
    const id = idOf(pk);
    const line = this.tending.then(async () => {
      const g = this.entry(pub);
      const st = this.state.get(pub);
      if (!g) return;
      const out = Boolean(g.barred?.[id]);
      // after whatever leaving or removal of theirs there was: that one does not count against them any more (hasGone)
      // (by their clock, which may be ahead: a date before it, and their device takes the keys for old news)
      const when = Math.max(now(), (st?.gone.get(pk) ?? -1) + 1, Math.min(Number(g.went?.[id]) || 0, now() + DAY) + 1, (Number(g.barred?.[id]) || 0) + 1);
      // should the group move before they have come, they are handed the keys once more
      const list = [...(g.let || []).filter((x) => x !== pk), pk].slice(-MAX_AWAITED);
      const crowded = new Set((g.let || []).filter((x) => !list.includes(x)).map(idOf)); // nobody waits for them any more: they ask again
      const names = { ...(g.letAs || {}), ...(name ? { [id]: clip(name, NAME) } : {}) };
      // (`due` until they are sent: this page may go away while it looks for the person's key)
      await this.update(pub, { ...(out ? withBack(g, pk, now()) : {}), due: [...(g.due || []).filter((x) => idOf(x) !== id && !crowded.has(idOf(x))), pk], let: list, letOld: (g.letOld || []).filter((x) => x !== pk), letAs: awaitedOf(names, list), letAt: awaitedOf({ ...(g.letAt || {}), [id]: when }, list), went: Object.fromEntries(Object.entries(g.went || {}).filter(([x]) => x !== id)) });
      // said where the group is, so the others' devices take them for one of them again, before they come
      if (out) await this.publish(this.entry(pub) || g, KINDS.GROUP_MOVE, JSON.stringify({ back: [id] }));
      this.resettle(pub);
    });
    this.tending = line.catch(() => {});
    await line;
    const g = this.entry(pub);
    if (!g) return;
    // their removal has been said here and the group has not moved yet: these keys would open a group whose others take
    // nothing from them. It moves first, and they are handed the new ones (until 0.38.2 they stayed out for good)
    if (this.promised(g, this.state.get(pub), pk)) return this.tendSoon(pub);
    const handed = (cur) => ({ due: (cur.due || []).filter((x) => idOf(x) !== id) });
    try {
      await this.sendKeys(pk, g);
      const cur = this.entry(pub);
      if (cur && cur.k === g.k) await this.update(pub, handed(cur));
    } catch (err) {
      const cur = this.entry(pub);
      if (cur) await this.update(pub, { ...this.letWithout(cur, pk), ...handed(cur) }); // they were not handed anything: nobody is waited for
      throw err;
    }
  }

  /** What of the entry says who is awaited, without this person. */
  letWithout(g, pk) {
    const rest = (g.let || []).filter((x) => x !== pk);
    return { let: rest, letOld: (g.letOld || []).filter((x) => x !== pk), letAs: awaitedOf(g.letAs, rest), letAt: awaitedOf(g.letAt, rest) };
  }

  /** Has this person gone, and not been let in again since? */
  hasGone(g, st, pk) {
    return st.gone.has(pk) && !(Number(g.letAt?.[idOf(pk)]) > st.gone.get(pk));
  }

  /** A removal said here (of this person, or of anybody) that names a key I have not made yet: the group still has to move. */
  promised(g, st, pk = null) {
    const open = (fence) => Boolean(fence?.after) && this.keyAge(g, fence.after) === Infinity;
    return Boolean(st) && (pk ? open(st.fences.get(pk)) : [...st.fences.values()].some(open));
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

  /**
   * A member brings friends in directly: they get the keys from me and need not knock. Not someone the host has put
   * out, whom the others' devices would not show; the host's own invitation lets them in again. Resolves with whom it
   * went to; where one of them could not be invited, it fails with that and says whom it went to (`sent`).
   */
  async invite(pub, pks) {
    const g = this.entry(pub);
    const st = this.state.get(pub);
    if (!g) throw new Error('not in this group');
    // side by side: everybody is written down before the first look for somebody's key is over (this page may go away),
    // and one whose key has changed keeps nobody else from being invited
    const all = pks.filter((pk) => g.host === this.pk || !st || !this.barredIn(g, st, pk));
    const how = await Promise.allSettled(all.map((pk) => (g.host === this.pk ? this.letIn(pub, pk) : this.sendKeys(pk, g))));
    const sent = all.filter((_, i) => how[i].status === 'fulfilled');
    const failed = how.find((x) => x.status === 'rejected');
    if (failed) throw Object.assign(failed.reason, { sent });
    return sent;
  }

  async join(pub, myName) {
    const g = this.entry(pub);
    if (!g) throw new Error('not in this group');
    await this.publish(g, KINDS.GROUP_JOIN, JSON.stringify({ name: clip(myName || this.alias, NAME) }));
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
    const said = await this.publish(g, KINDS.GROUP_LEAVE, '{}').catch(() => null);
    await this.gone(pub, 'left', said?.created_at); // the date the host reads: with a later one here, an invitation right after it would be old news
  }

  /**
   * The host puts someone out: everyone marks them gone, their device drops the group, and the rest move on without
   * them. What is asked for is written down first (`putOut`, `barred`): a page that goes away before the rest is done
   * leaves it to the next one, and two people put out one after the other go with one move or two, never one of them
   * not at all. The invite token goes too: with it an open door would let them in under another key.
   */
  async kick(pub, pk) {
    const g = this.entry(pub);
    if (!this.isHost(pub)) throw new Error('only the host removes');
    if (!isHex64(pk) || pk === this.pk) return;
    const kept = this.update(pub, {
      ...withBarred(g, pk, now()),
      putOut: [...new Set([...(g.putOut || []), pk])],
      ...this.letWithout(g, pk),
      ...this.newToken(g),
    });
    this.emit();
    await this.caughtUp(pub); // who is in, and what was said, as far as the relays know: the others take it along
    await this.queue;
    const made = this.tending.then(() => this.tend(pub, { waited: true }));
    this.tending = made.catch(() => {}); // the line of keys goes on whatever became of this one
    await kept;
    await made;
  }

  /** A new token for the link, and when it was made: of two devices' tokens the later one counts. */
  newToken(g) {
    return { invite: randomId(), inviteAt: Math.max(now(), (Number(g.inviteAt) || 0) + 1) };
  }

  /** The relays have answered about a group, or a moment has passed (offline, a slow one). */
  async caughtUp(pub, ms = CAUGHT_WAIT) {
    const caught = this.caughtOf(this.entry(pub));
    if (this.heard && (!caught || caught.heard)) return;
    let t;
    await Promise.race([Promise.all([caught?.promise, this.settings.heard]), new Promise((r) => (t = setTimeout(r, ms)))]);
    clearTimeout(t);
  }

  /**
   * A group of mine may need a new key (someone left, a removal, a page start): looked at a moment later, once. What
   * arrives meanwhile puts it off, but not for long: until 0.38.2 one timer served all groups and waited for quiet as
   * long as it took, so somebody who had left and sent the old address anything every half second read on for ever.
   */
  tendSoon(pub, after = TEND_AFTER) {
    if (this.stopped) return;
    const cur = this.tendFor.get(pub) || { since: Date.now(), timer: null };
    clearTimeout(cur.timer);
    cur.timer = setTimeout(
      () => {
        this.tendFor.delete(pub);
        this.tending = this.tending.then(() => this.tend(pub)).catch(() => {});
      },
      Math.max(0, Math.min(after, cur.since + TEND_MOST - Date.now())),
    );
    cur.timer.unref?.();
    this.tendFor.set(pub, cur);
  }

  /**
   * The host's look at a group: is somebody to be put out, or has somebody gone since it came to where it is? Then
   * the others get new keys at a new address. Not before this device knows what the account says, has been told all
   * that the relays hold of who is in, and knows who that is: whoever it does not know of would be left behind. A
   * removal is said at once all the same, so nothing more by them is shown (`waited`: the host asked for one and has
   * waited long enough). A device of the host's that had just signed in made a key for every leave there ever was
   * until 0.34.2, and gave them to nobody.
   */
  async tend(pub, { waited = false } = {}) {
    if (this.stopped || !this.isHost(pub) || !this.state.has(pub)) return;
    if (!this.heard) return void this.known.then(() => this.tendSoon(pub));
    const caught = this.caughtOf(this.entry(pub));
    if (!caught) return;
    if (!caught.heard) caught.promise.then(() => this.tendSoon(pub));
    if (!caught.heard && !waited) return;
    await this.queue; // what is being handled this moment
    const g = this.entry(pub);
    const st = this.state.get(pub);
    if (this.stopped || !g || !st || st.closed) return;
    if (st.at !== addrOf(g)) return this.resubscribe().then(() => this.tendSoon(pub)); // it moved, by another device of mine
    this.fromEntry(g, st);
    // somebody let in again, by a version that does not say so to the others, or by a page that went away before it did
    const lifted = Object.keys(g.back || {}).filter((id) => st.barred.has(id) && !g.barred?.[id]);
    if (lifted.length) await this.publish(g, KINDS.GROUP_MOVE, JSON.stringify({ back: lifted }));
    const out = Boolean(g.putOut?.length) || this.promised(g, st);
    // the host's word is gone, and the entry has not room for everybody: whoever is to be put out does not stay for that.
    // Those it does not name, and whose joining is gone too, ask for the keys and stand at the door
    if (out && caught.heard && st.looked && !this.knowsWho(pub)) this.fromEntry(g, st, true);
    if (caught.heard && st.looked && this.knowsWho(pub)) {
      // gone before 0.38, when the group stayed where it was: they still hold the secret of its address, so it moves once
      const stayed = !g.at && (Object.keys(g.out || {}).length > 0 || Number(g.outAt) > 0);
      const left = this.uncovered(pub);
      // told once more, with the key made after this one: the first removal named the key they were then handed
      const leaked = [...st.leaked].filter((pk) => !(g.putOut || []).includes(pk));
      if (leaked.length) await this.update(pub, { putOut: [...(g.putOut || []), ...leaked] });
      if (out || leaked.length || stayed) await this.move(pub);
      else if (left.length && st.read && this.mayMove(g)) await this.move(pub, { left: true });
      else if (g.due?.length || g.was) this.handOut(pub); // a page that went away in the middle of it
      await this.keepWho(pub);
    } else await this.sayOut(g, st); // (or the relays do not have my word on who is in any more: the group stays where it is)
    // a group of mine from before 0.35: its info is said once more, naming the group, and from then on an info or a
    // removal that names no group is no word of mine (a member could copy one over from another group of mine)
    const now_ = this.entry(pub);
    if (now_ && !now_.bound) {
      const cur = this.state.get(pub);
      await this.publishInfo(now_, { name: cur?.name || now_.name, open: Boolean(cur?.open) });
      await this.update(pub, { bound: true });
    }
    // in a line of its own: both ask relays and look for people's keys, and until 0.38.2 a removal stood behind that
    this.minding = this.minding.then(() => this.findWord(pub)).then(() => this.keepWord(pub)).then(() => this.sealKey(pub)).then(() => this.mend(pub)).catch(() => {});
  }

  /**
   * Who is in, as the host's entry has it: people whose joining is on no relay any more (whoever is in can have it
   * deleted), or lies behind more than was read. `enough`: also when the entry had no room for all of them.
   */
  fromEntry(g, st, enough = false) {
    const who = g.who?.at === st.at && Array.isArray(g.who.in) ? g.who : null;
    if (!who || !(Number(who.n) > 0)) return;
    const kid = kidOf(g.k);
    for (const pk of who.in) if (isHex64(pk) && !st.joins.has(pk)) st.joins.set(pk, { at: 0, kid, name: st.names.get(pk) || '' });
    if (enough || Number(who.n) === who.in.length) {
      this.begin(g, st);
      st.rostered = true;
      st.whole = true;
    }
    this.resettle(g.pub);
  }

  /** The entry says who is in the group. */
  async keepWho(pub) {
    const g = this.entry(pub);
    const st = this.state.get(pub);
    if (!g || !st || st.at !== addrOf(g) || !st.looked || !this.knowsWho(pub)) return;
    const people = [...st.members].filter(([pk, m]) => !m.left && !g.barred?.[idOf(pk)]).map(([pk]) => pk);
    const who = this.whoFor(g, st.at, people, [...(this.lastWord(st)?.got.values() || [])]);
    if (JSON.stringify(who) !== JSON.stringify(g.who ?? null)) await this.update(pub, { who });
  }

  /**
   * Who is in, for the entry: { at: <the address>, in: [people], h: how many of them, the first, the host let in
   * themselves, n: how many there are in all, ids: [the events of the host's word that says it, when there are more] }.
   * Whoever is in it keeps their place, and the host's own come first: a member who brings a hundred made-up people
   * pushes nobody out (until 0.38.2 thirty of them emptied it).
   */
  whoFor(g, at, people, ids = []) {
    const had = Array.isArray(g.who?.in) ? g.who.in : [];
    const own = new Set([g.host, ...had.slice(0, Number(g.who?.h) || 0)]);
    const here = new Set(people);
    const all = [...had.filter((pk) => here.has(pk)), ...people.filter((pk) => !had.includes(pk)).sort()];
    const row = [...all.filter((pk) => own.has(pk)), ...all.filter((pk) => !own.has(pk))];
    const hosted = this.list().filter((x) => x.host === this.pk).length || 1;
    const kept = row.slice(0, Math.max(KEPT_LEAST, Math.min(KEPT_MOST, Math.floor(KEPT_ALL / hosted))));
    return { at, in: kept, h: kept.filter((pk) => own.has(pk)).length, n: row.length, ...(row.length > kept.length && ids.length ? { ids: ids.slice(0, 50) } : {}) };
  }

  /** Somebody the host let in has come: their place in the entry is before those whom members brought (or an open door let in). */
  withOwn(g, pk) {
    const who = g.who?.at === addrOf(g) && Array.isArray(g.who.in) ? g.who : { at: addrOf(g), in: [], h: 0, n: 0 };
    const h = Number(who.h) || 0;
    if (who.in.slice(0, h).includes(pk)) return {};
    const rest = who.in.filter((x) => x !== pk);
    return { who: { ...who, in: [...rest.slice(0, h), pk, ...rest.slice(h)], h: h + 1, n: who.n && !who.in.includes(pk) ? who.n + 1 : who.n } };
  }

  /**
   * A device of the host's that has not found the host's word on who is in, and whose entry has not room for everybody:
   * each relay of the group's network is asked for it. When every one of them has answered and none has it, it is gone
   * for good, and the group goes on with those the entry names: else the host saw nobody, and a group somebody has left
   * never moved. A relay that is not there may still have it, so then nothing is taken for known.
   */
  async findWord(pub) {
    const g = this.entry(pub);
    const st = this.state.get(pub);
    const pool = whole(this.net.pool);
    if (this.stopped || !g || !st || g.host !== this.pk || st.closed || st.at !== addrOf(g) || !st.looked || this.knowsWho(pub) || g.who?.at !== st.at || !pool.fetchFrom) return;
    if (now() - (Number(g.movedAt) || 0) < this.wordAfter || Date.now() - st.findAt < WORD_AGAIN * 1000) return;
    st.findAt = Date.now();
    const urls = pool.urlsOf(g.network || 'hub');
    const all = await Promise.all(urls.map((url) => this.ask(url, g, st, g.who.ids)));
    await this.queue;
    if (this.stopped || !urls.length || all.includes(null) || this.knowsWho(pub) || this.state.get(pub) !== st || st.at !== addrOf(this.entry(pub) || {})) return;
    this.fromEntry(this.entry(pub), st, true);
    this.tendSoon(pub);
  }

  /** What one relay has of the host's words at a group's address, taken into the store; null when it did not answer. */
  async ask(url, g, st, ids = []) {
    const got = await whole(this.net.pool).fetchFrom(url, [{ kinds: [KINDS.GROUP_MOVE], authors: [st.at] }, ...(ids?.length ? [{ ids }] : [])], { strict: true }).catch(() => null);
    for (const ev of got || []) await Promise.resolve(baseStore(this.net.db).put(ev, g.network || 'hub')).catch(() => {});
    return got;
  }

  /**
   * Whoever is in holds the address's secret, and can have the relays delete the host's word on who is in. A device
   * that signs in then knows of nobody there, nor whom the host has put out, and keeps back what everybody but the host
   * says. So a device of the host's asks for that word, for whom it let in again since, and for the joining of those
   * who have come since, on a page's start and now and then; when one of them is on no relay any more it says once more
   * who is in. A relay's silence is no answer, and what has only just been said may still be on its way.
   */
  async keepWord(pub) {
    const g = this.entry(pub);
    const st = this.state.get(pub);
    const pool = whole(this.net.pool);
    if (this.stopped || !g || !st || g.host !== this.pk || st.closed || st.at !== addrOf(g) || st.at === g.pub || !st.looked || !this.knowsWho(pub) || !pool.fetchFrom) return;
    let word = this.lastWord(st);
    if (Date.now() - st.wordAt < WORD_AGAIN * 1000 || (word && now() - word.when < this.wordAfter)) return;
    st.wordAt = Date.now();
    const urls = pool.urlsOf(g.network || 'hub');
    let answered = 0;
    if (!word) {
      // (whatever a relay has at this address is no word of the host's before it has been read)
      for (const url of urls) if (await this.ask(url, g, st)) answered++;
      await this.queue;
      word = this.lastWord(st);
      if (word || !answered) return;
    } else {
      // the newest, and the newest that says what counts of the address before: they are not the same when a device said
      // the one again that did not know the other
      const told = this.lastWord(st, true);
      const backs = [...st.backs].filter(([one]) => !g.barred?.[one]).map(([, id]) => id);
      const since = this.members(pub)
        .filter((m) => !m.me && !word.people.has(m.pk))
        .map((m) => st.joins.get(m.pk));
      const joins = since.filter((join) => join?.id && now() - join.at >= this.wordAfter).map((join) => join.id);
      const wanted = [...new Set([...word.got.values(), ...(told?.got.values() || []), ...backs, ...joins.slice(0, 200)])];
      const there = new Set();
      for (const url of urls) {
        const got = await pool.fetchFrom(url, [{ ids: wanted }], { strict: true }).catch(() => null);
        if (!got) continue;
        answered++;
        for (const ev of got) there.add(ev.id);
      }
      // (somebody known from the entry alone: this device has seen no joining of theirs, and neither will another)
      if (!answered || (wanted.every((id) => there.has(id)) && !since.some((join) => !join?.id))) return;
    }
    const cur = this.entry(pub);
    if (this.stopped || !cur || addrOf(cur) !== st.at) return;
    const told = this.lastWord(st, true);
    const lists = [...st.lists.values()].filter((l) => told && l.from === told.from);
    const real = lists.some((l) => l.got.size >= l.n) ? { from: told.from, key: told.key, ids: [...new Set(lists.flatMap((l) => [...l.ids]))] } : { again: 1, ids: [] };
    await this.sayWho(cur, this.members(pub), { ...real, back: Object.keys(cur.back || {}).filter((one) => !cur.barred?.[one]) });
    await this.publishInfo(cur, { name: st.name || cur.name, open: Boolean(st.open) });
    await this.keepWho(pub);
  }

  /**
   * The host's word at an address on who is in and whom they have put out, in as many parts as it takes. `ids`: the
   * events of the address before (`from`) that are real, `key` the read key used there last; `again`: said once more
   * by a device that does not know them; `back`: whom the host has let in again at this address.
   */
  async sayWho(g, members, { from = '', key = '', ids = [], again = 0, back = [] }) {
    // those longest known first: a reader keeps count of so many people only
    const known = new Set(this.entry(g.pub)?.who?.in || []);
    const people = [...members.filter((m) => m.me || known.has(m.pk)), ...members.filter((m) => !m.me && !known.has(m.pk))];
    const parts = Math.max(1, Math.ceil(ids.length / LIST_CHUNK), Math.ceil(people.length / ROSTER_CHUNK));
    const b = randomId();
    for (let i = 0; i < parts; i++)
      await this.publish(
        g,
        KINDS.GROUP_MOVE,
        JSON.stringify({
          ...(from ? { from, key } : {}),
          ...(again ? { again } : {}),
          b,
          i,
          n: parts,
          ids: ids.slice(i * LIST_CHUNK, (i + 1) * LIST_CHUNK).join(''),
          members: people.slice(i * ROSTER_CHUNK, (i + 1) * ROSTER_CHUNK).map((m) => [m.pk, m.as, m.since]),
          ...(i === 0 && Object.keys(g.barred || {}).length ? { barred: Object.keys(g.barred) } : {}),
          ...(i === 0 && back.length ? { back } : {}),
        }),
      );
  }

  /** Somebody left: not more than a few moves an hour, else one member with made-up people who come and go could have the group move without end, and its history lost on the way. */
  mayMove(g) {
    const lately = (g.moves || []).filter((t) => now() - t < 3600);
    if (lately.length < LEAVE_MOVES) return true;
    setTimeout(() => this.tendSoon(g.pub), (Math.min(...lately) + 3601 - now()) * 1000).unref?.();
    return false;
  }

  /** The people I am putting out, said at the address the group is at, each naming the key I make next (`after`). */
  async sayOut(g, st) {
    const after = kidOf(this.nextKeys(g).k);
    for (const pk of g.putOut || []) {
      if (st.fences.get(pk)?.after === after) continue; // said already
      const inner = await this.publish(g, KINDS.GROUP_KICK, JSON.stringify({ pk, after }));
      this.hasLeft(st, pk, inner.created_at);
      st.fences.set(pk, { at: inner.created_at, after });
      this.settle(g, st, pk);
    }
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
    const control = [...(this.lastWord(st)?.got.values() || st.words)][0]; // the newest: one before it may be gone (keepWord)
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
    return { key: [g.k, ...(g.keys || [])].find((k) => kidOf(k) === opened.kid), events: out };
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
    if (now() - (Number(g.kqTry) || 0) < SEAL_AGAIN || !this.state.get(pub)?.looked || !this.knowsWho(pub)) return;
    const others = this.members(pub).filter((m) => !m.me);
    if (!others.length) return;
    for (const m of others) if (!(await pq.keyOf(m.pk).catch(() => null))) return; // someone without a key: later
    const line = this.tending.then(async () => {
      if (this.stopped || this.entry(pub)?.k !== g.k) return; // it has moved meanwhile
      await this.update(pub, { kqTry: now() });
      await this.move(pub);
    });
    this.tending = line.catch(() => {});
    await line;
  }

  /**
   * The people gone from a group of mine since it came to where it is: they were in, or let in, said that they leave,
   * and are not in again. Whoever has gone holds the present keys, whatever date their leaving carries (until 0.38.2 a
   * date compared with it decided, and dates are the writer's to choose); a leaving by somebody nobody knew counts
   * for nothing.
   */
  uncovered(pub) {
    const g = this.entry(pub);
    const st = this.state.get(pub);
    if (!g || !st || st.closed) return [];
    return [...st.gone.keys()].filter((pk) => pk !== this.pk && this.hasGone(g, st, pk) && (st.joins.has(pk) || (g.let || []).includes(pk)) && !(st.members.get(pk) && !st.members.get(pk).left));
  }

  /**
   * What the group has after this: its next read key and the secret of its next address, the same on every device of
   * the host's: from the second secret and the key before; from the host's own key where there is no second secret
   * (until 0.38.2 at random, and two devices answering the same leave took the group to two places).
   */
  nextKeys(g) {
    const from = kidOf(g.k);
    const make = (what) => bytesToHex(this.root ? rootKey(this.root, `${what}/v1/${g.pub}/${from}`) : rootKey(this.sk, `no-second-secret/${what}/v1/${g.pub}/${from}`));
    const w = make('group-at');
    return { k: make('group'), w, at: addressFor(w) };
  }

  /**
   * The group moves: a new address and a new read key, for everyone still in. At the new address the host first says
   * who is in, whom the host has put out, and which of the old one's events are real, then
   * the info; only then does the entry change, so a page that goes away before that has changed nothing, and one that
   * goes away after it hands out the keys on the next page (`due`).
   */
  async move(pub, { left = false } = {}) {
    const g = this.entry(pub);
    const st = this.state.get(pub);
    if (!g || !st || g.host !== this.pk || st.closed || st.at !== addrOf(g)) return;
    const { k, w, at } = this.nextKeys(g);
    const from = addrOf(g);
    // what counts is written down before a removal is said: whatever they date back afterwards is not on the list
    const good = [...st.good];
    const gone = this.uncovered(pub);
    await this.sayOut(g, st);
    for (const pk of (g.putOut || []).filter((x) => (g.due || []).some((y) => idOf(y) === idOf(x)))) await this.tellOut(g, pk);
    // the key's number: one more than the last (a group from before 0.34.2 starts counting at the keys it has kept)
    const kn = Math.max(Number(g.kn) || 0, (g.keys || []).length + 1) + 1;
    const members = this.members(pub);
    // people let in who have not come yet get the new keys too: those they were sent open an address nobody reads. For
    // a day (two people may leave within a minute), and once in any case: who has not come by then asks again, and
    // nobody holds the keys unseen for good
    const tooLong = (pk) => (g.letOld || []).includes(pk) && (Number(g.letAt?.[idOf(pk)]) || 0) < now() - DAY;
    const awaited = (g.let || []).filter((pk) => !this.hasGone(g, st, pk) && !g.barred?.[idOf(pk)] && !tooLong(pk) && !members.some((m) => m.pk === pk));
    const there = { ...g, at, w, k };
    // the newest, and in any case its words on earlier moves: without them nobody could go further back than here
    const words = good.filter((id) => st.words.has(id));
    const ids = [...words, ...good.filter((id) => !st.words.has(id)).slice(words.length - MAX_LISTED)];
    await this.sayWho(there, members, { from, key: kidOf(g.k), ids });
    await this.publishInfo(there, { name: st.name || g.name, open: Boolean(st.open), expire: st.expire });
    const cur = this.entry(pub);
    if (!cur || addrOf(cur) !== from) return; // gone, or another device of mine was first
    // whoever has come in, or was let in (on another device of mine, too), while this was being said
    const here = this.state.get(pub) === st && st.at === from ? this.members(pub).map((m) => m.pk) : [];
    const late = [...new Set([...(cur.let || []), ...here])].filter((pk) => pk !== this.pk && !(g.let || []).includes(pk) && !cur.barred?.[idOf(pk)] && !members.some((m) => m.pk === pk));
    const waited = [...awaited, ...late].slice(0, MAX_AWAITED * 2); // (made-up people could come by the hundred in this moment)
    const due = [...members.filter((m) => !m.me).map((m) => m.pk), ...waited];
    await this.update(pub, {
      at,
      w,
      k,
      keys: [g.k, ...(g.keys || [])].slice(0, 20),
      past: [from, ...(g.past || [])].slice(0, MAX_PAST),
      out: {}, // (kept by versions before 0.38.2: whose leaving the key came after)
      outAt: 0,
      kn,
      kq: kqOf(k), // it has gone to nobody yet: a hand-out in a plain wrap clears this (sendKeys)
      due: due.length > KEEP_ROSTER ? due.map(idOf) : due, // (the settings are one event, and a relay takes no large ones)
      // whoever was still to be handed the keys before these may never get them: they are handed the older ones along
      owe: Object.fromEntries((g.due || []).filter((x) => due.some((pk) => idOf(pk) === idOf(x))).map((pk) => [idOf(pk), Math.min(MAX_PAST, (Number(g.owe?.[idOf(pk)]) || 0) + 1)])),
      let: waited,
      letOld: awaited,
      letAs: awaitedOf(cur.letAs, waited),
      letAt: awaitedOf({ ...Object.fromEntries(late.map((pk) => [idOf(pk), now()])), ...(cur.letAt || {}) }, waited),
      who: this.whoFor(cur, at, members.map((m) => m.pk)),
      movedAt: now(),
      // whom a copy of the entry from before still waits for, and they have gone; and when, for whoever lets them in again (letIn)
      went: withWent(cur.went, gone.filter((pk) => !late.includes(pk)).map((pk) => [pk, st.goneSeen.get(pk) || now()])),
      putOut: (cur.putOut || []).filter((pk) => !(g.putOut || []).includes(pk)), // one more asked for meanwhile stays
      moves: left ? [...(g.moves || []).filter((t) => now() - t < 3600), now()] : g.moves || [],
      was: { at: from, w: g.w, k: g.k, name: st.name || g.name || '', expire: st.expire || 0 },
      bound: true,
    });
    await this.resubscribe();
    this.handOut(pub);
    if (this.entry(pub)?.putOut?.length) this.tendSoon(pub);
    this.emit();
  }

  /**
   * The present keys to everyone who is to have them, one by one; those they did not reach (a friend whose key
   * changed) stay `due`. Then the word at the address left behind that the group has moved: a member whose keys got
   * lost asks for them. In a line of its own: this takes a look for each person's key and a relay's answer, and the
   * next removal must not wait for it. When the group moves on meanwhile, by this device or another of the host's,
   * it ends here: whoever is still to be handed keys gets those of the new address, if they are still in.
   */
  handOut(pub) {
    this.handing = this.handing.then(() => this.handOutNow(pub)).catch(() => {});
    return this.handing;
  }

  /** Somebody put out who was not handed the present keys any more is told where they still are: their device drops the group. */
  async tellOut(g, pk) {
    const was = g.was;
    if (was && isHex64(was.w) && isHex64(was.k)) await this.publish({ ...g, at: was.at, w: was.w, k: was.k }, KINDS.GROUP_KICK, JSON.stringify({ pk, after: kidOf(g.k) }));
  }

  async handOutNow(pub) {
    const first = this.entry(pub);
    if (!first || first.host !== this.pk) return;
    const here = () => {
      const g = this.entry(pub);
      return !this.stopped && g && addrOf(g) === addrOf(first) ? g : null;
    };
    const due = first.due || [];
    const done = new Set(); // whoever is not among them stays on the list: their keys did not go out, or they were let in meanwhile
    const rest = () => (this.entry(pub)?.due || []).filter((x) => !done.has(idOf(x)));
    for (let i = 0; i < due.length; i += HAND_AT_ONCE) {
      const g = here();
      if (!g) return;
      const st = this.state.get(pub);
      const byId = new Map([...(st?.joins.keys() || []), ...(g.let || [])].map((pk) => [idOf(pk), pk]));
      await Promise.all(
        due.slice(i, i + HAND_AT_ONCE).map(async (x) => {
          const pk = isHex64(x) ? x : byId.get(x);
          const gone = pk && st && (this.hasGone(g, st, pk) || (st.members.get(pk)?.left && !(g.let || []).includes(pk)));
          let sent = true;
          if (pk && g.barred?.[idOf(pk)]) await this.tellOut(g, pk); // put out while the group moved: their device is still at the address before
          else if (pk && !gone) sent = await this.sendKeys(pk, g, { moved: true, owed: Number(g.owe?.[idOf(pk)]) || 0 }).then(() => true, () => false);
          if (sent) done.add(idOf(x));
        }),
      );
      // a page may go away in the middle of a large group: the next one goes on from about here
      if (i + HAND_AT_ONCE < due.length && here()) await this.update(pub, { due: rest() });
    }
    const g = here();
    if (!g) return;
    if (due.length) await this.update(pub, { due: rest(), owe: awaitedOf(g.owe, rest()) });
    const was = g.was;
    if (!was || !isHex64(was.w) || !isHex64(was.k)) return;
    const word = { name: was.name || '', host: g.host, closed: false, open: false, moved: true, ...(was.expire ? { expire: was.expire } : {}) };
    await this.publish({ ...g, at: was.at, w: was.w, k: was.k }, KINDS.GROUP_INFO, JSON.stringify(word), { addressable: true });
    if (here()) await this.update(pub, { was: null });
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
    await this.update(pub, this.newToken(this.entry(pub)));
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

  async gone(pub, why, when = now()) {
    const g = this.entry(pub);
    const name = this.state.get(pub)?.name || g?.name || '';
    const left = this.leftWith(pub, when);
    this.state.delete(pub);
    this.best.delete(pub);
    this.leftWhen[pub] = left[pub];
    if (this.heard) await this.settings.set({ groups: this.list().filter((x) => x.pub !== pub), left });
    else this.keepEarly(pub, null, left[pub]);
    await this.net.db.removeConversation(pub);
    const others = new Set(this.list().flatMap((x) => [x.pub, addrOf(x), ...(x.past || [])]));
    for (const address of new Set([pub, ...(g ? [addrOf(g), ...(g.past || [])] : [])])) {
      if (others.has(address)) continue; // another group of mine is there too, by somebody's word
      await this.net.db.removeByAuthor(address).catch(() => {});
      whole(this.net.sync).unwatch?.(address);
    }
    for (const fn of this.goneListeners) fn({ pub, name, why });
    this.emit();
  }

  /** A change to a group's entry: into the account's settings, or, while those may still be on their way, kept apart (keepEarly). */
  update(pub, patch) {
    const cur = this.entry(pub);
    if (!cur) return Promise.resolve();
    const entry = { ...cur, ...patch };
    this.best.set(pub, entry); // what I change myself is what this device knows
    if (!this.heard) return Promise.resolve(this.keepEarly(pub, entry));
    return this.settings.set({ groups: this.list().map((g) => (g.pub === pub ? entry : g)) });
  }

  /** A group more; `also`: what changes in the settings with it. */
  add(entry, also = {}) {
    this.best.set(entry.pub, entry);
    if (this.heard) return this.settings.set({ ...also, groups: [...this.list().filter((g) => g.pub !== entry.pub), entry] });
    if (Object.keys(also).length) this.settings.set(also).catch(() => {});
    return Promise.resolve(this.keepEarly(entry.pub, entry));
  }

  /** The listeners are told once for all that comes in a moment. */
  emitSoon() {
    if (this.emitting) return;
    this.emitting = true;
    this.after(20, () => {
      this.emitting = false;
      this.emit();
    });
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

