// "Wipe this device": what the pages keep in localStorage of whoever used this
// browser. Every module remembers there which notes and events it has read, so
// a list left behind made the next sign-in of the same person show an empty
// chat and no groups (until 0.38.2): the store was empty, and everything the
// relays handed over again counted as read. So all of it goes, by the names
// the pages use, except how this browser looks and which relays it asks.

/** Every name the hub's pages and apps keep something under. */
const OURS = /^(wjs|loadout|devboard|payload|pong|feed|market|chat|people|groups|vault|calendar|authenticator)\./;
/** The device's, not the person's: its look, its language, its relays. */
const STAYS = /^wjs\.(theme|accent|lang|relays|directory|debug|pow\.cores)$/;

/** Does this key go when the device is wiped? */
export const goes = (key) => OURS.test(key) && !STAYS.test(key);

/** Everything a person left in this browser's storage besides the database. */
export function clearKept(storages = [globalThis.localStorage, globalThis.sessionStorage]) {
  for (const kept of storages) {
    if (!kept) continue;
    for (const key of Object.keys(kept)) if (goes(key)) kept.removeItem(key);
  }
}
