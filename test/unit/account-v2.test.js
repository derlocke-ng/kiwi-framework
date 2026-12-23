// Accounts in today's form: the user's key authors the entry at the address only the password finds, so the
// key can retire it. A password change puts the new entry up and retires the old; the first form (the lookup
// key as author) is read, upgraded on sign-in and retired with the old password. An in-memory relay stands
// in for the pool and the sync.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};
const { accountVersion, buildLegacyAccountEvent, changePassword, createAccount, deriveLookup, login, pubkeyOf, upgradeAccount } = await import('../../shared/account.js');
const { addressOf, supersedes } = await import('../../shared/events.js');
const { bytesToHex, generateSecretKey, matchFilters } = await import('../../shared/nostr.mjs');

/** A relay in memory: newest version per address, deletions honoured, read through fetch(). */
function relay() {
  const events = new Map();
  const put = (ev) => {
    if (ev.kind === 5) {
      for (const t of ev.tags) if (t[0] === 'a') for (const [id, e] of events) if (addressOf(e) === t[1] && e.pubkey === t[1].split(':')[1]) events.delete(id);
      return;
    }
    const address = addressOf(ev);
    for (const [id, e] of events) if (address && addressOf(e) === address && e.pubkey === ev.pubkey) (supersedes(ev, e) ? events.delete(id) : null);
    if (![...events.values()].some((e) => address && addressOf(e) === address && e.pubkey === ev.pubkey)) events.set(ev.id, ev);
  };
  return {
    events,
    pool: { online: true, fetch: async (filters) => [...events.values()].filter((e) => matchFilters(filters, e)) },
    sync: { publish: async (ev) => put(ev) },
  };
}

const sk = bytesToHex(generateSecretKey());
const pk = pubkeyOf(sk);
const user = 'unit_user';

test('create, sign in, change the password without the old one, the old password opens nothing', async () => {
  const r = relay();
  const made = await createAccount(r, user, 'first-river-candle-orbit', sk);
  assert.equal(made.event.pubkey, pk, 'the user key authors the entry');
  assert.equal(accountVersion(made.event), 2);
  const first = await login(r.pool, user, 'first-river-candle-orbit');
  assert.equal(first.sk, sk);
  assert.equal(first.version, 2);
  const changed = await changePassword(r, { skHex: sk, username: user, newPassword: 'second-velvet-lamp-harbor', old: { lookupPk: made.lookupPk, version: 2 } });
  assert.notEqual(changed.lookupPk, made.lookupPk);
  const second = await login(r.pool, user, 'second-velvet-lamp-harbor');
  assert.equal(second.sk, sk, 'the new password opens the account');
  await assert.rejects(login(r.pool, user, 'first-river-candle-orbit'), /Wrong username or password/, 'the old password no longer does');
  await assert.rejects(changePassword(r, { skHex: sk, username: user, newPassword: 'second-velvet-lamp-harbor', old: { lookupPk: changed.lookupPk, version: 2 } }), /password you have/);
});

test('a decoy at the account’s address, under someone else’s key, newer and first: sign-in still finds the account', async () => {
  const r = relay();
  const made = await createAccount(r, 'decoy_user', 'sound-copper-meadow-wrist', sk);
  const lookupPk = made.lookupPk;
  // anyone who has read the address (the entry is found by its author's npub) puts a newer entry of their own there
  const { makeAddressable } = await import('../../shared/events.js');
  const { KINDS } = await import('../../shared/events.js');
  const decoy = makeAddressable(KINDS.ACCOUNT, lookupPk, 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', bytesToHex(generateSecretKey()));
  decoy.created_at = made.event.created_at + 60;
  // a relay as relays answer: the newest first, one at a time, and done when the caller has had enough
  const pool = {
    online: true,
    fetch: async (filters, { until = null } = {}) => {
      const found = [];
      for (const e of [decoy, made.event].filter((x) => matchFilters(filters, x))) {
        found.push(e);
        if (until && (await until([...found]))) break;
      }
      return found;
    },
  };
  const back = await login(pool, 'decoy_user', 'sound-copper-meadow-wrist');
  assert.equal(back.sk, sk, 'the decoy did not end the lookup: the entry that opens did');
});

test('a hub that asks for proof of work gets it on a new entry and on a password change; the entry still opens', async () => {
  const { getPow } = await import('nostr-tools/nip13');
  const r = relay();
  const steps = [];
  const made = await createAccount(r, 'pow_user', 'first-river-candle-orbit', sk, (msg) => steps.push(msg), { pow: 8 });
  assert.ok(getPow(made.event.id) >= 8, 'the entry carries the work');
  assert.ok(made.event.tags.some((t) => t[0] === 'nonce'), 'with its nonce');
  assert.ok(steps.includes('account.progress.work'), 'the person sees the work being done');
  assert.equal((await login(r.pool, 'pow_user', 'first-river-candle-orbit')).sk, sk, 'and it opens as any entry');
  const changed = await changePassword(r, { skHex: sk, username: 'pow_user', newPassword: 'second-velvet-lamp-harbor', old: { lookupPk: made.lookupPk, version: 2 }, pow: 8 });
  assert.ok(getPow(changed.event.id) >= 8, 'the new password’s entry too');
  const plain = await createAccount(relay(), 'plain_user', 'first-river-candle-orbit', sk);
  assert.ok(!plain.event.tags.some((t) => t[0] === 'nonce'), 'no work where the hub asks for none');
});

test('an entry in the first form signs in, is carried to today’s form, and is retired with the old password on a change', async () => {
  const r = relay();
  const lookup = await deriveLookup(user, 'legacy-ozone-paper-zebra');
  r.sync.publish(await buildLegacyAccountEvent(lookup, sk));
  const found = await login(r.pool, user, 'legacy-ozone-paper-zebra');
  assert.equal(found.version, 1);
  assert.equal(found.sk, sk);
  await upgradeAccount(r, found.lookup, sk);
  const again = await login(r.pool, user, 'legacy-ozone-paper-zebra');
  assert.equal(again.version, 2, 'the same password now opens today’s form');
  assert.equal(again.event.pubkey, pk);
  assert.ok(![...r.events.values()].some((e) => e.pubkey === lookup.lookupPk && e.content), 'the first form is retired');
  // a device that still thinks the entry is in its first form asks for the old password and retires both forms
  await assert.rejects(changePassword(r, { skHex: sk, username: user, newPassword: 'third-anchor-violin-grape', old: { lookupPk: lookup.lookupPk, version: 1 } }), /current password too/);
  await assert.rejects(changePassword(r, { skHex: sk, username: user, newPassword: 'third-anchor-violin-grape', oldPassword: 'not it, surely', old: { lookupPk: lookup.lookupPk, version: 1 } }), /not the current password/);
  await changePassword(r, { skHex: sk, username: user, newPassword: 'third-anchor-violin-grape', oldPassword: 'legacy-ozone-paper-zebra', old: { lookupPk: lookup.lookupPk, version: 1 } });
  assert.equal((await login(r.pool, user, 'third-anchor-violin-grape')).sk, sk);
  await assert.rejects(login(r.pool, user, 'legacy-ozone-paper-zebra'), /Wrong username or password/);
});

test('an entry in today’s form must be published by the key it holds', async () => {
  const r = relay();
  const other = bytesToHex(generateSecretKey());
  const lookup = await deriveLookup(user, 'planted-cabin-ladder-mango');
  // someone else publishing an entry that holds my key, under their own key: not an account of mine
  const { makeAddressable, seal } = await import('../../shared/events.js');
  r.sync.publish(makeAddressable(30790, lookup.lookupPk, await seal(lookup.wrapKey, { v: 2, sk, alias: user }), other, [['v', '2']]));
  await assert.rejects(login(r.pool, user, 'planted-cabin-ladder-mango'), /Wrong username or password/);
});

test('an account password is held to what offline guessing would take: common ones, the username in it, and weak ones are refused', async () => {
  const { passwordIssue } = await import('../../shared/account.js');
  const r = relay();
  for (const [pass, code] of [
    ['short', 'account.error.password'],
    ['password123', 'account.error.passwordWeak'],
    ['aaaaaaaaaaaa', 'account.error.passwordWeak'],
    ['qwertyuiop1', 'account.error.passwordWeak'],
    ['ada_lovelace2026', 'account.error.passwordName'],
  ]) {
    assert.equal(await passwordIssue(pass, 'ada_lovelace'), code, pass);
    await assert.rejects(createAccount(r, 'ada_lovelace', pass, sk), (err) => err.code === code, pass);
  }
  assert.equal(await passwordIssue('river-candle-orbit-velvet', 'ada_lovelace'), null, 'four random words');
  assert.equal(await passwordIssue('Tq8#vL2!mZ9p', 'ada_lovelace'), null, 'twelve random characters');
  const made = await createAccount(r, 'ada_lovelace', 'river-candle-orbit-velvet', sk);
  await assert.rejects(changePassword(r, { skHex: sk, username: 'ada_lovelace', newPassword: 'password1234', old: { lookupPk: made.lookupPk, version: 2 } }), (err) => err.code === 'account.error.passwordWeak');
});

test('more decoys at an account’s address than a relay hands over at once: the signpost says whose entry it is; an account from before it is found further back', async () => {
  const { KINDS, sign } = await import('../../shared/events.js');
  const CAP = 500; // what a relay gives for a filter that names no limit, or more than it allows
  const flooded = (withSignpost) => {
    const r = relay();
    const all = (f) => [...r.events.values()].filter((e) => matchFilters([f], e)).sort((a, b) => b.created_at - a.created_at);
    r.asked = 0;
    r.pool = {
      online: true,
      openUrls: () => ['wss://one'],
      fetch: async (filters, { until = null } = {}) => {
        const found = [];
        for (const f of filters) for (const e of all(f).slice(0, CAP)) {
          found.push(e);
          if (until && (await until([...found]))) return found;
        }
        return found;
      },
      fetchFrom: async (_url, filters) => {
        r.asked++;
        return filters.flatMap((f) => all(f).filter((e) => e.created_at <= (f.until ?? Number.POSITIVE_INFINITY)).slice(0, Math.min(f.limit || CAP, CAP)));
      },
    };
    r.flood = async (n) => {
      const entry = [...r.events.values()].find((e) => e.kind === KINDS.ACCOUNT && e.pubkey === pk && e.content);
      const d = entry.tags.find((t) => t[0] === 'd')[1];
      if (!withSignpost) for (const [id, e] of r.events) if (e.pubkey === d) r.events.delete(id);
      for (let i = 0; i < n; i++) {
        const ev = sign({ kind: KINDS.ACCOUNT, created_at: entry.created_at + 60 + i, tags: [['d', d], ['v', '2']], content: entry.content }, bytesToHex(generateSecretKey()));
        r.events.set(ev.id, ev);
      }
    };
    return r;
  };
  const pass = 'copper-lantern-orbit-velvet';
  const a = flooded(true);
  await createAccount(a, 'ada_grows', pass, sk);
  await a.flood(700);
  const found = await login(a.pool, 'ada_grows', pass);
  assert.equal(found.sk, sk);
  assert.equal(found.signpost, true);
  assert.equal(a.asked, 0, 'nothing had to be read back');
  await assert.rejects(login(a.pool, 'ada_grows', 'another-river-candle-orbit'), /Wrong username or password/);
  const b = flooded(false);
  await createAccount(b, 'ada_grows', pass, sk);
  await b.flood(700);
  const old = await login(b.pool, 'ada_grows', pass);
  assert.equal(old.sk, sk, 'found on the second page');
  assert.equal(old.signpost, false, 'the sign-in puts one up now');
  // a signpost says nothing in the clear: whose account it is stays between the entry and its password
  const post = [...a.events.values()].find((e) => e.kind === KINDS.ACCOUNT && e.tags.some((t) => t[0] === 'd' && t[1] === 'who'));
  assert.ok(post && !JSON.stringify(post).includes(pk));
});
