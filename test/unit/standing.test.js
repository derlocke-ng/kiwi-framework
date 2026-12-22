// Whose likes and reports count, and who is banned (shared/standing.js, 0.38): an account counts once a moderator's
// device saw it long enough ago and it has posted; the dates it writes itself say nothing. New keys can neither make
// their owner a seller nor mark or fold someone else's post. A moderator's ban hides someone and can be lifted.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const mem = new Map();
globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
const { Standing, standingRule } = await import('../../shared/standing.js');
const { Social, markTags } = await import('../../shared/social.js');
const { Sellers, sellerRule, sellerTags } = await import('../../shared/sellers.js');
const { FeedData } = await import('../../apps/feed/data/feed.js');
const { audienceKey } = await import('../../shared/audiences.js');
const { KINDS, keyId, now, sign } = await import('../../shared/events.js');
const { resolveSpaces, spaceTag } = await import('../../shared/spaces.js');
const { checkDistribution, describeHub } = { ...(await import('../../shared/distribution-check.js')), ...(await import('../../shared/hubconfig.js')) };
const { bytesToHex, generateSecretKey, getPublicKey, hexToBytes, matchFilters } = await import('../../shared/nostr.mjs');

const DAY = 86_400;
const person = () => {
  const sk = bytesToHex(generateSecretKey());
  return { sk, pk: getPublicKey(hexToBytes(sk)) };
};
const mod = person();
const mod2 = person();
const all = resolveSpaces({ id: 'hub', moderators: [mod.pk, mod2.pk], spaces: [{ id: 'grow' }, { id: 'trade' }] });
const [grow, trade] = all;
const byId = (id) => all.find((s) => s.id === id) || null;
const spacesOf = (list = all) => ({ spaces: list, get: (id) => list.find((s) => s.id === id), onChange: () => () => {} });
const RULE = standingRule({ space: 'grow', days: 60, posts: 3 }, byId);
const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

/** A relay everyone shares and a device's store on it; what is asked for is noted. `most`: events in one answer, the newest. */
function relay(most = Infinity) {
  const events = [];
  const subs = new Set();
  const asked = [];
  const put = (ev) => {
    if (events.some((e) => e.id === ev.id)) return;
    events.push(ev);
    for (const s of subs) if (matchFilters(s.filters, ev)) s.onevent(ev);
  };
  const answer = (f) => events.filter((e) => matchFilters([f], e)).sort((a, b) => b.created_at - a.created_at).slice(0, Math.min(most, f.limit ?? Infinity));
  const device = () => {
    const mine = [];
    const meta = new Map();
    const listeners = new Set();
    const db = {
      put: async (ev) => {
        if (mine.some((e) => e.id === ev.id)) return;
        mine.push(ev);
        for (const fn of listeners) fn(ev, 'hub');
      },
      query: async (filters) => mine.filter((e) => matchFilters(Array.isArray(filters) ? filters : [filters], e)),
      subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
      getMeta: async (k) => meta.get(k) ?? null,
      setMeta: async (k, v) => void meta.set(k, v),
    };
    const pool = {
      urls: ['wss://r.example'],
      subscribe: (filters, h) => {
        asked.push(...filters);
        const s = { filters, onevent: h.onevent };
        subs.add(s);
        for (const f of filters) for (const ev of answer(f)) h.onevent(ev);
        setTimeout(() => h.oneose?.('wss://r.example'), 2);
        return { close: () => subs.delete(s) };
      },
      fetch: async (filters) => (asked.push(...filters), events.filter((e) => matchFilters(filters, e))),
      fetchFrom: async (_url, filters) => (asked.push(...filters), filters.flatMap(answer)),
    };
    return { db, pool, sync: { publish: async (ev) => (await db.put(ev), put(ev)) } };
  };
  return { events, asked, put, device };
}
const audiencesOf = (me) => ({
  current: async (audience) => {
    const k = audienceKey(me.sk, audience, 1);
    return { audience, epoch: 1, k, kid: keyId(k) };
  },
  key: () => null,
  audienceOf: () => null,
});
const seen = (who, pks, at, space = grow) => sign({ kind: KINDS.LABEL, created_at: at, tags: [['L', 'wjs/standing'], ['l', 'seen', 'wjs/standing'], ['a', space.address], ...pks.map((pk) => ['p', pk])], content: '' }, who.sk);
/** `n` posts of someone in the feed space, as many days old as they like to say. */
async function posts(r, who, n, audience = 'space') {
  const feed = new FeedData(r.device(), who, { space: grow, audiences: () => audiencesOf(who) });
  const out = [];
  for (let i = 0; i < n; i++) out.push(await feed.openEntry(await feed.post({ text: `post ${i} of ${who.pk.slice(0, 4)}`, audience })));
  return { feed, entries: out };
}
const standingFor = async (r, me = person(), options = {}) => {
  const net = r.device();
  const s = await new Standing(net, { spaces: spacesOf(), identity: () => me, rule: RULE, ...options }).start();
  await tick(20);
  return Object.assign(s, { net });
};

test('the rule, cleaned and checked; without one everyone counts', async () => {
  assert.deepEqual({ ...RULE, space: RULE.space.id }, { space: 'grow', days: 60, posts: 3 });
  assert.equal(standingRule(undefined, byId), null);
  assert.equal(standingRule({ space: 'nowhere', days: 60 }, byId), null);
  assert.equal(standingRule({ space: 'grow' }, byId), null);
  const anyone = await new Standing(relay().device(), { spaces: spacesOf(), identity: person }).start();
  assert.equal(anyone.counts(person().pk), true);
  assert.equal(anyone.status(person().pk), null);
  anyone.stop();
  const config = { id: 'x', name: 'X', relays: ['wss://r.example'], spaces: [{ id: 'grow' }], mounts: [] };
  const about = (standing) => checkDistribution({ ...config, standing }, []).filter((p) => p.startsWith('standing'));
  assert.deepEqual(about({ space: 'grow', days: 60, posts: 3 }), []);
  assert.deepEqual(about(null), [], 'no rule, as the framework’s own distribution says it');
  assert.equal(about({ space: 'elsewhere', days: 60 }).length, 1);
  assert.equal(about({ space: 'grow', days: -1 }).length, 1);
  assert.deepEqual(describeHub({ ...config, standing: { space: 'grow', days: 60, posts: 3 } }).standing, { space: 'grow', days: 60, posts: 3 });
});

test('an account counts when a moderator saw it 60 days ago and it has three posts; its own dates and other people’s word do not help', async () => {
  const r = relay();
  const [old, fresh, unseen, quiet, hidden] = [person(), person(), person(), person(), person()];
  await posts(r, old, 3);
  await posts(r, fresh, 5);
  await posts(r, unseen, 5);
  await posts(r, quiet, 2);
  await posts(r, hidden, 4, 'friends');
  r.put(seen(mod, [old.pk, quiet.pk, hidden.pk], now() - 61 * DAY));
  r.put(seen(mod, [fresh.pk], now() - 59 * DAY));
  r.put(seen(fresh, [fresh.pk, unseen.pk], now() - 900 * DAY)); // signed by themselves, dated long ago
  r.put(seen(mod, [unseen.pk], now() - 900 * DAY, trade)); // about another space
  const s = await standingFor(r);
  await s.settle([old, fresh, unseen, quiet, hidden].map((p) => p.pk));
  assert.equal(s.counts(old.pk), true);
  assert.equal(s.counts(fresh.pk), false, '59 days');
  assert.equal(s.counts(unseen.pk), false, 'nobody trusted has seen them');
  assert.equal(s.counts(quiet.pk), false, 'two posts');
  assert.equal(s.counts(hidden.pk), false, 'posts to friends are nothing the community saw');
  assert.equal(s.counts(mod.pk), true, 'a moderator always does');
  const where = s.status(fresh.pk);
  assert.equal(where.from, where.since + 60 * DAY, 'the day it is over can be told');
  // the earliest of the moderators' words counts
  r.put(seen(mod2, [fresh.pk], now() - 70 * DAY));
  await tick();
  await s.settle([fresh.pk]);
  assert.equal(s.counts(fresh.pk), true);
  s.stop();
});

test('a moderator’s device sees who posts, says so once, and an ordinary one says nothing', async () => {
  const r = relay();
  const [ann, bob] = [person(), person()];
  await posts(r, ann, 2);
  await posts(r, bob, 1);
  const labels = () => r.events.filter((e) => e.kind === KINDS.LABEL);
  const plain = await standingFor(r);
  await tick();
  assert.equal(labels().length, 0);
  assert.equal(await plain.lookAfter(), undefined);
  mem.clear();
  const m = await standingFor(r, mod);
  await tick();
  assert.equal(labels().length, 1, 'one label for both');
  assert.deepEqual(labels()[0].tags.filter((t) => t[0] === 'p').map((t) => t[1]).sort(), [ann.pk, bob.pk].sort());
  await tick();
  assert.ok(m.since(ann.pk) >= now() - 5 && plain.since(ann.pk) === m.since(ann.pk), 'and everyone knows since when');
  m.stop();
  // the next page within the hour does not look again, and one after it finds nobody new
  const again = await standingFor(r, mod);
  await tick();
  mem.clear();
  assert.equal(await again.look(), 0);
  const cyd = person();
  await posts(r, cyd, 1);
  mem.clear();
  assert.equal(await again.look(), 1);
  assert.deepEqual(labels().at(-1).tags.filter((t) => t[0] === 'p').map((t) => t[1]), [cyd.pk]);
  again.stop();
  plain.stop();
});

test('new keys cannot make their owner a seller: neither by liking the posts nor by being new themselves', async () => {
  const r = relay();
  const seller = person();
  const fakes = [person(), person(), person()];
  const honest = [person(), person(), person()];
  const { entries } = await posts(r, seller, 3);
  const like = async (who, entry) => r.put(await new FeedData(r.device(), who, { space: grow, audiences: () => audiencesOf(who) }).like(entry, true));
  for (const f of fakes) for (const e of entries) await like(f, e);
  for (const h of honest) await posts(r, h, 3);
  r.put(seen(mod, [seller.pk, ...honest.map((p) => p.pk)], now() - 90 * DAY));
  const standing = await standingFor(r);
  const sellers = await new Sellers({ market: r.device(), feed: r.device() }, person(), { space: trade, rule: sellerRule({ space: 'grow', posts: 3, likes: 3 }, byId), standing }).start();
  await sellers.check(seller.pk);
  assert.equal(sellers.status(seller.pk).ok, false, 'nine likes by three new keys');
  assert.equal(sellers.status(seller.pk).posts, 0);
  for (const h of honest) for (const e of entries) await like(h, e);
  await sellers.check(seller.pk);
  assert.equal(sellers.status(seller.pk).ok, true, 'three likes on each by people who count');
  // the same likes for someone nobody has seen for long
  const quick = person();
  const theirs = await posts(r, quick, 3);
  for (const h of honest) for (const e of theirs.entries) await like(h, e);
  await sellers.check(quick.pk);
  assert.equal(sellers.status(quick.pk).posts, 3);
  assert.equal(sellers.status(quick.pk).ok, false, 'too new an account');
  // a moderator's yes is enough, for either; a ban ends it
  r.put(sign({ kind: KINDS.LABEL, created_at: now(), tags: [...sellerTags(quick.pk, 'approved'), spaceTag(trade, null)], content: '' }, mod.sk));
  await tick();
  assert.equal(sellers.status(quick.pk).ok, true);
  const m = await standingFor(r, mod2);
  await m.ban(quick.pk);
  await tick();
  assert.deepEqual([sellers.status(quick.pk).ok, sellers.status(quick.pk).banned], [false, true]);
  for (const x of [sellers, standing, m]) x.stop();
});

test('two new keys no longer mark a post, nor three fold it; people who count still do; moderators see every report', async () => {
  const r = relay();
  const { entries } = await posts(r, person(), 1);
  const [entry] = entries;
  const report = (who, tags = []) => sign({ kind: KINDS.REPORT, created_at: now(), tags: [['p', entry.pubkey, 'other'], ['a', entry.address], ...tags], content: '' }, who.sk);
  const standing = await standingFor(r);
  const social = new Social(r.device(), person(), { space: () => grow, standing }).start();
  social.watch([entry.address]);
  await tick();
  for (let i = 0; i < 4; i++) r.put(report(person(), markTags('ad')));
  for (let i = 0; i < 4; i++) r.put(report(person()));
  await tick(120);
  assert.equal(social.marked(entry.address), null);
  assert.equal(social.collapsed(entry), null);
  assert.equal(social.pending(entry.address), 8, 'the moderators are told');
  const known = [person(), person(), person()];
  for (const k of known) await posts(r, k, 3);
  r.put(seen(mod, known.map((p) => p.pk), now() - 61 * DAY));
  for (const k of known) r.put(report(k));
  r.put(report(known[0], markTags('adult')));
  r.put(report(known[1], markTags('adult')));
  await tick(120);
  social.marked(entry.address);
  social.collapsed(entry); // whether they count is looked up when it is first asked, and a screen draws again when it is known
  await tick(200);
  assert.deepEqual(social.marked(entry.address), { mark: 'adult', by: 'reports' });
  assert.equal(social.collapsed(entry), 'reports');
  // one of them is banned: two reports are left, which do not fold
  const m = await standingFor(r, mod);
  await m.ban(known[2].pk);
  await tick(120);
  assert.equal(social.collapsed(entry), null);
  for (const x of [social, standing, m]) x.stop();
});

test('a ban counts in every space its moderator moderates, only from a moderator, the newest word wins, and moderators cannot be banned', async () => {
  const r = relay();
  const troll = person();
  const s = await standingFor(r);
  const forged = await standingFor(r, person());
  await assert.rejects(forged.ban(troll.pk), /moderator/);
  r.put(sign({ kind: KINDS.LABEL, created_at: now(), tags: [['L', 'wjs/ban'], ['l', 'banned', 'wjs/ban'], ['p', troll.pk], ['a', grow.address]], content: '' }, person().sk));
  await tick();
  assert.equal(s.banned(troll.pk, grow), false, 'anyone can write such a label; only a moderator’s counts');
  assert.ok(s.net && r.asked.filter((f) => f['#L']).every((f) => f.authors?.length), 'and nobody else’s is even asked for');
  const m = await standingFor(r, mod);
  const n = await standingFor(r, mod2);
  await m.ban(troll.pk);
  await tick();
  assert.equal(s.banned(troll.pk, grow) && s.banned(troll.pk, trade), true);
  assert.deepEqual(s.bannedFrom(grow).map((b) => [b.pk, b.by]), [[troll.pk, mod.pk]]);
  await n.ban(troll.pk, false); // the other moderator lifts it, in the same second
  await tick();
  assert.equal(s.banned(troll.pk, grow), false);
  assert.deepEqual(s.bannedFrom(grow), []);
  await m.ban(mod2.pk);
  await tick();
  assert.equal(s.banned(mod2.pk, grow), false);
  for (const x of [s, forged, m, n]) x.stop();
});

test('a relay that answers with its newest labels only: a new device hears of the oldest ban and of who was seen first all the same', async () => {
  const r = relay(60);
  const [first, member] = [person(), person()];
  const label = (value, pk, at) =>
    sign({ kind: KINDS.LABEL, created_at: at, tags: [['L', 'wjs/ban'], ['l', value, 'wjs/ban'], ['p', pk], ['a', grow.address]], content: '' }, mod.sk);
  r.put(label('banned', first.pk, now() - 200 * DAY));
  r.put(seen(mod, [member.pk], now() - 200 * DAY));
  for (let i = 0; i < 150; i++) {
    r.put(label('banned', person().pk, now() - 100 * DAY + i));
    r.put(seen(mod, [person().pk], now() - 100 * DAY + i));
  }
  await posts(r, member, 3);
  const s = await standingFor(r);
  for (let i = 0; i < 100 && !(s.banned(first.pk, grow) && s.since(member.pk)); i++) await tick(20);
  assert.equal(s.banned(first.pk, grow), true, 'the oldest ban');
  assert.equal(s.bannedFrom(grow).length, 151);
  await s.settle([member.pk]);
  assert.equal(s.counts(member.pk), true, 'seen 200 days ago, before everyone the relay named by itself');
  // the next page of this device: everything is in its store, and the relay is not asked for it all again
  await tick(50);
  r.asked.length = 0;
  const again = await new Standing(s.net, { spaces: spacesOf(), identity: person, rule: RULE }).start();
  await tick(80);
  assert.equal(again.banned(first.pk, grow), true);
  assert.equal(r.asked.filter((f) => f.limit === 500).length, 0);
  s.stop();
  again.stop();
});
