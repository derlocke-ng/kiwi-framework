// The account's vault record kept from harm (shared/vaultkeys.js, 0.34.2): a device that has just signed in makes
// no vault before the relays have answered about the account, and none over the account's when a record arrives
// while its key is worked out; a record that another took the place of (a page from before 0.34.2 on some device, a
// relay heard late) is kept, and its vault comes back with its passphrase; a removal on the person's word and a
// new passphrase do what they say and nothing else. On the real settings (shared/settings.js) and a relay in
// memory that can answer late.
import assert from 'node:assert/strict';
import test from 'node:test';
import { selfKey2 } from '../../shared/account.js';
import { KINDS, makeAddressable, seal } from '../../shared/events.js';
import { bytesToHex, generateSecretKey, getPublicKey, matchFilters } from '../../shared/nostr.mjs';
import { AccountSettings } from '../../shared/settings.js';
import { createKeys, isKeys, openItem, openKeys, sealItem } from '../../shared/vault.js';
import { earlierOf, guardVault, makeVault, recordOf, removeRecord, restoreEarlier, rewrapVault, vaultHeard, vaultId } from '../../shared/vaultkeys.js';

guardVault(); // as the runtime does on every page: a displaced record is kept, whichever settings instance sees it

const PASS = 'correct horse battery';
const OTHER = 'a second passphrase';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await pause(10);
  }
  throw new Error(`timed out: ${what}`);
};
const code = (promise) =>
  promise.then(
    () => 'no error',
    (err) => err?.code || String(err?.message || err),
  );

/** One account's devices on one relay, in memory. `late()` gives a device whose relay answers only when told to. */
function world() {
  const log = []; // what the relay holds
  const nets = [];
  const store = () => {
    const events = [];
    const listeners = new Set();
    return {
      events,
      async query(filters) {
        return events.filter((e) => matchFilters(filters, e)).sort((a, b) => b.created_at - a.created_at);
      },
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      async put(ev) {
        if (events.some((e) => e.id === ev.id)) return 'ignored';
        events.push(ev);
        for (const fn of listeners) fn(ev);
        return 'stored';
      },
    };
  };
  const newest = (filters) => {
    const by = new Map();
    for (const ev of log) {
      if (!matchFilters(filters, ev)) continue;
      const address = `${ev.pubkey}:${ev.tags.find((t) => t[0] === 'd')?.[1]}`;
      if (!by.has(address) || by.get(address).created_at <= ev.created_at) by.set(address, ev);
    }
    return [...by.values()];
  };
  const device = (answersAtOnce) => {
    const held = [];
    const published = [];
    const db = store();
    let connected = answersAtOnce;
    const subscribe = (filters, handlers) => {
      const answer = () => {
        for (const ev of newest(filters)) handlers.onevent?.(ev, 'wss://r');
        handlers.oneose?.('wss://r');
      };
      if (connected) setTimeout(answer, 0);
      else held.push(answer);
      return { close() {} };
    };
    const net = {
      db,
      pool: { subscribe },
      sync: {
        async publish(ev) {
          published.push(ev);
          log.push(ev);
          for (const n of nets) if (n.live()) await n.db.put(ev);
          await db.put(ev);
        },
      },
      live: () => connected,
    };
    nets.push(net);
    /** The relay answers now: what it holds, then "that is all"; from here on the device hears what is published. */
    const answer = () => {
      connected = true;
      for (const a of held.splice(0)) a();
    };
    return { net, published, answer };
  };
  /** An event put on the relay by a device that is not in this test (a page from before, somewhere else). */
  const publish = async (ev) => {
    log.push(ev);
    for (const n of nets) if (n.live()) await n.db.put(ev);
  };
  return { log, publish, device: () => device(true), late: () => device(false) };
}

const account = () => {
  const sk = generateSecretKey();
  return { sk: bytesToHex(sk), pk: getPublicKey(sk), alias: null, root: bytesToHex(generateSecretKey()) };
};

/** The vault's two settings namespaces on a device, as the page starts them. */
async function vaultOn(id, dev) {
  const prefs = new AccountSettings(id, dev.net, 'vault');
  const legacyPrefs = new AccountSettings(id, dev.net, 'authenticator');
  await Promise.all([prefs.start(), legacyPrefs.start()]);
  return {
    ...dev,
    prefs,
    legacyPrefs,
    stop: () => {
      prefs.stop();
      legacyPrefs.stop();
    },
  };
}

const settingsBy = (dev) => dev.published.filter((e) => e.kind === KINDS.SETTINGS).length;

test('a device that has just signed in sets up no vault until the relays have answered, and none over the account’s', async () => {
  const w = world();
  const id = account();
  const A = await vaultOn(id, w.device());
  const made = await makeVault(A, PASS);
  assert.ok(isKeys(recordOf(A.prefs)), 'the first device has its vault');
  const item = await sealItem(made.key, 'entry1', { name: 'Old item', password: 'hunter2' });

  // the new device: its relay has not answered about the settings yet
  const B = await vaultOn(id, w.late());
  assert.equal(recordOf(B.prefs), null, 'for a moment the new device knows of no vault');
  let heard = false;
  vaultHeard(B.prefs, B.legacyPrefs).then(() => {
    heard = true;
  });
  let ended = null;
  const setup = code(makeVault(B, OTHER)).then((c) => {
    ended = c;
    return c;
  });
  await pause(600);
  assert.equal(heard, false, 'which is not knowing that there is none: the page offers no set-up yet');
  assert.equal(ended, null, 'a set-up started all the same waits');
  assert.equal(settingsBy(B), 0, 'and nothing is written');
  B.answer();
  assert.equal(await setup, 'vault.error.exists', 'once the relays have answered, the account has a vault: the set-up stops');
  assert.equal(heard, true);
  assert.equal(settingsBy(B), 0, 'nothing was published by the new device');
  assert.equal(vaultId(recordOf(B.prefs)), vaultId(made.record), 'it has the account’s vault');
  for (const d of [A, B]) {
    const key = await openKeys(recordOf(d.prefs), PASS);
    assert.deepEqual(await openItem(key, 'entry1', item), { name: 'Old item', password: 'hunter2' }, 'and the old entry opens with the passphrase it always had');
  }
  assert.deepEqual(earlierOf(A.prefs), [], 'no record was displaced');
  for (const d of [A, B]) d.stop();
});

test('a vault made on another device while the key is worked out: the later one is not written', async () => {
  const w = world();
  const id = account();
  const A = await vaultOn(id, w.device());
  const B = await vaultOn(id, w.device());
  await vaultHeard(A.prefs, A.legacyPrefs);
  await vaultHeard(B.prefs, B.legacyPrefs);
  const first = await createKeys(PASS); // A's key is ready; its record is written while B is still working its own out
  let wrote = null;
  const setup = code(
    makeVault(B, OTHER, () => {
      wrote ||= A.prefs.setNew('keys', first.record, isKeys);
    }),
  );
  assert.equal(await setup, 'vault.error.exists', 'B’s key took too long: the account has a vault by then');
  assert.equal(await wrote, true, 'A’s was written');
  assert.equal(settingsBy(B), 0, 'B published nothing');
  await until(() => recordOf(B.prefs), 'A’s record on B');
  assert.equal(vaultId(recordOf(B.prefs)), vaultId(first.record));
  assert.equal(vaultId(recordOf(A.prefs)), vaultId(first.record));
  await openKeys(recordOf(B.prefs), PASS);
  // and a second try on A, where the vault is: refused before any key is worked out
  assert.equal(await code(makeVault(A, OTHER)), 'vault.error.exists');
  assert.equal(await A.prefs.setNew('keys', (await createKeys(OTHER)).record, isKeys), false, 'the settings write no second record either');
  assert.equal(vaultId(recordOf(A.prefs)), vaultId(first.record));
  for (const d of [A, B]) d.stop();
});

test('a record another took the place of is kept, and its vault comes back with its passphrase', async () => {
  const w = world();
  const id = account();
  const A = await vaultOn(id, w.device());
  const made = await makeVault(A, PASS);
  const item = await sealItem(made.key, 'entry1', { name: 'Old item' });

  // a page from before 0.34.2 on a device that has just signed in: it has not heard of the vault, makes one and
  // publishes it over the account's (plain set() goes out four seconds after no answer, on top of nothing)
  const old = w.late();
  const oldPrefs = new AccountSettings(id, old.net, 'vault');
  await oldPrefs.start();
  const second = await createKeys(OTHER);
  await oldPrefs.set({ keys: second.record });
  assert.equal(vaultId(recordOf(oldPrefs)), vaultId(second.record));
  old.answer(); // its relay answers now: the account's settings arrive, older than what it wrote
  await until(() => vaultId(recordOf(A.prefs)) === vaultId(second.record), 'the account’s vault is replaced, as the old page does it');

  // the device that had the vault keeps its record, in the account's settings
  await until(() => earlierOf(A.prefs).length === 1, 'the displaced record is kept');
  assert.equal(vaultId(earlierOf(A.prefs)[0].record), vaultId(made.record));
  assert.equal(await code(openKeys(recordOf(A.prefs), PASS)), 'vault.error.wrong', 'the account’s passphrase does not open the vault that took its place');

  // a device with the fix that wrote over a vault it had not heard of keeps the older record when it turns up
  const C = await vaultOn(id, w.device());
  await until(() => earlierOf(C.prefs).length === 1, 'every device finds the earlier record');
  assert.equal(await code(restoreEarlier(C, 'not it at all')), 'vault.error.wrong', 'another passphrase opens no earlier vault');
  assert.equal(vaultId(recordOf(C.prefs)), vaultId(second.record), 'and changes nothing');
  const back = await restoreEarlier(C, PASS);
  assert.equal(vaultId(back.record), vaultId(made.record));
  assert.deepEqual(await openItem(back.key, 'entry1', item), { name: 'Old item' }, 'the old entry opens again');
  await until(() => vaultId(recordOf(A.prefs)) === vaultId(made.record), 'the earlier vault is the account’s again, on every device');
  assert.deepEqual(earlierOf(A.prefs).map((e) => vaultId(e.record)), [vaultId(second.record)], 'and the one it took the place of is kept the same way');
  await pause(100);
  assert.equal(earlierOf(A.prefs).length, 1, 'once');
  oldPrefs.stop();
  for (const d of [A, C]) d.stop();
});

test('an older version of the settings that turns up later: the record it holds is kept', async () => {
  const w = world();
  const id = account();
  const A = await vaultOn(id, w.device());
  const made = await makeVault(A, PASS);
  // a device cut off from the relay that has the vault: with the fix it could not set one up, so the write over
  // the unheard vault is done as a page from before did it; the watcher is the new part
  const F = await vaultOn(id, w.late());
  const second = await createKeys(OTHER);
  await F.prefs.set({ keys: second.record });
  assert.deepEqual(earlierOf(F.prefs), []);
  F.answer(); // the relay it had not heard from: the account's settings, older than its own
  await until(() => earlierOf(F.prefs).length === 1, 'the older record is kept by the device that wrote over it');
  assert.equal(vaultId(earlierOf(F.prefs)[0].record), vaultId(made.record));
  assert.equal(vaultId(recordOf(F.prefs)), vaultId(second.record));
  await openKeys(earlierOf(F.prefs)[0].record, PASS);
  for (const d of [A, F]) d.stop();
});

test('a removal on the person’s word and a new passphrase: an earlier vault takes the place of a removed one, a record changed meanwhile is not written over', async () => {
  const w = world();
  const id = account();
  const A = await vaultOn(id, w.device());
  const B = await vaultOn(id, w.device());
  const made = await makeVault(A, PASS);
  await until(() => recordOf(B.prefs), 'the vault on B');

  // a new passphrase on A while B changes it too: the one that finds the record changed writes nothing
  const opened = recordOf(B.prefs);
  await rewrapVault(A, recordOf(A.prefs), PASS, 'the first new passphrase');
  await until(() => recordOf(B.prefs).key !== opened.key, 'A’s new passphrase on B');
  assert.equal(await code(rewrapVault(B, opened, PASS, 'the second new passphrase')), 'vault.error.changed');
  assert.equal(vaultId(recordOf(B.prefs)), vaultId(made.record), 'the same vault');
  await openKeys(recordOf(B.prefs), 'the first new passphrase');
  assert.deepEqual(earlierOf(B.prefs), [], 'a new passphrase displaces nothing');

  // removed on the person's word: gone, and not kept as an earlier vault
  assert.equal(await removeRecord(A), false, 'no earlier vault took its place');
  await until(() => !recordOf(B.prefs), 'removed on B too');
  await pause(100);
  assert.deepEqual([earlierOf(A.prefs), earlierOf(B.prefs)], [[], []]);
  // a new one is set up; a page from before replaces it; removing that one brings the vault before it back
  const next = await makeVault(B, PASS);
  await until(() => recordOf(A.prefs), 'the new vault on A');
  const stray = await createKeys(OTHER);
  await A.prefs.set({ keys: stray.record }); // as a page from before 0.34.2 writes
  await until(() => earlierOf(B.prefs).length === 1 && vaultId(recordOf(B.prefs)) === vaultId(stray.record), 'replaced, and kept');
  assert.equal(await removeRecord(B), true, 'the vault before it is the account’s again');
  await until(() => vaultId(recordOf(A.prefs)) === vaultId(next.record), 'on A too');
  await pause(100);
  assert.deepEqual([earlierOf(A.prefs), earlierOf(B.prefs)], [[], []], 'the removed one is not kept');
  await openKeys(recordOf(A.prefs), PASS);
  for (const d of [A, B]) d.stop();
});

test('a device that was away while its vault was replaced keeps the record it knew, whichever part of the page reads the new settings first', async () => {
  // as in a browser: the settings keep their last content in localStorage, and that is what a page starts from
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  try {
    const w = world();
    const id = account();
    const first = await vaultOn(id, w.device());
    const made = await makeVault(first, PASS);
    await pause(50);
    first.stop(); // the page is closed; the device keeps what it knew
    // meanwhile, on a device with a page from before 0.34.2: a vault of its own over the account's
    const stray = await createKeys(OTHER);
    await pause(1100); // a second later, so it is the newer version
    await w.publish(makeAddressable(KINDS.SETTINGS, 'vault/2', await seal(selfKey2(id.root), { keys: stray.record, u: Date.now() + 5 }), id.sk));
    // the device is back, on some page of the hub that is not the vault's: the settings are read by the look at
    // namespaces no page has open (an instance nobody set a watch on), from a relay that has only the new version
    const back = w.late();
    const any = new AccountSettings(id, back.net, 'vault');
    await any.start();
    assert.equal(vaultId(recordOf(any)), vaultId(made.record), 'it starts from what it knew');
    back.answer();
    await until(() => vaultId(recordOf(any)) === vaultId(stray.record), 'the new version arrives');
    await until(() => earlierOf(any).length === 1, 'and the record it knew is kept, not dropped');
    assert.equal(vaultId(earlierOf(any)[0].record), vaultId(made.record));
    await openKeys(earlierOf(any)[0].record, PASS);
    any.stop();
  } finally {
    delete globalThis.localStorage;
  }
});
