// The account's vault record, and how it is kept from harm. A vault is a random
// key wrapped under a passphrase (shared/vault.js); the wrapped key, the keys
// record, sits in the account's settings (namespace `vault`, `keys`) and every
// entry is sealed with that key. Whoever writes another record there has put
// every entry out of reach, with the right passphrase and all. So a record is
// written in three ways only:
//
//   made      for an account that has none: not before the relays have really
//             answered about the settings (`heard`, both the vault's and 0.26's
//             authenticator's), and never over a record that is there at the
//             moment it is written (AccountSettings.setNew)
//   changed   the same vault key under a new passphrase (the record keeps its
//             id), and only while the record is still the one that was opened
//   removed   on the person's word
//
// Until 0.34.2 a device that had just signed in offered to set up a vault while
// the account's settings were still on their way, and a vault made in that
// moment was published over the account's (a review of the code found it; a
// browser with one slow relay shows it in a second). Other devices of the
// account may still run such a page, and two relays that never met can each
// hold a vault. So a record that another takes the place of is not dropped
// either: it is kept in `earlier`, and the vault it opens can be brought back
// with its passphrase, since its entries are still where they were.
//
//   guardVault();                                // once a page: a displaced record is kept, whichever instance sees it
//   await vaultHeard(prefs, legacyPrefs);        // only then is "set up a vault" offered
//   const { record, key } = await makeVault({ prefs, legacyPrefs }, passphrase, onProgress);

import { watchNamespace } from './settings.js';
import { fail } from './util.js';
import { changePassphrase, createKeys, isKeys, isVault, openKeys } from './vault.js';

const MAX_EARLIER = 3;
const MAX_REMOVED = 10;

/** What names a vault: its record's id (a record from before ids has its wrapped key). */
export const vaultId = (record) => String(record?.id || record?.key || '');

/** The account's keys record, or null. */
export function recordOf(prefs) {
  const r = prefs.get('keys');
  return isKeys(r) ? r : null;
}

/** Records another one took the place of, the last displaced first: [{ record, at }]. */
export function earlierOf(prefs) {
  const list = prefs.get('earlier');
  return (Array.isArray(list) ? list : []).filter((e) => isKeys(e?.record));
}

const removedOf = (prefs) => {
  const list = prefs.get('removed');
  return (Array.isArray(list) ? list : []).filter((x) => typeof x === 'string');
};

/**
 * The relays have answered about the vault's settings and about 0.26's authenticator's, and what they sent is
 * applied: from here on "this account has no vault" is something this device knows, not something it has not been
 * told yet. A device that is offline never gets here.
 * @param {any} prefs
 * @param {any} [legacyPrefs]
 */
export function vaultHeard(prefs, legacyPrefs = null) {
  // `heardAll`: every relay this device is connected to, or a quarter of a minute after the first. A relay that
  // answers late may be the one that has the vault
  return Promise.all([prefs.heardAll || prefs.heard, legacyPrefs?.heardAll || legacyPrefs?.heard]).then(() => Promise.all([prefs.applying, legacyPrefs?.applying]));
}

const exists = () => fail('vault.error.exists', 'This account already has a vault.');

/**
 * A vault for an account that has none. Throws `vault.error.exists`, and writes nothing, when the account has one:
 * before the key is worked out, or by the time it is (that takes seconds, in which another device's record can
 * arrive: the settings look once more in the step that writes).
 * @param {{ prefs: any, legacyPrefs?: any }} parts  the account's settings: namespace `vault`, and `authenticator` (0.26's codes)
 * @param {string} passphrase
 * @param {((share: number) => void) | null} [onProgress]
 * @param {{ kdf: any, passKey: CryptoKey } | null} [reuse]  0.26's passphrase key, when its codes move in (then that vault is no reason to stop)
 * @returns {Promise<{ record: any, key: CryptoKey }>}
 */
export async function makeVault({ prefs, legacyPrefs = null }, passphrase, onProgress = null, reuse = null) {
  await vaultHeard(prefs, legacyPrefs);
  if (recordOf(prefs)) throw exists();
  // 0.26's codes wait to be moved in with their passphrase: a vault made beside them would leave them behind
  if (!reuse && legacyPrefs && isVault(legacyPrefs.get('vault'))) throw exists();
  const made = await createKeys(passphrase, onProgress, reuse);
  if (!(await prefs.setNew('keys', made.record, isKeys))) throw exists();
  return made;
}

/**
 * The same vault under a new passphrase. Nothing is written when the record is no longer the one that was opened
 * (another device changed the passphrase or the vault while the keys were worked out): `vault.error.changed`.
 * @param {{ prefs: any }} parts
 * @param {any} record  the record as it was opened
 * @param {string} current
 * @param {string} next
 * @param {((share: number) => void) | null} [onProgress]
 */
export async function rewrapVault({ prefs }, record, current, next, onProgress = null) {
  const changed = await changePassphrase(record, current, next, onProgress);
  const now = recordOf(prefs);
  if (!now || vaultId(now) !== vaultId(record) || now.key !== record.key || now.iv !== record.iv) throw fail('vault.error.changed', 'The vault was changed on another device meanwhile.');
  await prefs.set({ keys: changed });
  return changed;
}

let guarded = null;

/**
 * Keeps a record that another takes the place of: in the account's settings (`earlier`), where every device finds
 * it. For every instance of the vault's settings on this page (the vault's own, the authenticator's, and the look
 * at namespaces no page has open, which is the first to read a new version on most pages): what the instance held
 * before, at a page's start this device's copy from before the relays spoke, is compared with what takes its place,
 * and an older version that turns up after a newer one is looked at the same way. A record removed on the person's
 * word is not kept. Called once by the runtime (ui/kiwi.ts); calling it again changes nothing.
 */
export function guardVault() {
  guarded ||= watchNamespace('vault', (prefs, was) => {
    const record = was?.keys;
    if (!isKeys(record)) return;
    // not in the middle of the settings applying a version: a moment later, against what counts then
    Promise.resolve().then(() => {
      const id = vaultId(record);
      const now = recordOf(prefs);
      if (now && vaultId(now) === id) return; // the account's vault (a new passphrase, or nothing changed)
      if (removedOf(prefs).includes(id)) return; // removed on the person's word
      if (earlierOf(prefs).some((e) => vaultId(e.record) === id)) return;
      // only where a vault took its place: one removed without a successor is the person's doing, on a page from before too
      if (!now) return;
      prefs.set({ earlier: [{ record, at: Date.now() }, ...earlierOf(prefs)].slice(0, MAX_EARLIER) }).catch(() => {});
    });
  });
  return guarded;
}

/**
 * An earlier vault brought back with its passphrase: it is the account's vault again, and the one it takes the
 * place of is kept as the earlier one. Every earlier record is tried with the passphrase, the last displaced first.
 * Throws `vault.error.wrong` when none opens.
 * @param {{ prefs: any }} parts
 * @param {string} passphrase
 * @param {((share: number) => void) | null} [onProgress]
 * @returns {Promise<{ record: any, key: CryptoKey }>}
 */
export async function restoreEarlier({ prefs }, passphrase, onProgress = null) {
  const list = earlierOf(prefs);
  let found = null;
  for (const [i, entry] of list.entries()) {
    try {
      const key = await openKeys(entry.record, passphrase, onProgress ? (s) => onProgress((i + s) / list.length) : null);
      found = { record: entry.record, key };
      break;
    } catch (err) {
      if (err?.code !== 'vault.error.wrong') throw err;
    }
  }
  if (!found) throw fail('vault.error.wrong', 'That is not the passphrase.');
  const id = vaultId(found.record);
  const now = recordOf(prefs);
  const rest = earlierOf(prefs).filter((e) => vaultId(e.record) !== id && (!now || vaultId(e.record) !== vaultId(now)));
  await prefs.set({
    keys: found.record,
    earlier: [...(now ? [{ record: now, at: Date.now() }] : []), ...rest].slice(0, MAX_EARLIER),
    removed: removedOf(prefs).filter((x) => x !== id),
  });
  return found;
}

/**
 * The account's vault removed on the person's word. With an earlier vault kept, that one is the account's again
 * (its entries were never touched); resolves with whether one took its place, so the caller knows whether the
 * entries are to be emptied.
 * @param {{ prefs: any }} parts
 * @returns {Promise<boolean>} true: an earlier vault is the account's vault now
 */
export async function removeRecord({ prefs }) {
  const now = recordOf(prefs);
  const removed = now ? [vaultId(now), ...removedOf(prefs).filter((x) => x !== vaultId(now))].slice(0, MAX_REMOVED) : removedOf(prefs);
  const [back, ...rest] = earlierOf(prefs).filter((e) => !now || vaultId(e.record) !== vaultId(now));
  await prefs.set({ keys: back ? back.record : null, earlier: rest, removed });
  return Boolean(back);
}
