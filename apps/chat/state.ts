// What the chat's screens share: the private-message inbox of the identity
// (data/dm.js) and this device's nickname for rooms.

import { createContext, useCallback, useContext } from 'react';
import { parseGroupLink } from '../../shared/groups.js';
import { hintQuery, readHints } from '../../shared/relaylists.js';
import { encodePart, safeDecode, store } from '../../shared/util.js';
import { useTick } from '../../ui/hooks';

export const DmContext = createContext<any>(null);

/** The inbox (data/dm.js). */
export function useDm(): any {
  const dm = useContext(DmContext);
  if (!dm) throw new Error('useDm outside the chat app');
  return dm;
}

/** A number that grows on every message, read mark or forgotten conversation: a dependency for reading the store again. */
export function useDmVersion(dm: any): number {
  return useTick(useCallback((fn: () => void) => dm.onChange(fn), [dm]));
}

const NICK_KEY = 'chat.nick';
export const savedNick = (): string => String(store.get(NICK_KEY, '') || '');
export const saveNick = (nick: string): void => {
  store.set(NICK_KEY, nick.trim().slice(0, 24));
};

export type Route =
  | { page: 'home'; tab: 'messages' | 'groups' }
  | { page: 'dm'; pk: string; draft: string; focus: string }
  | { page: 'room'; secret: string; relays: string[] }
  | { page: 'group'; pub: string; host: string; invite: string; name: string; relays: string[]; focus: string }
  | { page: 'search'; q: string }
  | { page: 'call'; id: string }
  | { page: 'settings' };

/** A message to show at once (`?m=<id>`: from a search, or a link). */
const focusOf = (query: URLSearchParams) => {
  const id = String(query.get('m') || '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(id) ? id : '';
};

/** The route after '#': the lists (messages or groups), one conversation, one room, one group, the search, or the settings. */
export function parseRoute(hash: string): Route {
  const query = new URLSearchParams(hash.split('?')[1] || '');
  const g = parseGroupLink(hash);
  if (hash.startsWith('#/group/') && g) return { page: 'group', ...g, focus: focusOf(query) };
  const m = hash.match(/^#\/(dm|room)\/([^/?]+)/);
  if (m?.[1] === 'dm' && /^[0-9a-f]{64}$/i.test(m[2]))
    return { page: 'dm', pk: m[2].toLowerCase(), draft: String(query.get('text') || '').slice(0, 2000), focus: focusOf(query) };
  const secret = m?.[1] === 'room' && m[2].length >= 8 ? safeDecode(m[2]) : null;
  if (secret) return { page: 'room', secret, relays: readHints(new URLSearchParams(hash.split('?')[1] || '')) };
  if (hash.startsWith('#/settings')) return { page: 'settings' };
  if (hash.startsWith('#/search')) return { page: 'search', q: String(query.get('q') || '').slice(0, 200) };
  // the call this page is in, or a ringing one by its id (a toast on another page led here)
  const c = hash.match(/^#\/call(?:\/([0-9a-f]{32}))?/);
  if (c) return { page: 'call', id: c[1] || '' };
  if (hash.startsWith('#/groups')) return { page: 'home', tab: 'groups' };
  return { page: 'home', tab: 'messages' };
}

/** What a pasted link or code opens: a room, a group, or nothing. */
export function parseJoinInput(text: string): string | null {
  const s = String(text || '').trim();
  const g = parseGroupLink(s);
  if (g) return `#/group/${g.pub}/${g.host}/${g.invite}/${encodePart(g.name)}${g.relays.length ? `?${hintQuery(g.relays)}` : ''}`;
  const m = s.match(/#\/room\/([^/?\s]+)/);
  const secret = m ? (safeDecode(m[1]) ?? '') : s;
  const relays = m ? readHints(new URLSearchParams(s.split('?')[1] || '')) : [];
  return /^[A-Za-z0-9_-]{8,}$/.test(secret) ? `#/room/${encodeURIComponent(secret)}${relays.length ? `?${hintQuery(relays)}` : ''}` : null;
}
