// The hub's runtime, one per page: the relay pool, the event store, the
// outbox, the account's suite settings (language, theme, hidden apps), its
// people and its block list. bootKiwi() is what a React page calls first;
// the hooks in hooks.ts read from the Kiwi it returns, and every change
// that matters to the UI goes through kiwi.emit().

import {
  adoptRoot,
  announceRoot,
  changePassword as changeAccountPassword,
  forgetIdentity,
  ID_KEY,
  loadIdentity,
  newRoot,
  onRoot,
  saveIdentity,
  secureAccount as secureAccountEntry,
} from '../shared/account.js';
import { contentNetworkOf, MOUNT_IDS, networkOfPage, orderedMounts, spaceOfPage } from '../shared/apps.js';
import { Audiences } from '../shared/audiences.js';
import { normalizeServer } from '../shared/blossom.js';
import { DirectMessages } from '../shared/chat.js';
import { deviceId, deviceName } from '../shared/device.js';
import { DISTRIBUTION } from '../shared/distribution.js';
import { isHex64, KINDS, sign } from '../shared/events.js';
import { Groups } from '../shared/groups.js';
import { fetchIceLogin, iceList, loadHubConfig } from '../shared/hubconfig.js';
import { currentLanguage, initI18n, LANGUAGES, savedLanguage, setLanguage, t } from '../shared/i18n.js';
import { BlockList } from '../shared/moderation.js';
import { ICE_SERVERS } from '../shared/p2p.js';
import { PeerNetworks } from '../shared/peers.js';
import { People } from '../shared/people.js';
import { PostQuantum } from '../shared/pq.js';
import { hintsAllowed, RelayLists } from '../shared/relaylists.js';
import { RelayPool, savedNetworks } from '../shared/relays.js';
import { AccountSettings, migrateStray, reclaimLocked, secondForm } from '../shared/settings.js';
import { Spaces, spaceById } from '../shared/spaces.js';
import { Standing, standingRule } from '../shared/standing.js';
import { LocalStore } from '../shared/store.js';
import { Sync } from '../shared/sync.js';
import { applyTheme, setAccent, setTheme, watchDeviceSettings } from '../shared/theme.js';
import { store, watchStorage } from '../shared/util.js';
import { guardVault } from '../shared/vaultkeys.js';
import { clearKept } from '../shared/wipe.js';
import { toast } from './toast';

export interface Identity {
  sk: string;
  pk: string;
  alias: string | null;
  /** with an account: the lookup pubkey of the username and password (the account entry's address) */
  accountPk?: string | null;
  /** the account entry's form: 2 today (the key is its author, so the key can retire it), 1 the first form */
  accountVersion?: 1 | 2;
  /** pasted by the person (nsec, ncryptsec or hex), not made here */
  imported?: boolean;
  created?: number;
  /** when this device took the key: a sign-out of other devices asked before this leaves it be */
  since?: number;
  /** the second secret (shared/account.js): what the person seals to themselves and their post-quantum key come from it */
  root?: string;
}

/**
 * Where this device stands with the second secret: `ok` it has it; `offer` an account from before 0.33 that gets it
 * with its password; `pending` a device key that gets one after its first sync; `needed` the key has one on another
 * device (its settings moved, or it published a post-quantum key) and this device must be given it; `conflict` this
 * device's does not open the key's settings.
 */
export type RootState = 'ok' | 'offer' | 'pending' | 'needed' | 'conflict';

export interface Net {
  db: any;
  pool: any;
  sync: any;
}

export interface KiwiOptions {
  /** the page: 'hub', 'settings' or a mount id */
  current?: string;
  /** path to the site root from this page */
  base?: string;
  /** the icon sprite's URL from this page */
  sprite?: string;
  /** catalog folders, ending in '/' */
  dirs?: string[];
}

// On every page of the hub: a vault record that another takes the place of is kept, whichever part of the page is
// the first to read the new version of the settings (shared/vaultkeys.js).
guardVault();

export class Kiwi {
  /** this page's content network, seen from its mount: a public mount's events go to the public relays alone, a space's to the space's */
  readonly net: Net;
  /** the hub's own network, where the account's settings, people and inbox live */
  readonly hubNet: Net;
  /** every network at once (the inbox listens on all of them) */
  readonly whole: Net;
  /** 'hub' or 'public': the network this page's people are on (settings, friends, sealed notes made here) */
  readonly network: string;
  /** the network this page's content is on: `network`, or `space:<id>` for a mount on a space with relays of its own */
  readonly content: string;
  /** the space this page's mount serves (shared/spaces.js), as configured; `space()` is the live view */
  readonly mountSpace: any | null;
  readonly current: string;
  readonly base: string;
  readonly sprite: string;
  suite!: any;
  blocks!: any;
  people!: any;
  /** the private-message inbox (shared/chat.js) */
  messages!: any;
  /** the groups the person is in (shared/groups.js) */
  groups!: any;
  /** which network each person is reached on (shared/peers.js) */
  peers!: any;
  /** relay lists: mine published per network, others' inboxes found (shared/relaylists.js) */
  reach!: any;
  /** the hub's spaces as the relays know them (shared/spaces.js) */
  spaces!: any;
  /** whose likes and reports count in them, and who is banned (shared/standing.js) */
  standing!: any;
  /** who can read what I post: friends, circles, only me; the keys others gave me (shared/audiences.js) */
  audiences!: any;
  /** the post-quantum keys: mine from the second secret, other people's as they publish them (shared/pq.js) */
  pq!: any;
  /** the signing keys pinned for friends: the account's settings in the namespace `pq` (shared/pq.js) */
  pins!: any;
  version = 0;
  private listeners = new Set<() => void>();
  private offSuite: (() => void) | null = null;
  private offBlocks: (() => void) | null = null;
  private offConnect: (() => void) | null = null;

  constructor(net: Net, { current = 'hub', base = './', sprite = 'icons.svg' }: KiwiOptions) {
    this.whole = net;
    this.current = current;
    this.base = base;
    this.sprite = sprite;
    this.network = networkOfPage(current);
    this.content = contentNetworkOf(current);
    this.mountSpace = spaceOfPage(current);
    const scope = (network: string): Net => ({ db: net.db.scope(network), pool: net.pool.scope(network), sync: net.sync.scope(network) });
    this.hubNet = scope('hub');
    this.net = this.content === 'hub' ? this.hubNet : scope(this.content);
  }

  /** The store, relays and outbox of one network (`hub`, `public`, `space:<id>`): another space's posts, read from a page. */
  netOf(network: string): Net {
    return { db: this.whole.db.scope(network), pool: this.whole.pool.scope(network), sync: this.whole.sync.scope(network) };
  }

  /** The space this page's mount serves, as the relays describe it (the config until they do), or null. */
  space(): any | null {
    return this.mountSpace ? this.spaces?.get(this.mountSpace.id) || this.mountSpace : null;
  }

  identity(): Identity {
    return loadIdentity() as Identity;
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  emit(): void {
    this.version++;
    for (const fn of this.listeners) fn();
  }

  async start(): Promise<void> {
    this.spaces = new Spaces(this.whole);
    this.spaces.onChange(() => this.emit());
    this.spaces.start().catch(() => {});
    onRoot((pk: string, root: string) => this.rootArrived(pk, root)); // the runtime lives as long as its page
    await this.startSuite();
    await this.startPeople();
    // lives as long as the page, whoever is signed in; waits for what the device holds, so someone banned never shows for a moment
    this.standing = new Standing(this.whole, { spaces: this.spaces, identity: () => this.identity(), rule: standingRule(DISTRIBUTION.standing, spaceById) });
    await this.standing.start(Boolean(this.mountSpace)).catch(() => {});
    this.touchDevice();
    this.lookAfterRoot();
  }

  /** After a sign-in, sign-out, key import or restore: everything bound to the identity starts over. */
  async restart(): Promise<void> {
    // a relay that knows who writes (NIP-42) is told again: connections that proved the key before are made anew
    this.whole.pool.reauthenticate?.(this.identity().pk);
    await this.startSuite();
    await this.startPeople();
    this.standing?.again();
    this.touchDevice();
    this.lookAfterRoot();
  }

  /**
   * Everything of the person on this device goes: the key, what is stored, what the pages remember. The modules and
   * the relays are stopped first, so nothing that is still arriving is written behind it. The page is to be left then.
   */
  async wipe(): Promise<void> {
    forgetIdentity(); // first: whatever fails below, the key is gone
    for (const m of [this.suite, this.people, this.messages, this.groups, this.audiences, this.blocks, this.pq, this.pins, this.standing, this.spaces])
      m?.stop?.();
    this.whole.sync.close();
    this.whole.pool.close();
    try {
      await this.whole.db.clear();
    } finally {
      clearKept();
      addEventListener('pagehide', () => clearKept(), { once: true }); // and what a screen still open wrote in between
    }
  }

  // ---- the second secret (shared/account.js) ----

  rootState(): RootState {
    const id = this.identity();
    if (id.root) return this.suite?.locked || this.pq?.foreign ? 'conflict' : 'ok';
    if (this.suite?.moved || this.pq?.published) return 'needed';
    return id.accountPk ? 'offer' : 'pending';
  }

  /**
   * Once the relays have answered about this key: a device key without a second secret gets one (unless the key
   * shows it has one elsewhere: then the page asks for it); with one, every namespace of settings still in the
   * first form moves, at most once a day.
   */
  private lookAfterRoot(): void {
    const suite = this.suite;
    const pq = this.pq;
    Promise.all([suite.synced, pq.synced])
      .then(() => suite.applying)
      .then(() => {
        if (this.suite !== suite) return;
        const id = this.identity();
        if (id.root) return this.sweep();
        this.emit(); // the gate looks at rootState() again
        if (id.accountPk || !suite.answered || !pq.answered) return; // an account's comes with its password; offline: next time
        if (suite.moved || pq.published) return; // this key has one on another device
        adoptRoot(newRoot());
      })
      .catch(() => {});
  }

  /** Settings no page has open move to the second form too (shared/settings.js); looked for once a day. */
  private sweep(force = false): void {
    const id = this.identity();
    if (!id.root) return;
    const key = `wjs.root.swept.${id.pk.slice(0, 16)}`;
    if (!force && Date.now() - (store.get(key, 0) || 0) < 86_400_000) return;
    migrateStray(id, this.hubNet)
      .then(() => store.set(key, Date.now()))
      .catch(() => {});
  }

  /** The second secret is on this device now: my post-quantum key exists, and what waited for it is read. */
  private rootArrived(pk: string, root: string): void {
    if (pk !== this.identity().pk) return;
    this.pq?.setRoot(root);
    Promise.resolve()
      .then(() => this.messages?.retry())
      .then(() => this.people?.retry())
      .catch(() => {})
      .then(() => this.emit());
    this.sweep(true);
    this.emit();
  }

  /** Whether the relays show that `pk` has a second secret: a post-quantum key of theirs, or settings in the second form. */
  async hasSecondSecret(pk: string): Promise<boolean> {
    const filters = [
      { kinds: [KINDS.PQ_KEY], authors: [pk] },
      { kinds: [KINDS.SETTINGS], authors: [pk], '#d': [secondForm('suite')] },
    ];
    const found = await this.hubNet.pool.fetch(filters, { ms: 4000, until: (events: unknown[]) => events.length > 0 }).catch(() => []);
    return found.length > 0;
  }

  /**
   * The account's second secret, with its password: the one the account's entry holds comes to this device; an
   * account that has none gets one (this device's, or a new one) written into its entry.
   */
  async secureAccount(password: string, onProgress?: (msg: string, params?: Record<string, unknown>) => void): Promise<void> {
    const id = this.identity();
    if (!id.alias || !id.accountPk) throw new Error('no account');
    const known = !id.root && (this.rootState() === 'needed' || (await this.hasSecondSecret(id.pk)));
    const { root, lookupPk } = await secureAccountEntry(this.hubNet, { username: id.alias, password, skHex: id.sk, root: id.root || null, known, onProgress });
    saveIdentity({ ...this.identity(), accountPk: lookupPk, accountVersion: 2 });
    adoptRoot(root);
    this.pq?.announce({ force: true }).catch(() => {}); // the account's secret is the one that counts: its key is the published one
    this.emit();
  }

  /**
   * Settings that no second secret on this device opens (another device sealed them with one of its own, and is
   * gone): this device's copy is published over them. The page asks first (ui/SecretGate.tsx).
   */
  async reclaimSettings(): Promise<void> {
    await reclaimLocked(this.identity().pk);
    await this.pq?.announce({ force: true }).catch(() => {});
    this.emit();
  }

  /** A key used without an account: its second secret, pasted from the device that has it. */
  adoptSecret(text: string): void {
    const root = String(text || '')
      .trim()
      .toLowerCase();
    if (!isHex64(root)) throw Object.assign(new Error('The second secret is 64 characters, 0–9 and a–f.'), { code: 'key.error.root' });
    adoptRoot(root);
    this.pq?.announce({ force: true }).catch(() => {});
    this.emit();
  }

  private async startSuite(): Promise<void> {
    this.offSuite?.();
    this.suite?.stop();
    this.suite = new AccountSettings(this.identity(), this.hubNet, 'suite');
    await this.suite.start();
    this.offSuite = this.suite.onChange(() => this.applySuite());
    await this.applySuite();
  }

  /** The account's language wins over the device's; appearance is each device's own. */
  private async applySuite(): Promise<void> {
    if (await this.obeySignOut()) return;
    const lang = this.suite.get('lang');
    if (lang && (LANGUAGES as Record<string, string>)[lang] && lang !== currentLanguage()) await setLanguage(lang);
    // The key's own settings name the person and their account, so a device that got the key pasted learns them here.
    const alias = this.suite.get('alias');
    if (typeof alias === 'string' && alias.trim() && !this.identity().alias) this.adoptAccount({ alias, accountPk: this.suite.get('accountPk') || null });
    this.emit();
  }

  /**
   * Another device of this key asked this one to sign out: every device that took the key before a moment
   * (`signOutBefore`), or this one by its id (`revoked`). The key is forgotten here and the page goes on
   * with a device key of its own. A device that never connects again keeps the key: that is what a new
   * password is for, and the two are offered together.
   */
  private async obeySignOut(): Promise<boolean> {
    const me = this.identity();
    if (!me.alias && !me.accountPk) return false; // a device key is one device
    const since = me.since || me.created || 0;
    const revoked: string[] = this.suite.get('revoked') || [];
    const before: number = this.suite.get('signOutBefore') || 0;
    if (!revoked.includes(deviceId()) && !(before > since)) return false;
    forgetIdentity();
    await this.restart();
    toast(t('hub.signedOutElsewhere'), 'info', 12000);
    this.emit();
    return true;
  }

  /**
   * This device in the key's list of devices: an id, a name, when it was last seen; written at most once an hour.
   * And the account's name and address, when the key's settings lack them.
   */
  private touchDevice(): void {
    const suite = this.suite;
    // after the relays' first answer: the list is then the newest, and no other device's entry is written over
    suite?.synced.then(() => {
      if (this.suite === suite) this.writeDevice();
    });
  }

  private writeDevice(): void {
    const me = this.identity();
    if (!me.alias && !me.accountPk) return;
    const patch: Record<string, unknown> = {};
    // The key's own settings name the person and their account: a device that gets the key pasted learns them there.
    // The page that signs in or makes the account writes them (rememberAccount), but only once everything has started
    // over, and the name is on the screen before that: a page left in between never wrote them (until 0.34; the boards
    // suite leaves that page at once, and one run in three the next device was not named). So whichever device finds
    // them missing puts them there, at its start.
    if (me.alias && !this.suite.get('alias')) patch.alias = me.alias;
    if (me.accountPk && !this.suite.get('accountPk')) patch.accountPk = me.accountPk;
    const id = deviceId();
    const devices: Record<string, { name: string; seen: number }> = { ...(this.suite.get('devices') || {}) };
    const mine = devices[id];
    const name = deviceName();
    if (!(mine && mine.name === name && Date.now() - (mine.seen || 0) < 3_600_000)) {
      devices[id] = { name, seen: Date.now() };
      for (const [k, v] of Object.entries(devices)) if (k !== id && Date.now() - (v.seen || 0) > 90 * 86_400_000) delete devices[k]; // not seen for 90 days: gone from the list
      patch.devices = devices;
    }
    if (Object.keys(patch).length) this.suite.set(patch).catch(() => {});
  }

  /** The devices this key is signed in on, as far as they reported in; this one first, then by last seen. */
  devices(): Array<{ id: string; name: string; seen: number; me: boolean }> {
    const all: Record<string, { name: string; seen: number }> = this.suite?.get('devices') || {};
    const revoked: string[] = this.suite?.get('revoked') || [];
    const mine = deviceId();
    return Object.entries(all)
      .filter(([id]) => !revoked.includes(id))
      .map(([id, d]) => ({ id, name: d.name || '', seen: d.seen || 0, me: id === mine }))
      .sort((a, b) => Number(b.me) - Number(a.me) || b.seen - a.seen);
  }

  /** Every other device signs out when it next connects; this one stays. */
  async signOutOtherDevices(): Promise<void> {
    const at = Date.now();
    saveIdentity({ ...this.identity(), since: at });
    await this.suite.set({ signOutBefore: at, revoked: [], devices: { [deviceId()]: { name: deviceName(), seen: at } } });
    this.emit();
  }

  /** One other device signs out when it next connects. */
  async revokeDevice(id: string): Promise<void> {
    if (id === deviceId()) return;
    const devices = { ...(this.suite.get('devices') || {}) };
    delete devices[id];
    const revoked: string[] = this.suite.get('revoked') || [];
    await this.suite.set({ revoked: [...new Set([...revoked, id])].slice(-50), devices });
    this.emit();
  }

  /**
   * A new password for the account: the entry for it goes up under this key, the old one is retired, so the
   * old password stops opening the account everywhere the change reaches. An account still in its first
   * form needs the current password too (only its lookup key can retire that form).
   */
  async changePassword(
    newPassword: string,
    oldPassword: string | null = null,
    onProgress?: (msg: string, params?: Record<string, unknown>) => void,
  ): Promise<void> {
    const id = this.identity();
    if (!id.alias || !id.accountPk) throw new Error('no account');
    const old = { lookupPk: id.accountPk, version: id.accountVersion || 1 };
    const pow = DISTRIBUTION.policy?.registerPow || 0; // a members' relay takes a new entry with the work it asks of a sign-up
    // the entry for the new password carries the second secret; an account that has none yet gets one now, while
    // the password is in hand (never a new one when the key has one elsewhere: this device is given that first)
    if (!id.root && (this.rootState() === 'needed' || (await this.hasSecondSecret(id.pk)))) {
      throw Object.assign(new Error('Enter your password under “Second secret” first: this account has one on another device.'), {
        code: 'account.error.rootFirst',
      });
    }
    const root = id.root || newRoot();
    const { lookupPk } = await changeAccountPassword(this.hubNet, { skHex: id.sk, username: id.alias, newPassword, oldPassword, old, pow, root, onProgress });
    saveIdentity({ ...this.identity(), accountPk: lookupPk, accountVersion: 2 });
    if (!id.root) adoptRoot(root);
    await this.suite.set({ accountPk: lookupPk });
    this.emit();
  }

  private adoptAccount({ alias, accountPk }: { alias: string; accountPk?: string | null }): void {
    const id = this.identity();
    const name = String(alias).trim().slice(0, 40);
    saveIdentity({ ...id, alias: name, accountPk: accountPk || id.accountPk || null });
    if (this.people) this.people.alias = name;
    if (this.groups) this.groups.alias = name;
    if (this.messages) this.messages.alias = name;
  }

  /**
   * What the person is called and, with an account, the account entry's address: on this device now,
   * and in the key's encrypted settings, so every device holding the key knows them too.
   */
  async rememberAccount({ alias, accountPk = null }: { alias: string; accountPk?: string | null }): Promise<void> {
    this.adoptAccount({ alias, accountPk });
    this.emit();
    await this.suite?.set({ alias: String(alias).trim().slice(0, 40), ...(accountPk ? { accountPk } : {}) });
    this.touchDevice();
  }

  private async startPeople(): Promise<void> {
    this.blocks?.stop();
    this.people?.stop();
    this.messages?.stop();
    this.groups?.stop();
    this.audiences?.stop();
    this.pq?.stop();
    this.pins?.stop();
    this.offBlocks?.();
    this.offConnect?.();
    const id = this.identity();
    this.peers = new PeerNetworks(id.pk, { fallback: this.network }); // someone first met on this page is reached on its network
    // the post-quantum keys, before anything unwraps: mine with the second secret, other people's as they publish them;
    // the signing keys of friends are pinned in the account (namespace `pq`), so every device holds the same pins
    this.pins = new AccountSettings(id, this.hubNet, 'pq');
    await this.pins.start();
    // a hub that reads people who sign only signed (policy.requireSigned, HUB_REQUIRE_SIGNED)
    this.pq = new PostQuantum(id, this.whole, { peers: this.peers, pins: this.pins, strict: DISTRIBUTION.policy?.requireSigned === true });
    this.pq.onChange(() => this.emit());
    await this.pq.start();
    this.reach = new RelayLists(id, this.whole.pool, { peers: this.peers });
    // my lists on every network the moment its relays are up, then at most once a day or when they change
    let listing: ReturnType<typeof setTimeout> | null = null;
    const list = () => {
      if (listing) clearTimeout(listing);
      listing = setTimeout(() => this.reach?.publishOwn().catch(() => {}), 1500);
    };
    this.offConnect = this.whole.pool.onConnect(list);
    list();
    this.blocks = await new BlockList(id, this.hubNet).start();
    const isBlocked = (pk: string) => Boolean(this.blocks.isBlocked(pk));
    this.people = await new People(id, this.hubNet, { isBlocked, peers: this.peers, reach: this.reach, pq: this.pq }).start();
    // friends' keys are kept current: a friend who gets one is sealed to from the next note on
    const watchFriends = () => this.pq.watch((this.people?.friends?.() || []).map((f: { pk: string }) => f.pk));
    this.people.onChange(watchFriends);
    watchFriends();
    this.messages = new DirectMessages(id, this.hubNet, { isBlocked, peers: this.peers, reach: this.reach, pq: this.pq });
    this.groups = new Groups(id, this.hubNet, { isBlocked, inbox: this.messages, network: this.network }); // registers for knocks and keys before the inbox replays
    this.groups.friendCheck = (pk: string) => Boolean(this.people?.isFriend(pk));
    // registers for audience keys before the inbox replays, like the groups
    this.audiences = new Audiences(id, this.hubNet, { inbox: this.messages, people: this.people, isBlocked });
    this.audiences.onChange(() => this.emit());
    await this.messages.start();
    await this.groups.start();
    await this.audiences.start();
    this.offBlocks = this.blocks.onChange(() => this.messages.purgeBlocked().catch(() => {}));
    this.emit();
  }

  /**
   * Hints for a link made on this page: where its events are. This page's content network's relays and
   * any the thing was found on (`also`), at most three; none on a locked hub's own network.
   */
  hints(also: string[] = [], network: string = this.content): string[] {
    if (!hintsAllowed(network)) return [];
    return [...new Set([...this.whole.pool.urlsOf(network), ...also])].slice(0, 3);
  }

  /** Chosen by the person: on this device now, and in the account for every other device. */
  async chooseLanguage(code: string): Promise<void> {
    await setLanguage(code);
    this.emit();
    this.suite?.set({ lang: code }).catch(() => {});
  }

  /** Light, dark or the system's: this device's, since a phone and a desk want different things. */
  chooseTheme(th: string): void {
    setTheme(th);
    this.emit();
  }

  /** The accent palette (ACCENTS in shared/theme.js): this device's too. */
  chooseAccent(a: string): void {
    setAccent(a);
    this.emit();
  }

  hiddenApps(): string[] {
    const list = (this.suite?.get('hiddenApps', []) as string[] | undefined) || [];
    return list.filter((a) => MOUNT_IDS.includes(a));
  }

  /** The mounts in this person's order (the start page, the switcher and the settings follow it). */
  orderedApps(): ReturnType<typeof orderedMounts> {
    return orderedMounts(this.suite?.get('appOrder', []));
  }

  /** Save a new order (mount ids); [] goes back to the hub's own. Follows the account to every device. */
  setAppOrder(order: string[]): Promise<void> {
    return this.suite.set({ appOrder: order.filter((id) => MOUNT_IDS.includes(id)) });
  }

  hasCustomOrder(): boolean {
    return ((this.suite?.get('appOrder', []) as string[] | undefined) || []).length > 0;
  }

  /**
   * The STUN and TURN servers calls use: the hub's own when it names them (`ice` in its config or hub.local.json, a
   * coturn of its own), then only those; else public STUN servers, which see that a call is set up, nothing of it.
   */
  iceServers(): RTCIceServer[] {
    const own = iceList((DISTRIBUTION as { ice?: unknown }).ice);
    return own?.length ? own : ICE_SERVERS;
  }

  /** The same for a call about to start: with a fresh login from the hub when it makes short-lived ones (`iceLogin`). */
  async iceServersForCall(): Promise<RTCIceServer[]> {
    const from = (DISTRIBUTION as { iceLogin?: string }).iceLogin;
    const fresh = from ? await fetchIceLogin(from) : null;
    return fresh || this.iceServers();
  }

  /** The media (Blossom) servers uploads go to, first choice first: the person's own list, or the hub's. */
  mediaServers(): string[] {
    const own = this.suite?.get('mediaServers') as string[] | undefined;
    const list = Array.isArray(own) ? own : DISTRIBUTION.media || [];
    return [...new Set(list.map((s) => normalizeServer(s)).filter((s): s is string => Boolean(s)))];
  }

  hasOwnMediaServers(): boolean {
    return Array.isArray(this.suite?.get('mediaServers'));
  }

  /** Save the person's list (it follows the account); null goes back to the hub's. */
  setMediaServers(list: string[] | null): Promise<void> {
    return this.suite.set({ mediaServers: list === null ? undefined : list.map((s) => normalizeServer(s)).filter(Boolean) });
  }

  setAppHidden(app: string, hidden: boolean): Promise<void> {
    const list = this.hiddenApps().filter((a) => a !== app);
    if (hidden) list.push(app);
    return this.suite.set({ hiddenApps: list });
  }
}

/** Open the store, connect the relays, load the strings and the account's settings. */
export async function bootKiwi({ current = 'hub', base = './', sprite = 'icons.svg', dirs = ['locales/'] }: KiwiOptions = {}): Promise<Kiwi> {
  applyTheme();
  if (!import.meta.env.DEV && 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register(`${base}sw.js`).catch(() => {});
    // A worker of the app's own from before it was a React page (Loadout had one) would keep serving this
    // folder; the site's worker covers it now, so any worker scoped below the site root for this page goes.
    const root = new URL(base, location.href).href;
    navigator.serviceWorker
      .getRegistrations()
      .then((all) => {
        for (const r of all) if (r.scope !== root && r.scope.startsWith(root) && location.href.startsWith(r.scope)) r.unregister();
      })
      .catch(() => {});
  }
  const strings = initI18n({ dirs });
  await loadHubConfig(base); // the host's say on relays, policy and the public area, before anything connects
  const db = await LocalStore.open('wjs');
  const pool = new RelayPool(savedNetworks());
  // NIP-42: a relay that asks who is there is answered with the person's key (whoever is signed in when it asks).
  // A hub with locked relays answers its own relays and its spaces' at once (they may let only members write);
  // any other relay learns the key only when it refuses something without it.
  const locked = DISTRIBUTION.policy?.relays === 'locked';
  pool.setAuth(
    (template: any) => sign(template, loadIdentity().sk),
    locked ? Object.keys(savedNetworks()).filter((n) => n === 'hub' || n.startsWith('space:')) : [],
  );
  const sync = new Sync(pool, db);
  await strings;
  const kiwi = new Kiwi({ db, pool, sync }, { current, base, sprite });
  await kiwi.start();
  watchDeviceSettings({
    onTheme: () => {
      applyTheme();
      kiwi.emit();
    },
    onLanguage: async () => {
      const lang = savedLanguage();
      if (lang && lang !== currentLanguage()) {
        await setLanguage(lang);
        kiwi.emit();
      }
    },
  });
  // a sign-in, sign-out or new key on another page: everything bound to the identity starts over here too;
  // a page shown again from the back/forward cache looks whether that happened while it was put away
  let idAtHide = '';
  const storedId = () => JSON.stringify(store.get(ID_KEY) ?? null);
  let rootSeen = `${loadIdentity().pk}:${loadIdentity().root || ''}`;
  onRoot((pk: string, root: string) => {
    rootSeen = `${pk}:${root}`;
  });
  watchStorage(
    (e) => {
      if (e.key !== ID_KEY) return;
      kiwi
        .restart()
        .catch(() => {})
        .then(() => {
          // the second secret arrived on another page: this page's own modules (an app's settings, the wallet) move to it
          const id = kiwi.identity();
          if (id.root && rootSeen !== `${id.pk}:${id.root}`) announceRoot(id.pk, id.root);
        });
    },
    {
      onHide: () => {
        idAtHide = storedId();
      },
      onReturn: () => {
        if (storedId() !== idAtHide) kiwi.restart().catch(() => {});
      },
    },
  );
  document.documentElement.classList.add('i18n');
  return kiwi;
}
