// What one new key can hide by writing five hundred events of a kind, on relays that answer with the newest five
// hundred: nothing that decides (moderators' marks, reports and approvals, bans, the likes of a seller). Until 0.38.2
// each of these went by the first answer. After the review's scripts.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

const mem = new Map();
globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
const { KINDS, now, seal, sign } = await import('../../shared/events.js');
const { resolveSpaces, spaceReadKey } = await import('../../shared/spaces.js');
const { Standing, standingRule } = await import('../../shared/standing.js');
const { Social } = await import('../../shared/social.js');
const { Sellers, sellerRule } = await import('../../shared/sellers.js');
const { MarketData } = await import('../../apps/market/data/market.js');
const { Notices } = await import('../../apps/notices/data/notices.js');
const { mineNonce } = await import('../../shared/pow.js');
const { device, person, relay, wait } = await import('./capped-net.mjs');

const DAY = 86_400;
const FAR = 4_102_444_800; // 2100
const mod = person();
const attacker = person();
const all = resolveSpaces({ id: 'hub', moderators: [mod.pk], spaces: [{ id: 'grow' }, { id: 'trade' }, { id: 'board' }] });
const [grow, trade, board] = all;
const byId = (id) => all.find((s) => s.id === id) || null;
const spaces = { spaces: all, get: byId, onChange: () => () => {} };
const RULE = standingRule({ space: 'grow', days: 60, posts: 3 }, byId);
const label = (who, ns, value, tags, at) => sign({ kind: KINDS.LABEL, created_at: at, tags: [['L', ns], ['l', value, ns], ...tags], content: '' }, who.sk);
const seenBy = (pks, at) => label(mod, 'wjs/standing', 'seen', [['a', grow.address], ...pks.map((pk) => ['p', pk])], at);
const flood = (r, kind, tags, content = '', n = 500) => {
  for (let i = 0; i < n; i++) r.put(sign({ kind, created_at: now(), tags: [...tags, ['n', String(i)]], content }, attacker.sk));
};
const post = async (who, d, at) => {
  const { k, kid } = spaceReadKey(grow);
  return sign({ kind: KINDS.FEED_ENTRY, created_at: at, tags: [['d', d], ['a', grow.address], ['key', kid]], content: await seal(k, { v: 1, text: d }) }, who.sk);
};
const standingOn = async (net, who = person()) => new Standing(net, { spaces, identity: () => who, rule: RULE }).start();
const until = async (what, ms = 4000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(20)) if (await what()) return true;
  return false;
};
beforeEach(() => mem.clear());

test('a moderator’s mark and report stand under 500 likes and 500 labels by a new key', async () => {
  const r = relay();
  const w = person();
  const entry = (who, d) => ({ pubkey: who.pk, address: `30820:${who.pk}:${d}` });
  const [adult, bad, mine] = [entry(w, 'adult'), entry(w, 'bad'), entry(attacker, 'mine')];
  r.put(label(mod, 'wjs/mark', 'adult', [['a', adult.address], ['p', w.pk], ['k', '30820'], ['a', grow.address]], now() - 3600));
  r.put(sign({ kind: KINDS.REPORT, created_at: now() - 3600, tags: [['p', w.pk, 'illegal'], ['a', bad.address], ['k', '30820'], ['a', grow.address]], content: '' }, mod.sk));
  flood(r, KINDS.REACTION, [['a', mine.address], ['k', '30820']], '+');
  flood(r, KINDS.REACTION, [['a', adult.address], ['k', '30820']], '+');
  flood(r, KINDS.LABEL, [['a', adult.address], ['L', 'wjs/mark'], ['l', 'none', 'wjs/mark']]);
  const s = new Social(device(r), person(), { space: grow }).start();
  s.watch([adult.address, bad.address, mine.address]);
  assert.ok(await until(() => s.isRead(adult.address) && s.marked(adult.address)?.mark === 'adult'), 'the mark is found');
  assert.equal(s.marked(adult.address).by, 'moderator');
  assert.equal(s.collapsed(bad), 'moderator');
  s.stop();
});

test('who sells: a moderator’s word and honest likes are found under the flood', async () => {
  const r = relay();
  const seller = person();
  const approved = person();
  const likers = [person(), person(), person()];
  const posts = [];
  for (const p of [seller, ...likers])
    for (let i = 0; i < 3; i++) {
      r.put(await post(p, `p${i}`, now() - 5 * DAY));
      if (p === seller) posts.push(`30820:${p.pk}:p${i}`);
    }
  r.put(seenBy([seller, ...likers].map((p) => p.pk), now() - 61 * DAY));
  for (const l of likers) for (const a of posts) r.put(sign({ kind: KINDS.REACTION, created_at: now() - 4 * DAY, tags: [['a', a], ['k', '30820']], content: '+' }, l.sk));
  const status = async (pk, want) => {
    const net = device(r);
    const me = person();
    const standing = await standingOn(net, me);
    const s = await new Sellers({ market: net, feed: net }, me, { space: trade, rule: sellerRule({ space: 'grow', posts: 3, likes: 3 }, byId), standing }).start();
    await until(() => s.status(pk).ok === want);
    const found = s.status(pk);
    s.stop();
    standing.stop();
    return found;
  };
  for (const a of posts) flood(r, KINDS.REACTION, [['a', a], ['k', '30820']], '+');
  assert.equal((await status(seller.pk, true)).ok, true, 'three likes each, under 500 of a new key');
  r.put(label(mod, 'wjs/seller', 'revoked', [['p', seller.pk], ['a', trade.address]], now() - 3 * DAY));
  r.put(label(mod, 'wjs/seller', 'approved', [['p', approved.pk], ['a', trade.address]], now() - 3 * DAY));
  flood(r, KINDS.LABEL, [['a', trade.address], ['L', 'wjs/seller'], ['l', 'approved', 'wjs/seller'], ['p', seller.pk]]);
  const no = await status(seller.pk, false);
  assert.equal(no.ok, false);
  assert.equal(no.revoked, true);
  assert.equal((await status(approved.pk, true)).approved, true);
});

test('a label or a report dated far ahead moves no moderator’s next word there', async () => {
  const lax = relay();
  const strict = [relay({ maxAhead: 900 }), relay({ maxAhead: 900 })];
  const seller = person();
  const rule = sellerRule({ space: 'grow', posts: 0, likes: 0 }, byId);
  const net = device([lax, ...strict]);
  const data = new MarketData(net, mod, { space: trade, audiences: () => null });
  const mine = await new Sellers({ market: net }, mod, { space: trade, rule }).start();
  await data.decideSeller(seller.pk, 'approved', mine.lastAt(seller.pk));
  lax.put(label(seller, 'wjs/seller', 'approved', [['p', seller.pk], ['a', trade.address]], FAR));
  await wait(40);
  const said = await data.decideSeller(seller.pk, 'revoked', mine.lastAt(seller.pk));
  assert.ok((said?.created_at ?? 0) < now() + 600);
  assert.deepEqual(net.refused, [], 'no relay refuses it');
  const buyer = await new Sellers({ market: device(strict) }, person(), { space: trade, rule }).start();
  await wait(60);
  assert.equal(buyer.status(seller.pk).ok, false);
  mine.stop();
  buyer.stop();
});

test('the oldest ban is known, however many came after it; an answer that never came is asked for again', async () => {
  const r = relay();
  const old = person();
  r.put(label(mod, 'wjs/ban', 'banned', [['p', old.pk], ...all.map((s) => ['a', s.address])], now() - 300 * DAY));
  for (let i = 0; i < 1200; i++) r.put(label(mod, 'wjs/ban', 'banned', [['p', person().pk], ['a', grow.address]], now() - 200 * DAY + i * 60));
  const net = device(r);
  const ask = net.pool.fetchFrom;
  let slow = true;
  net.pool.fetchFrom = async (...args) => {
    if (slow) throw new Error('no answer');
    return ask(...args);
  };
  const first = await standingOn(net);
  await wait(80);
  assert.equal(Boolean(first.banned(old.pk, grow)), false);
  first.stop();
  slow = false;
  const next = await standingOn(net);
  assert.ok(await until(() => next.banned(old.pk, grow)), 'the next page asks again, and does not wait a day');
  next.stop();
});

test('the day someone is first seen comes from a post one can read, and junk in front of it changes nothing', async () => {
  const r = relay();
  const honest = person();
  r.put(await post(honest, 'hello', now() - 1800));
  for (let i = 0; i < 1500; i++) r.put(sign({ kind: KINDS.FEED_ENTRY, created_at: now() - 1, tags: [['d', `j${i}`], ['a', grow.address]], content: 'x' }, attacker.sk));
  const st = await standingOn(device(r), mod);
  assert.ok(await until(() => st.since(honest.pk) > 0), 'the newcomer is seen');
  assert.ok(!st.since(attacker.pk), 'who wrote nothing readable is not');
  st.stop();
});

test('DevBoard: a moderator’s report holds under notes and votes that no work was done for; a vote taken back stays taken back', async () => {
  mem.set('devboard.pow', '8');
  const r = relay();
  const w = person();
  const mined = (who, ev) => sign(mineNonce({ pubkey: who.pk, created_at: now(), ...ev }, 8).event, who.sk);
  const note = (title, at) =>
    mined(w, {
      kind: KINDS.DEVBOARD_POST,
      created_at: at,
      tags: [['d', title], ['expiration', String(at + 7 * DAY)], ['a', board.address]],
      content: JSON.stringify({ type: 'hiring', title, text: 'x', contact: 'y' }),
    });
  for (const [i, title] of ['one', 'two', 'scam'].entries()) r.put(note(title, now() - 3600 - i));
  r.put(mined(mod, { kind: KINDS.REPORT, created_at: now() - 1000, tags: [['p', w.pk, 'spam'], ['a', `30810:${w.pk}:scam`], ['k', '30810']], content: '' }));
  const voter = person();
  const vote = (at, content) => mined(voter, { kind: KINDS.REACTION, created_at: at, tags: [['a', `30810:${w.pk}:one`], ['k', '30810']], content });
  r.put(vote(now() - 40, '-'));
  r.put(vote(now() - 30, ''));
  flood(r, KINDS.REACTION, [['a', 'x'], ['k', '30810']], '+');
  flood(r, KINDS.REPORT, [['a', `30810:${w.pk}:one`], ['k', '30810']]);
  for (let i = 0; i < 500; i++) r.put(sign({ kind: KINDS.DEVBOARD_POST, created_at: now(), tags: [['d', `x${i}`], ['a', board.address]], content: '' }, attacker.sk));
  const n = await new Notices(device(r), person(), { space: board }).start();
  const shown = () => n.visible(() => false, (pk) => pk === mod.pk);
  assert.ok(await until(() => shown().length === 3 && shown().some((p) => p.collapsed)), JSON.stringify(shown().map((p) => [p.data.title, p.collapsed])));
  assert.deepEqual(shown().filter((p) => p.collapsed).map((p) => p.data.title), ['scam']);
  assert.equal(shown().find((p) => p.data.title === 'one').score, 0);
  n.stop?.();
});
