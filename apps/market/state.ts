// What the market's screens share: the data (data/market.js), reports on the
// listings shown (shared/social.js), the app's settings in the account, and the
// hooks that list and open listings.
import { createContext, useCallback, useContext, useEffect, useMemo } from 'react';
import { countryName } from '../../shared/countries.js';
import { fingerprint } from '../../shared/events.js';
import { currentLanguage } from '../../shared/i18n.js';
import type { Sellers } from '../../shared/sellers.js';
import type { Social } from '../../shared/social.js';
import { isModerator } from '../../shared/spaces.js';
import { useIdentity, usePeople, useSpace, useT, useTick } from '../../ui/hooks';
import { useEvents, useFilled } from '../../ui/useEvents';
import { useOpened } from '../../ui/useOpened';
import type { MarketData } from './data/market.js';

export interface MarketState {
  data: MarketData;
  social: Social;
  prefs: any;
  sellers: Sellers;
}

export const MarketContext = createContext<MarketState | null>(null);

export function useMarket(): MarketState {
  const state = useContext(MarketContext);
  if (!state) throw new Error('useMarket outside the market app');
  return state;
}

/** Reports on the listings shown: re-renders when one arrives. */
export function useSocial(): Social {
  const { social } = useMarket();
  useTick(useCallback((fn: () => void) => social.onChange(fn), [social]));
  return social;
}

/** Who may sell here (shared/sellers.js): re-renders when a moderator decides or someone's posts were looked at. */
export function useSellers(): Sellers {
  const { sellers } = useMarket();
  useTick(useCallback((fn: () => void) => sellers.onChange(fn), [sellers]));
  return sellers;
}

/** The app's settings in the account (my country, a default contact, saved listings), re-rendering on every change. */
export function usePrefs(): any {
  const { prefs } = useMarket();
  useTick(useCallback((fn: () => void) => prefs.onChange(fn), [prefs]));
  return prefs;
}

/**
 * Listings from `filters`: opened, the unreadable, deleted and expired left out (my own expired ones stay,
 * to renew), newest first; their reports followed.
 */
export function useListings(filters: Record<string, unknown>[], pageSize = 24) {
  const { data, social } = useMarket();
  const sellers = useSellers();
  const space = useSpace();
  const me = useIdentity();
  const list = useEvents({ filters, pageSize, accept: (ev) => data.inSpace(ev) });
  const opened = useOpened(list.events, (ev) => data.openListing(ev));
  // a listing by someone who may not sell here is not for buyers; its seller and the space's moderators see it, marked
  const moderator = isModerator(space, me.pk);
  const version = sellers.version;
  const listings: any[] = useMemo(
    () =>
      list.events
        .map((ev) => opened.get(ev.id))
        .filter((l: any) => l && !l.deleted && (!l.expired || l.pubkey === me.pk))
        .filter((l: any) => version >= 0 && (l.pubkey === me.pk || moderator || sellers.status(l.pubkey).ok === true))
        .sort((a: any, b: any) => b.at - a.at),
    [list.events, opened, me.pk, moderator, sellers, version],
  );
  useEffect(() => {
    social.watch(listings.map((l: any) => l.address));
  }, [listings, social]);
  // (whether a seller may sell is asked for while the listings are drawn: until that is known the page is not short of them)
  const opening = list.events.some((ev) => !opened.has(ev.id) || sellers.looking(ev.pubkey));
  return { ...list, ...useFilled(list, listings.length, opening, pageSize), listings, opening };
}

/** What to call a seller: me, a friend by the name they gave, else the name they wrote, else their key. */
export function useNameOf(): (pk: string, written?: string) => string {
  const t = useT();
  const me = useIdentity();
  const people = usePeople();
  return (pk: string, written = '') => {
    if (pk === me.pk) return me.alias ? `${me.alias} (${t('mk.you')})` : t('mk.you');
    if (people?.isFriend(pk)) return people.nameOf(pk);
    return written || fingerprint(pk);
  };
}

/** A destination's name: a country in the page's language, or the EU, or worldwide. */
export function usePlaceName(): (code: string) => string {
  const t = useT();
  const lang = currentLanguage();
  return (code: string) => (code === 'EU' ? t('mk.region.EU') : code === 'WW' ? t('mk.region.WW') : countryName(code, lang));
}
