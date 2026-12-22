// The second secret and the post-quantum envelope in Chromium (0.33): a device key from before gets its second
// secret by itself and its settings move; an account from before is told once, gets one with its password (in its
// entry, under the password), its settings (also those of an app not open) and its boards' wallet move and leave
// tombstones, and its key is published; the account's other device is asked for the password and reads on; a new
// device signs in and has the secret; messages between people who have it travel in an envelope that the nostr key
// alone does not open; someone who has not updated is written to and read as before.
// Since 0.34: an audience from before gets its one new epoch, whose key comes from the second secret; envelopes are
// signed, and one that is not says so; friends pin each other's signing key, and a key event the pinned key did not
// sign is kept aside (nothing is sealed to it) until the person accepts it.
// Since 0.34.1: a device that signs in to an account with a history shows none of it as new: a friend request that
// was turned down does not come back, a message from last week is there and not announced, the friends are as they were.
//
// A distribution runs it against its own site:
//   import { quantumSuite } from 'kiwi-framework/test/e2e/quantum.mjs';
//   await run('quantum', (env) => quantumSuite(env, { chat: `${env.base}uplink/`, boards: `${env.base}loadout/`, settings: `${env.base}settings.html` }), { webRoot: site });
// Run directly, it builds a test hub with the chat and the boards.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { buildAccountEvent, deriveLookup, newRoot, openAccountEvent, selfKey, selfKey2 } from '../../shared/account.js';
import { audienceKey, audienceKey2 } from '../../shared/audiences.js';
import { KINDS, fingerprint, keyId, makeAddressable, open, seal } from '../../shared/events.js';
import { bytesToHex, generateSecretKey, getPublicKey, hexToBytes, nip59, sha256 } from '../../shared/nostr.mjs';
import { KEY_BYTES, buildKeyEvent, kemKeys, keyFromEvent, selfSigned, sigKeys, signingTags, unwrapRumor, wrapRumor } from '../../shared/pq.js';
import { absent, device, run, testHub, until } from './env.mjs';

const step = (s) => console.log(`• ${s}`);
const texts = (page, sel) => page.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));
const dOf = (ev) => ev.tags.find((t) => t[0] === 'd')?.[1];
const keypair = () => {
  const sk = bytesToHex(generateSecretKey());
  return { sk, pk: getPublicKey(hexToBytes(sk)) };
};

/**
 * @param {any} env  from env.mjs (run)
 * @param {{ chat: string, boards: string, settings: string }} where  the chat and the boards mounts, the settings page
 */
export async function quantumSuite(env, { chat, boards, settings }) {
  const hub = settings.replace(/[^/]*$/, '');
  // the two mounts under the names this hub gives them (Armory: loadout, uplink): an order keeps only ids the hub has
  const mountId = (url) => url.replace(/\/$/, '').split('/').pop();
  const order = [mountId(boards), mountId(chat)];
  const init = ({ relay, identity }) => {
    localStorage.setItem('wjs.relays', JSON.stringify([relay]));
    if (identity && !localStorage.getItem('wjs.identity')) localStorage.setItem('wjs.identity', JSON.stringify(identity));
  };
  const dev = (name, identity = null) => device(env, name, init, { relay: env.nostrUrl, identity });
  const idOf = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('wjs.identity')));
  const mine = (pk, kinds) => env.relayEvents([{ kinds, authors: [pk] }]);
  const settingsOf = async (pk) => Object.fromEntries((await mine(pk, [KINDS.SETTINGS])).map((e) => [dOf(e), e]));
  /** A settings event in the first form, as a version before 0.33 wrote it. */
  const publishFirst = async (sk, d, data) => env.relayPublish(makeAddressable(KINDS.SETTINGS, d, await seal(selfKey(sk), { ...data, u: Date.now() - 60_000 }), sk));
  const messages = (page) => texts(page, '#messages .msg p');
  const talk = async (page, pk) => {
    await page.goto(`${chat}#/dm/${pk}`);
    await page.waitForSelector('#composer textarea');
  };
  const say = async (page, text) => {
    await page.fill('#composer textarea', text);
    await page.press('#composer textarea', 'Enter');
  };

  step('a device key from before: it gets its second secret by itself after its first sync, and its settings move');
  const old = keypair();
  await publishFirst(old.sk, 'suite', { appOrder: ['boards', 'chat'] });
  // it has posted to its friends before: an audience in its first epoch, whose key came from the nostr key
  await publishFirst(old.sk, 'audiences', { 'ep:friends': 1, 'to:friends': { e: 1, pks: [] } });
  const O = await dev('O', { ...old, alias: null, created: Date.now() - 86_400_000 });
  await O.goto(hub);
  await until(async () => /^[0-9a-f]{64}$/.test((await idOf(O)).root || ''), 'the device key has a second secret', 30000);
  const rootO = (await idOf(O)).root;
  await until(async () => Boolean((await settingsOf(old.pk))['suite/2']), 'its settings are in the second form', 30000);
  await until(async () => (await open(selfKey(old.sk), (await settingsOf(old.pk)).suite.content)).moved === 2, 'and the first form is a tombstone', 20000);
  assert.deepEqual((await open(selfKey2(rootO), (await settingsOf(old.pk))['suite/2'].content)).appOrder, ['boards', 'chat'], 'what it held came along');
  await assert.rejects(open(selfKey(old.sk), (await settingsOf(old.pk))['suite/2'].content), 'the nostr key does not open the second form');
  assert.ok(await absent(O, '#secretGate'));
  // its audience gets one new epoch, the first whose key comes from the second secret; the first epoch's still opens
  await until(async () => (await O.evaluate(() => window.kiwi.audiences.rootFrom('friends'))) === 2, 'the audience has its new epoch', 30000);
  const epoch = await O.evaluate(async () => {
    const c = await window.kiwi.audiences.current('friends');
    return { epoch: c.epoch, kid: c.kid };
  });
  assert.deepEqual(epoch, { epoch: 2, kid: keyId(audienceKey2(rootO, 'friends', 2)) }, 'its key is the second secret’s');
  const firstKid = keyId(audienceKey(old.sk, 'friends', 1));
  assert.equal(await O.evaluate((kid) => Boolean(window.kiwi.audiences.key(window.kiwi.identity().pk, kid)), firstKid), true, 'what was posted before still opens');
  await O.ctx.close();

  step('an account from before: told once; with its password it gets a second secret, kept in the account under the password');
  const alias = `q${Date.now().toString(36)}`;
  const pass = 'correct horse battery staple';
  const acct = keypair();
  const lookup = await deriveLookup(alias, pass);
  await env.relayPublish(await buildAccountEvent(lookup, acct.sk)); // an entry as 0.32 wrote it: no second secret
  await publishFirst(acct.sk, 'suite', { alias, accountPk: lookup.lookupPk, appOrder: ['chat', 'boards'] });
  await publishFirst(acct.sk, 'feed', { audience: 'friends' }); // an app this hub does not even mount: no page will open it
  // a board in its wallet, as 0.32 kept it: in a slot anyone could compute from the board's address
  const board = { pub: keypair().pk, k: bytesToHex(generateSecretKey()), type: 'check', title: 'Old list', added: Date.now() - 86_400_000, u: Date.now() - 86_400_000 };
  const oldSlot = bytesToHex(sha256(new TextEncoder().encode(`wjs/loadout/wallet|${board.pub}`))).slice(0, 32);
  await env.relayPublish(makeAddressable(KINDS.LOADOUT_WALLET, oldSlot, await seal(selfKey(acct.sk), board), acct.sk));
  const legacy = { ...acct, alias, accountPk: lookup.lookupPk, accountVersion: 2, created: Date.now() - 86_400_000, since: Date.now() - 86_400_000 };
  const A = await dev('A', legacy);
  await A.goto(hub);
  await until(async () => (await texts(A, '.toast')).some((x) => /quantum computers/.test(x)), 'the start page says the account can be sealed better', 30000);
  assert.equal((await idOf(A)).root, undefined, 'an account’s second secret is never made without its password');
  await A.goto(`${settings}#account`);
  await A.waitForSelector('#secondSecret[data-state=offer]', { timeout: 20000 });
  assert.ok(await absent(A, '#secretGate'), 'nothing is in the way: the account works as it did');
  await A.fill('#secondSecret [name=pass]', 'not the password at all');
  await A.click('#secondSecretBtn');
  await A.waitForSelector('#secondSecretError:not([hidden])', { timeout: 60000 });
  assert.match(await A.textContent('#secondSecretError'), /not this account’s password/);
  await A.fill('#secondSecret [name=pass]', pass);
  await A.click('#secondSecretBtn');
  await A.waitForSelector('#secondSecret[data-state=ok]', { timeout: 60000 });
  const rootA = (await idOf(A)).root;
  assert.match(rootA, /^[0-9a-f]{64}$/);
  const entries = await env.relayEvents([{ kinds: [KINDS.ACCOUNT], '#d': [lookup.lookupPk] }]);
  assert.equal(entries.length, 1, 'one entry at the account’s address');
  const entry = await openAccountEvent(entries[0], lookup.wrapKey);
  assert.equal(entry.root, rootA, 'the entry holds the second secret');
  assert.equal(entry.sk, acct.sk);
  assert.ok(!JSON.stringify(entries[0]).includes(rootA), 'under the password, not in the clear');

  step('its settings move, also those of an app no page has open; its key is published');
  await until(
    async () => {
      const now = await settingsOf(acct.pk);
      return 'suite/2' in now && 'feed/2' in now;
    },
    'suite and feed are in the second form',
    40000,
  );
  await until(
    async () => {
      const now = await settingsOf(acct.pk);
      return (await open(selfKey(acct.sk), now.suite.content)).moved === 2 && (await open(selfKey(acct.sk), now.feed.content)).moved === 2;
    },
    'both first forms are tombstones',
    40000,
  );
  const moved = await settingsOf(acct.pk);
  assert.equal((await open(selfKey2(rootA), moved['feed/2'].content)).audience, 'friends');
  assert.equal((await open(selfKey2(rootA), moved['suite/2'].content)).alias, alias);
  for (const d of Object.keys(moved).filter((d) => !d.endsWith('/2'))) {
    assert.deepEqual(Object.keys(await open(selfKey(acct.sk), moved[d].content)).filter((k) => k !== 'u'), ['moved'], `nothing of ${d} is left under the nostr key`);
  }
  await until(async () => (await mine(acct.pk, [KINDS.PQ_KEY])).length === 1, 'the post-quantum key is on the relay', 30000);
  const keyEvent = (await mine(acct.pk, [KINDS.PQ_KEY]))[0];
  assert.equal(keyFromEvent(keyEvent).length, KEY_BYTES);
  assert.equal(bytesToHex(keyFromEvent(keyEvent)), bytesToHex((await kemKeys(rootA)).publicKey), 'the key the second secret gives');

  step('its boards move: the wallet’s entry is sealed again, in a slot only the second secret names');
  await A.goto(boards);
  await A.waitForSelector('.home');
  await until(async () => (await texts(A, '.board-title')).includes('Old list'), 'the board from before is in the list', 30000);
  await until(async () => (await mine(acct.pk, [KINDS.LOADOUT_WALLET])).length === 2, 'the wallet has the entry in both slots', 30000);
  const slots = await mine(acct.pk, [KINDS.LOADOUT_WALLET]);
  const there = slots.find((e) => dOf(e) !== oldSlot);
  assert.equal((await open(selfKey2(rootA), there.content)).pub, board.pub, 'the entry, under the second secret');
  assert.equal((await open(selfKey2(rootA), there.content)).k, board.k, 'with the board’s key');
  await until(async () => (await open(selfKey(acct.sk), (await mine(acct.pk, [KINDS.LOADOUT_WALLET])).find((e) => dOf(e) === oldSlot).content)).moved === 2, 'the old slot is a tombstone', 20000);

  step('the account’s other device, signed in before: it is asked for the password, and reads on once it has it');
  const B = await dev('B', legacy);
  await B.goto(settings);
  await B.waitForSelector('#secretGate[data-state=needed]', { timeout: 40000 });
  assert.match(await B.textContent('#secretTitle'), /second secret/);
  assert.equal((await idOf(B)).root, undefined);
  await B.fill('#secretForm [name=pass]', 'not the password at all');
  await B.click('#secretGo');
  await B.waitForSelector('#secretError:not([hidden])', { timeout: 60000 });
  assert.ok(await B.$('#secretGate'), 'a wrong password does not pass');
  await B.fill('#secretForm [name=pass]', pass);
  await B.click('#secretGo');
  await until(async () => await absent(B, '#secretGate'), 'the gate lifts', 60000);
  assert.equal((await idOf(B)).root, rootA, 'the same secret, from the account');
  // what A changes now reaches B: both read and write the second form
  await A.goto(hub);
  await A.waitForSelector('#apps');
  await A.evaluate((o) => window.kiwi.setAppOrder(o), order);
  assert.deepEqual(await A.evaluate(() => window.kiwi.suite.get('appOrder', [])), order, 'the order A set names mounts this hub has');
  await until(async () => (await B.evaluate(() => window.kiwi.suite.get('appOrder', []))).join() === order.join(), 'A’s change on B', 30000);
  assert.equal((await mine(acct.pk, [KINDS.PQ_KEY])).length, 1, 'one key for the account');

  step('a new device signs in with username and password: the second secret comes with the account');
  const C = await dev('C');
  await C.goto(settings);
  await C.waitForSelector('#authForm');
  await C.fill('#authForm [name=alias]', alias);
  await C.fill('#authForm [name=pass]', pass);
  await C.click('#authBtn');
  await until(async () => (await C.textContent('#accountBody')).includes(alias), 'signed in', 60000);
  assert.equal((await idOf(C)).root, rootA);
  await C.waitForSelector('#secondSecret[data-state=ok]');
  assert.ok(await absent(C, '#secretGate'));
  await until(async () => (await C.evaluate(() => window.kiwi.suite.get('appOrder', []))).join() === order.join(), 'and the settings', 30000);
  await C.ctx.close();

  step('messages between people who have the secret travel in an envelope: the nostr key alone opens the wrap, not the message');
  const D = await dev('D'); // a new device key: made with its second secret
  await D.goto(chat);
  await D.waitForSelector('#chatTabs');
  const dee = await idOf(D);
  assert.match(dee.root, /^[0-9a-f]{64}$/);
  await until(async () => (await mine(dee.pk, [KINDS.PQ_KEY])).length === 1, 'D’s key is on the relay', 30000);
  await talk(D, acct.pk);
  await say(D, 'the mix is 2-1-3');
  await talk(A, dee.pk);
  await until(async () => (await messages(A)).includes('the mix is 2-1-3'), 'A reads it', 30000);
  await say(A, 'noted, thank you');
  await until(async () => (await messages(D)).includes('noted, thank you'), 'D reads the answer', 30000);
  // sealed, and signed: each holds the other's signing key (from the key event, which that key vouches for)
  await A.waitForSelector('#pqMark[data-state=signed]');
  await D.waitForSelector('#pqMark[data-state=signed]');
  for (const ev of [...(await mine(acct.pk, [KINDS.PQ_KEY])), ...(await mine(dee.pk, [KINDS.PQ_KEY]))]) assert.equal(await selfSigned(ev), true, 'a key event carries its signing key’s word');
  const wraps = await env.relayEvents([{ kinds: [KINDS.GIFT_WRAP], '#p': [acct.pk] }]);
  const outer = wraps.map((w) => nip59.unwrapEvent(w, hexToBytes(acct.sk)));
  const fromD = outer.filter((r) => r.pubkey === dee.pk);
  assert.ok(fromD.length >= 1);
  assert.ok(outer.every((r) => r.kind === KINDS.PQ_ENVELOPE), 'every wrap for A holds an envelope, its own copies too');
  assert.ok(!JSON.stringify(outer).includes('2-1-3') && !JSON.stringify(outer).includes('thank you'), 'the nostr key alone does not give the words');
  const keysA = await kemKeys(rootA);
  const read = [];
  for (const w of wraps) read.push((await unwrapRumor(w, acct.sk, acct.pk, keysA)).rumor.content);
  assert.ok(read.includes('the mix is 2-1-3') && read.includes('noted, thank you'), 'with the second secret they open');
  assert.ok(
    outer.every((r) => /^[0-9a-f]{64}$/.test(JSON.parse(r.content).s) && JSON.parse(r.content).sig.length > 4000),
    'and every envelope carries a signature',
  );
  assert.equal(await A.locator('#messages .msg .nosig').count(), 0, 'no message is marked as unsigned');
  // an envelope in D's name without D's signature (a device of D's before 0.34; or someone who forges nostr's
  // signatures, one day): read, and marked
  const bare = nip59.createRumor({ kind: KINDS.CHAT_MESSAGE, created_at: Math.floor(Date.now() / 1000) + 2, tags: [['p', acct.pk]], content: 'no signature on this one' }, hexToBytes(dee.sk));
  await env.relayPublish(await wrapRumor(bare, dee.sk, acct.pk, keysA.publicKey));
  await until(async () => (await messages(A)).includes('no signature on this one'), 'A reads the unsigned one', 30000);
  assert.equal(await A.locator('#messages .msg', { hasText: 'no signature on this one' }).locator('.nosig').count(), 1);
  assert.equal(await A.locator('#messages .msg', { hasText: 'the mix is 2-1-3' }).locator('.nosig').count(), 0);

  step('friends pin each other’s signing key; a key event the pinned key did not sign is kept aside until it is accepted');
  await A.click('#notFriend [data-act=add-friend]');
  await D.goto(`${settings}#people`);
  await D.waitForSelector(`#requestList [data-accept="${acct.pk}"]`, { timeout: 30000 });
  await D.click(`#requestList [data-accept="${acct.pk}"]`);
  await A.goto(`${settings}#people`);
  await A.waitForSelector(`#friendList [data-key-pinned="${dee.pk}"]`, { timeout: 30000 });
  const pinOf = (pk) => A.evaluate((who) => window.kiwi.pins.get(`pin:${who}`)?.s, pk);
  assert.equal(await pinOf(dee.pk), (await sigKeys(dee.root)).sid, 'the fingerprint of D’s signing key');
  await until(async () => Boolean((await settingsOf(acct.pk))['pq/2']), 'the pin is in the account’s settings, under the second secret', 30000);
  await D.waitForSelector(`#friendList [data-key-pinned="${acct.pk}"]`, { timeout: 30000 });
  // the pinned keys: one code per friend, made from both keys; A and D read the same code on their screens
  const shown = async (page, sel) => (await page.textContent(sel)).replace(/\s+/g, ' ').trim();
  await A.click('#pinList summary');
  await A.waitForSelector(`#pinList [data-pin="${dee.pk}"] .pin-code`);
  await D.click('#pinList summary');
  await D.waitForSelector(`#pinList [data-pin="${acct.pk}"] .pin-code`);
  assert.equal(await shown(A, `#pinList [data-pin="${dee.pk}"] .pin-code`), await shown(D, `#pinList [data-pin="${acct.pk}"] .pin-code`), 'the same code on both');
  assert.match(await shown(D, `#pinList [data-pin="${acct.pk}"] .pin-code`), /^([0-9a-f]{4} ){7}[0-9a-f]{4}$/);
  assert.equal(await A.getAttribute(`#pinList [data-pin="${dee.pk}"]`, 'data-sid'), (await sigKeys(dee.root)).sid);
  assert.ok(await absent(A, `#pinList [data-pin="${dee.pk}"] [data-act=forget-pin]`), 'a friend’s pin is not forgotten from here');
  await D.ctx.close();
  // a key event in D's name (D's nostr signature, which a quantum computer forges one day) with keys of someone else
  const theirs = newRoot();
  const theirKem = await kemKeys(theirs);
  const current = (await mine(dee.pk, [KINDS.PQ_KEY]))[0];
  const forged = buildKeyEvent(theirKem.publicKey, dee.sk, current, await signingTags(dee.pk, theirKem.publicKey, await sigKeys(theirs)));
  assert.equal(await selfSigned(forged), true, 'valid in every way but one: D’s pinned key did not sign for it');
  await env.relayPublish(forged);
  await A.waitForSelector(`#friendList [data-key-changed="${dee.pk}"]`, { timeout: 30000 });
  await talk(A, dee.pk);
  await A.waitForSelector('#keyChanged');
  await A.waitForSelector('#pqMark[data-state=changed]');
  await say(A, 'still to the key I knew');
  const sealedFor = async (keys, text) => {
    for (const w of await env.relayEvents([{ kinds: [KINDS.GIFT_WRAP], '#p': [dee.pk] }])) {
      const got = await unwrapRumor(w, dee.sk, dee.pk, keys).catch(() => null);
      if (got?.rumor.content === text) return true;
    }
    return false;
  };
  const deeKeys = await kemKeys(dee.root);
  await until(() => sealedFor(deeKeys, 'still to the key I knew'), 'what A sends is sealed to D’s own key', 30000);
  assert.equal(await sealedFor(theirKem, 'still to the key I knew'), false, 'not to the key in the forged event');
  assert.equal(await pinOf(dee.pk), (await sigKeys(dee.root)).sid, 'and the pin has not moved');
  // A accepts it (D lost their second secret and said so, say): the pin moves, and that key is sealed to from now on
  await A.click('#keyChanged [data-act=accept-key]');
  await A.click('[data-ok]');
  await A.waitForSelector('#pqMark[data-state=signed]', { timeout: 20000 });
  assert.ok(await absent(A, '#keyChanged'));
  assert.equal(await pinOf(dee.pk), (await sigKeys(theirs)).sid, 'the pin moved, on the person’s word');
  await say(A, 'to the key I accepted');
  await until(() => sealedFor(theirKem, 'to the key I accepted'), 'sealed to the accepted key', 30000);

  step('someone who has not updated is read as before, and written to as before');
  const eve = keypair(); // another client, or a hub before 0.33: plain NIP-17
  const hello = nip59.wrapEvent({ kind: KINDS.CHAT_MESSAGE, created_at: Math.floor(Date.now() / 1000), tags: [['p', acct.pk]], content: 'hello from an old client' }, hexToBytes(eve.sk), acct.pk);
  await env.relayPublish(hello);
  await talk(A, eve.pk);
  await until(async () => (await messages(A)).includes('hello from an old client'), 'A reads the plain wrap', 30000);
  assert.ok(await absent(A, '#pqMark'), 'the conversation does not claim more than it has');
  await say(A, 'hello back');
  await until(async () => (await env.relayEvents([{ kinds: [KINDS.GIFT_WRAP], '#p': [eve.pk] }])).length === 1, 'the answer is on the relay', 30000);
  const answer = nip59.unwrapEvent((await env.relayEvents([{ kinds: [KINDS.GIFT_WRAP], '#p': [eve.pk] }]))[0], hexToBytes(eve.sk));
  assert.equal(answer.kind, KINDS.CHAT_MESSAGE, 'a plain rumor, as an old client expects');
  assert.equal(answer.content, 'hello back');

  step('a device that signs in later is not told old news: a request turned down stays gone, last week’s message is not announced');
  // someone asks to be friends and is turned down; someone else wrote a week ago
  const zed = keypair();
  const walt = keypair();
  const at = Math.floor(Date.now() / 1000);
  const asks = nip59.wrapEvent({ kind: KINDS.FRIEND_REQUEST, created_at: at, tags: [['p', acct.pk]], content: JSON.stringify({ name: 'Zed' }) }, hexToBytes(zed.sk), acct.pk);
  await env.relayPublish(asks);
  await A.goto(`${settings}#people`);
  await A.waitForSelector(`#requestList [data-ignore="${zed.pk}"]`, { timeout: 30000 });
  await A.click(`#requestList [data-ignore="${zed.pk}"]`);
  await until(async () => (await A.locator(`#requestList [data-ignore="${zed.pk}"]`).count()) === 0, 'turned down', 15000);
  const lastWeek = nip59.createRumor({ kind: KINDS.CHAT_MESSAGE, created_at: at - 6 * 86_400, tags: [['p', acct.pk]], content: 'from last week' }, hexToBytes(walt.sk));
  await env.relayPublish(await wrapRumor(lastWeek, walt.sk, acct.pk, keysA.publicKey));
  const friendsOf = (page) => page.evaluate(() => window.kiwi.people.friends().map((f) => f.pk));
  const asking = (page) => page.evaluate(() => window.kiwi.people.incoming().map((r) => r.pk));
  await until(async () => (await asking(A)).length === 0, 'nobody is asking', 15000);
  const friendsBefore = await friendsOf(A);
  assert.deepEqual(friendsBefore, [dee.pk]);
  // the new device: every notice it shows is kept, from its first page on
  const F = await dev('F');
  // its relay is slow to answer about settings, as public relays are: the old wraps reach the page seconds before the
  // account's lists do (with one quick relay on this machine they come together, and a version that read the wraps
  // against empty lists passed this step)
  await F.ctx.routeWebSocket(/.*/, (ws) => {
    const server = ws.connectToServer();
    const late = new Set(); // subscriptions that were sent a settings event: their "that is all" waits as long
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => {
      let frame = null;
      try {
        frame = JSON.parse(m);
      } catch {
        frame = null;
      }
      const settingsEvent = Array.isArray(frame) && frame[0] === 'EVENT' && frame[2]?.kind === KINDS.SETTINGS;
      if (settingsEvent) late.add(frame[1]);
      if (settingsEvent || (Array.isArray(frame) && frame[0] === 'EOSE' && late.has(frame[1]))) setTimeout(() => ws.send(m), 6000);
      else ws.send(m);
    });
  });
  await F.ctx.addInitScript(() => {
    const seen = [];
    window.__notices = seen;
    const look = () => {
      for (const el of document.querySelectorAll('.toast')) if (!seen.includes(el.textContent)) seen.push(el.textContent);
    };
    new MutationObserver(look).observe(document, { childList: true, subtree: true });
  });
  await F.goto(settings);
  await F.waitForSelector('#authForm');
  await F.fill('#authForm [name=alias]', alias);
  await F.fill('#authForm [name=pass]', pass);
  await F.click('#authBtn');
  await until(async () => (await F.textContent('#accountBody')).includes(alias), 'signed in', 60000);
  // the wraps are here, the lists are not: nothing may be made of them yet. Past 4.4 s too, when the nostr library
  // says "that is all" by itself: until 0.34.2 that counted as the relay's answer, and a relay slower than that
  // brought the old requests back all the same
  await F.waitForTimeout(5200);
  assert.deepEqual(await asking(F), [], 'no old request while the account’s lists are still on their way');
  await until(async () => (await friendsOf(F)).length === 1, 'the account’s friends on the new device', 30000);
  await F.goto(hub); // the start page, where requests and messages are announced
  await F.waitForSelector('#apps');
  await talk(F, walt.pk);
  await until(async () => (await messages(F)).includes('from last week'), 'last week’s message is there', 30000);
  await F.goto(hub);
  await F.waitForSelector('#apps');
  await F.waitForTimeout(3000);
  assert.deepEqual(await friendsOf(F), friendsBefore, 'the friends are as they were');
  assert.deepEqual(await asking(F), [], 'the request that was turned down has not come back');
  const notices = await F.evaluate(() => window.__notices);
  assert.ok(!notices.some((x) => x.includes('Zed')), `no notice about the old request: ${JSON.stringify(notices)}`);
  assert.ok(!notices.some((x) => x.includes(fingerprint(walt.pk))), `none about last week’s message: ${JSON.stringify(notices)}`);
  // and nothing was written over: the first device sees the same friends, and still nobody asking
  await A.reload();
  await A.waitForSelector('#friendList');
  await until(async () => (await friendsOf(A)).length === 1, 'the first device’s friends', 15000);
  assert.deepEqual([await friendsOf(A), await asking(A)], [friendsBefore, []]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const site = await testHub([
    { app: 'chat', name: 'Chat', icon: 'message-circle' },
    { app: 'boards', name: 'Boards', icon: 'list-checks' },
  ]);
  await run('quantum', (env) => quantumSuite(env, { chat: `${env.base}chat/`, boards: `${env.base}boards/`, settings: `${env.base}settings.html` }), { webRoot: site });
}
