// A hub's configuration at deploy time. The build writes `hub.json` from
// distribution.js: the hub as built (name, versions, relays, policy, mounts
// and their networks), for tools and catalogs to read. A host may serve
// `hub.local.json` beside it with what the deployment decides: its own
// relays (inside a VPN), the public area's relays, the policy, which mounts
// are public, which ask for an account, a space's relays, the calendar server. The page reads it before it connects, so one
// built site (one container image) serves many networks;
// container/entrypoint.sh writes it from the container's environment.
// Anything malformed is ignored.
import { MOUNTS } from './apps.js';
import { DISTRIBUTION } from './distribution.js';
import { moderatorKey, resolveSpaces, SPACES, setSpaceRelays } from './spaces.js';

export const LOCAL_CONFIG = 'hub.local.json';
const RELAY = /^wss?:\/\/\S+$/;
const relayList = (v) => (Array.isArray(v) && v.every((r) => RELAY.test(String(r))) ? v.map(String) : null);
const ICE_LOGIN = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/; // a relative path, no '..', no scheme

/**
 * Apply a deployment's overrides to the distribution in memory. Returns what was applied.
 * @param {any} local  the parsed hub.local.json
 */
export function applyHubConfig(local) {
  const applied = {};
  if (!local || typeof local !== 'object') return applied;
  // the STUN and TURN servers calls use (a coturn of the hub's, HUB_ICE): only these, none of the defaults
  const ice = iceList(local.ice);
  if (ice) applied.ice = DISTRIBUTION.ice = ice;
  // where a login for them is asked for when a call starts (the container's /ice.json, HUB_ICE_SECRET): a path beside
  // this file, never another origin; loadHubConfig makes it an address
  if (typeof local.iceLogin === 'string' && ICE_LOGIN.test(local.iceLogin)) applied.iceLogin = local.iceLogin;
  const relays = relayList(local.relays);
  if (relays) applied.relays = DISTRIBUTION.relays = relays;
  const publicRelays = relayList(local.publicRelays);
  if (publicRelays) applied.publicRelays = DISTRIBUTION.publicRelays = publicRelays;
  const directoryRelays = relayList(local.directoryRelays);
  if (directoryRelays) applied.directoryRelays = DISTRIBUTION.directoryRelays = directoryRelays;
  // the calendar server the calendar offers: the container's forwarding to a Nextcloud (HUB_CALDAV), or an address
  if (typeof local.caldav === 'string' && (local.caldav === '' || /^(\/|https?:\/\/)\S*$/.test(local.caldav))) applied.caldav = DISTRIBUTION.caldav = local.caldav;
  if (local.policy && typeof local.policy === 'object') {
    const policy = { ...(DISTRIBUTION.policy || {}) };
    if (['open', 'locked'].includes(local.policy.relays)) policy.relays = local.policy.relays;
    if (typeof local.policy.requireHub === 'boolean') policy.requireHub = local.policy.requireHub;
    if (typeof local.policy.userMounts === 'boolean') policy.userMounts = local.policy.userMounts;
    if (typeof local.policy.requireAccount === 'boolean') policy.requireAccount = local.policy.requireAccount;
    // notes from people who sign are read only when signed (HUB_REQUIRE_SIGNED; shared/pq.js, `strict`)
    if (typeof local.policy.requireSigned === 'boolean') policy.requireSigned = local.policy.requireSigned;
    // the proof of work (bits) the hub's relay asks of a new account entry, the sign-up of a members' relay
    if (Number.isInteger(local.policy.registerPow) && local.policy.registerPow >= 0 && local.policy.registerPow <= 32) policy.registerPow = local.policy.registerPow;
    applied.policy = DISTRIBUTION.policy = policy;
  }
  if (Array.isArray(local.publicMounts) && local.publicMounts.every((m) => typeof m === 'string')) {
    for (const m of MOUNTS) m.network = local.publicMounts.includes(m.id) ? 'public' : 'hub';
    for (const m of DISTRIBUTION.mounts || []) m.network = local.publicMounts.includes(m.id) ? 'public' : 'hub';
    applied.publicMounts = [...local.publicMounts];
  }
  // the mounts that ask for an account: exactly those listed
  if (Array.isArray(local.accountMounts) && local.accountMounts.every((m) => typeof m === 'string')) {
    for (const m of MOUNTS) m.requireAccount = local.accountMounts.includes(m.id);
    for (const m of DISTRIBUTION.mounts || []) m.requireAccount = local.accountMounts.includes(m.id);
    applied.accountMounts = [...local.accountMounts];
  }
  // a public mount without public relays has nowhere to go: it stays on the hub's network
  if (!DISTRIBUTION.publicRelays?.length) {
    for (const m of MOUNTS) m.network = 'hub';
    for (const m of DISTRIBUTION.mounts || []) m.network = 'hub';
  }
  // moderators named where the hub runs (a company's managers, set with HUB_MODERATORS): with the config's, for every
  // space the hub defines itself; a space someone owns names its moderators in its own definition
  if (Array.isArray(local.moderators)) {
    const keys = local.moderators.map(moderatorKey).filter(Boolean);
    if (keys.length) {
      for (const space of SPACES) if (!space.owned) space.moderators = [...new Set([...space.moderators, ...keys])];
      DISTRIBUTION.moderators = [...new Set([...(DISTRIBUTION.moderators || []), ...keys])];
      applied.moderators = keys;
    }
  }
  // a space's relays: `spaces: { <id>: { relays: [...] } }`; an empty list puts the space on its mount's network
  if (local.spaces && typeof local.spaces === 'object' && !Array.isArray(local.spaces)) {
    const spaces = {};
    for (const [id, v] of Object.entries(local.spaces)) {
      const space = SPACES.find((s) => s.id === id);
      const relays = v && typeof v === 'object' ? relayList(v.relays) : null;
      if (!space || !relays) continue;
      setSpaceRelays(space, relays); // normalized there
      const configured = (DISTRIBUTION.spaces || []).find((s) => s.id === id);
      if (configured) configured.relays = [...space.relays];
      spaces[id] = { relays: [...space.relays] };
    }
    if (Object.keys(spaces).length) applied.spaces = spaces;
  }
  return applied;
}

/** Fetch the host's hub.local.json, when it serves one, and apply it. Resolves with what was applied, or null. */
/**
 * Servers for calls (RTCIceServer), cleaned: `stun:`, `turn:` and `turns:` addresses, with a TURN server's username
 * and credential; null when the value is not a list.
 * @param {any} list
 * @returns {{ urls: string[], username?: string, credential?: string }[] | null}
 */
export function iceList(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const s of list.slice(0, 8)) {
    if (!s || typeof s !== 'object') continue;
    const urls = (Array.isArray(s.urls) ? s.urls : [s.urls]).map((u) => String(u || '').trim()).filter((u) => /^(stun|turns?):\S+$/.test(u));
    if (!urls.length) continue;
    out.push({ urls, ...(typeof s.username === 'string' ? { username: s.username } : {}), ...(typeof s.credential === 'string' ? { credential: s.credential } : {}) });
  }
  return out;
}

export async function loadHubConfig(base = './') {
  try {
    const url = new URL(LOCAL_CONFIG, new URL(base, location.href));
    const res = await fetch(url, { cache: 'no-cache', credentials: 'same-origin' });
    if (!res.ok) return null;
    const applied = applyHubConfig(await res.json());
    if (applied.iceLogin) {
      const login = new URL(applied.iceLogin, url);
      if (login.origin === url.origin) DISTRIBUTION.iceLogin = login.href;
    }
    return Object.keys(applied).length ? applied : null;
  } catch {
    return null;
  }
}

/**
 * A TURN login for a call about to start, from the hub's container (HUB_ICE_SECRET: `/ice.json` makes one that
 * expires, coturn's REST scheme), so a login copied out of a page stops working within the hub's lifetime for it.
 * Null when there is none to be had: the call goes with the hub's servers as hub.local.json names them, without a
 * login, as a hub without TURN does.
 * @param {string} url  DISTRIBUTION.iceLogin
 * @returns {Promise<RTCIceServer[] | null>}
 */
export async function fetchIceLogin(url, fetcher = globalThis.fetch) {
  try {
    const res = await fetcher(url, { cache: 'no-store', credentials: 'same-origin', ...(AbortSignal.timeout ? { signal: AbortSignal.timeout(8000) } : {}) });
    if (!res.ok) return null;
    const text = await res.text();
    if (text.length > 16_384) return null;
    const servers = iceList(JSON.parse(text)?.iceServers);
    return servers?.some((s) => s.username && s.credential) ? servers : null;
  } catch {
    return null;
  }
}

/** The hub as built, for `hub.json`: what a catalog, a module or a person can read without running the page. */
export function describeHub(config, { version = '', framework = '' } = {}) {
  return {
    id: config.id,
    name: config.name,
    description: config.description || '',
    homepage: config.homepage || '',
    repo: config.repo || '',
    version,
    framework,
    relays: [...(config.relays || [])],
    publicRelays: [...(config.publicRelays || [])],
    directoryRelays: [...(config.directoryRelays || [])],
    policy: { userMounts: false, relays: 'open', requireHub: false, requireAccount: false, registerPow: 0, requireSigned: false, ...(config.policy || {}) },
    // the spaces as built: their addresses are what another hub names to serve the same space
    spaces: resolveSpaces(config).map((s) => ({ id: s.id, address: s.address, owner: s.owner, owned: s.owned, ...(s.owned ? {} : { hub: s.hub }), name: s.name, description: s.description, relays: [...s.relays], moderators: [...s.moderators], adult: s.adult })),
    ...(config.standing ? { standing: { space: config.standing.space || null, days: Number(config.standing.days) || 0, posts: Number(config.standing.posts) || 0 } } : {}),
    mounts: (config.mounts || []).map((m) => ({
      id: m.id,
      app: m.app,
      name: m.name || null,
      network: m.network === 'public' ? 'public' : 'hub',
      space: m.space || null,
      requireAccount: Boolean(m.requireAccount),
      ...(m.sellers ? { sellers: { space: m.sellers.space || null, posts: Number(m.sellers.posts) || 0, likes: Number(m.sellers.likes) || 0 } } : {}),
    })),
  };
}
