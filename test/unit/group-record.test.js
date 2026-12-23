// What a host's devices write down about a group, and what others can do to it (shared/groups.js, 0.38.2): whoever is in
// holds the address's secret, so they can have the relays delete every joining and the host's own word, and publish
// joinings of people who do not exist. Somebody is put out all the same, and nobody who is really in is left behind.
// Then the people on their way in: invited, let in again, or saying yes long after, while the group moves.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { device, forge, hexToBytes, KINDS, letIn, names, newBrowser, newRoot, now, open, reaches, relay, seal, sign, sk, texts, tick, until } from './group-net.mjs';

const { addrOf } = await import('../../shared/groups.js');
const { getPublicKey, nip59 } = await import('../../shared/nostr.mjs');
const { wrapRumor } = await import('../../shared/pq.js');
const at = (d, pub) => (d.groups.entry(pub) ? addrOf(d.groups.entry(pub)) : null);
const together = (pub, ...ds) => ds.every((d) => at(d, pub) && at(d, pub) === at(ds[0], pub));
const person = (alias, more = {}) => ({ sk: sk(), alias, ...more });
const host = (alias) => person(alias, { root: newRoot() });
const stop = (...ds) => ds.forEach((d) => d.stop());
const real = (d, pub) =>
  d.groups
    .members(pub)
    .filter((m) => !/^p\d/.test(m.name))
    .map((m) => m.name)
    .sort()
    .join(', ');
/** Whoever is in signs with the group's own key: the relay deletes what they name. */
const wipe = (r, address, kinds) => {
  for (let i = r.events.length - 1; i >= 0; i--) if (r.events[i].pubkey === address && kinds.includes(r.events[i].kind)) r.events.splice(i, 1);
};
const madeUp = async (r, g, pub, n) => {
  for (let i = 0; i < n; i++) await forge(r, { w: g.w, k: g.k, sk: sk(), kind: KINDS.GROUP_JOIN, content: JSON.stringify({ name: `p${i}` }), tags: [['h', pub], ['at', addrOf(g)]] });
};

test('thirty made-up people push nobody out of the host’s record, and every joining deleted keeps nobody in', async () => {
  const r = relay();
  const ada = host('Ada');
  const A = await device(r, ada);
  const [C, D, M] = [await device(r, person('Cy')), await device(r, person('Di')), await device(r, person('Mal'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, D, M]) await letIn(A, d, pub);
  await until(() => A.groups.entry(pub).who?.in?.length === 4, 'the entry says who is in');
  await madeUp(r, M.groups.entry(pub), pub, 34);
  await until(() => A.groups.members(pub).length === 38 && A.groups.entry(pub).who.n === 38, 'made-up people came in', 20000);
  for (const d of [A, C, D, M]) assert.ok(A.groups.entry(pub).who.in.includes(d.id.pk), `${d.id.alias} keeps their place`);
  stop(A);
  newBrowser(A.id.pk);
  wipe(r, pub, [KINDS.GROUP_JOIN]);
  const A2 = await device(r, ada);
  await A2.groups.idle();
  await A2.groups.kick(pub, M.id.pk);
  await until(() => at(A2, pub) !== pub && together(pub, A2, C, D), 'the group moves without Mal, and Cy and Di come along', 20000);
  await until(() => !M.groups.entry(pub), 'Mal is told');
  const inside = A2.groups.members(pub).map((m) => m.pk);
  for (const d of [A2, C, D]) assert.ok(inside.includes(d.id.pk), `${d.id.alias} is in`); // (what they called themselves was in the joinings)
  stop(A2, C, D, M);
});

test('a thousand joinings dated long ago push nobody out on the host’s next page', async () => {
  const r = relay();
  const ada = host('Ada');
  let A = await device(r, ada);
  const [C, M] = [await device(r, person('Cy')), await device(r, person('Mal'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, M]) await letIn(A, d, pub);
  await until(() => A.groups.entry(pub).who?.in?.length === 3, 'the entry says who is in');
  const g = M.groups.entry(pub);
  stop(C, M);
  for (let i = 0; i < 1010; i++) {
    const inner = sign({ kind: KINDS.GROUP_JOIN, content: JSON.stringify({ name: `p${i}` }), tags: [['h', pub], ['at', pub]] }, sk());
    r.publish(sign({ kind: KINDS.GROUP_JOIN, content: await seal(hexToBytes(g.k), inner), tags: [], created_at: 1000 + i }, g.w));
  }
  await until(() => A.groups.info(pub).members.size >= 1000, 'taken in', 90000);
  await until(() => A.groups.entry(pub).who.n >= 1000, 'written down', 20000);
  stop(A);
  A = await device(r, { ...ada, db: A.dbName });
  await A.groups.idle();
  await until(() => real(A, pub) === 'Ada, Cy, Mal', 'everybody real is still in', 20000);
  stop(A);
});

test('the host’s word on who is in deleted: nobody comes in by their own joining, the host is heard, and says it again', async () => {
  const r = relay();
  const ada = host('Ada');
  const cy = person('Cy');
  let A = await device(r, ada);
  let C = await device(r, cy);
  const [M, X, D] = [await device(r, person('Mal')), await device(r, person('Xan')), await device(r, person('Di'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, M, X, D]) await letIn(A, d, pub);
  await tick(1100);
  await A.groups.kick(pub, X.id.pk);
  await until(() => at(A, pub) !== pub && together(pub, A, C, M, D), 'moved');
  await until(() => !A.groups.entry(pub).was && A.groups.entry(pub).who?.in.length === 4, 'all of it said');
  const here = at(A, pub);
  wipe(r, here, [KINDS.GROUP_MOVE]);
  await A.groups.say(pub, 'from Ada');
  await D.groups.say(pub, 'from Di');
  stop(C);
  newBrowser(C.id.pk);
  C = await device(r, cy);
  await C.groups.idle();
  await until(async () => (await texts(C, pub)).includes('from Ada'), 'what the host says is never held back');
  // Mal gives Xan, whom the host has put out, the keys
  const g = M.groups.entry(pub);
  await forge(r, { w: g.w, k: g.k, sk: X.id.sk, kind: KINDS.GROUP_JOIN, content: JSON.stringify({ name: 'Xan' }), tags: [['h', pub], ['at', here]] });
  await forge(r, { w: g.w, k: g.k, sk: X.id.sk, content: 'Xan again', tags: [['h', pub]] });
  await tick(600);
  assert.equal((await texts(C, pub)).includes('Xan again'), false);
  assert.equal(C.groups.members(pub).some((m) => m.pk === X.id.pk), false);
  // the host’s next page sees that its word is on no relay any more
  stop(A);
  A = await device(r, { ...ada, db: A.dbName }, { beforeStart: (d) => (d.groups.wordAfter = 0) });
  await A.groups.idle();
  await until(() => r.events.some((e) => e.kind === KINDS.GROUP_MOVE && e.pubkey === here), 'said again', 9000);
  await until(async () => (await texts(C, pub)).includes('from Di'), 'and what was held back is shown');
  await until(() => names(C, pub) === 'Ada, Cy, Di, Mal', 'Cy’s new device knows who is in');
  assert.equal((await texts(C, pub)).includes('Xan again'), false, 'not what somebody put out wrote');
  // once, not on every look
  const said = () => r.events.filter((e) => e.kind === KINDS.GROUP_MOVE && e.pubkey === here).length;
  const before = said();
  A.groups.info(pub).wordAt = 0;
  A.groups.tendSoon(pub);
  await tick(1200);
  assert.equal(said(), before);
  stop(A, C, M, X, D);
});

test('joinings and the host’s word all deleted, after made-up people came in: somebody is put out all the same', async () => {
  const r = relay();
  const ada = host('Ada');
  const A = await device(r, ada);
  const [C, M, Y] = [await device(r, person('Cy')), await device(r, person('Mal')), await device(r, person('Yve'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, M, Y]) await letIn(A, d, pub);
  await tick(1100);
  await A.groups.kick(pub, Y.id.pk);
  await until(() => at(A, pub) !== pub && together(pub, A, C, M), 'moved');
  const here = at(A, pub);
  const g = M.groups.entry(pub);
  await madeUp(r, g, pub, 110);
  await until(() => A.groups.entry(pub).who?.n === 113, 'more than the entry has room for', 30000);
  assert.ok(A.groups.entry(pub).who.in.length < 113);
  stop(A);
  newBrowser(A.id.pk);
  wipe(r, here, [KINDS.GROUP_JOIN, KINDS.GROUP_MOVE]);
  const A2 = await device(r, ada);
  await A2.groups.idle();
  await A2.groups.kick(pub, M.id.pk);
  await until(() => at(A2, pub) !== here && together(pub, A2, C), 'the group moves, and Cy comes along', 60000);
  await C.groups.say(pub, 'is Mal gone?');
  await until(async () => (await texts(A2, pub)).includes('is Mal gone?'), 'said at the new address');
  await until(() => !M.groups.entry(pub), 'Mal is told');
  stop(A2, C, M, Y);
});

test('strangers’ invitations push out none from a friend, and never make the settings too large for a relay', async () => {
  const base = relay();
  const refused = [];
  const r = Object.create(base, {
    publish: {
      value: (ev) => {
        if (JSON.stringify(ev).length > 65536) return void refused.push(ev.kind);
        base.publish(ev);
      },
    },
  });
  const [A, F] = [await device(r, host('Ada')), await device(r, person('Fay'))];
  const vi = host('Vi');
  const V = await device(r, vi);
  V.groups.friendCheck = (pk) => pk === F.id.pk;
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  await A.groups.invite(pub, [V.id.pk]); // from somebody who is no friend, and first
  await until(() => V.groups.invites().length === 1, 'invited');
  const wide = (n) => Array.from({ length: n }, () => String.fromCharCode(0x4e00 + Math.floor(Math.random() * 20000))).join('');
  for (let i = 0; i < 50; i++) {
    const s = sk();
    const w = sk();
    const hint = (n) => `wss://a${i}.example/${Array.from({ length: n }, sk).join('')}`;
    const body = { pub: getPublicKey(hexToBytes(w)), w, k: sk(), host: getPublicKey(hexToBytes(s)), name: wide(60), invite: wide(100), n: 1, relays: i < 4 ? [hint(200), hint(201)] : [hint(1), hint(1), hint(1)] };
    r.publish(await wrapRumor(nip59.createRumor({ kind: KINDS.GROUP_KEYS, tags: [['p', V.id.pk]], content: JSON.stringify(body) }, hexToBytes(s)), s, V.id.pk, null, {}));
  }
  await until(() => V.groups.invites().length >= 10, 'some of them are shown');
  await tick(500);
  assert.equal(V.groups.invites().length, 10);
  assert.ok(V.groups.invites().every((i) => (i.relays || []).every((u) => u.length <= 200)), 'no relay’s address is longer than one is');
  const fays = await F.groups.create('Fay’s', { myName: 'Fay' });
  await F.groups.invite(fays, [V.id.pk]);
  await until(() => V.groups.invites().some((i) => i.pub === fays), 'a friend’s invitation has its place');
  assert.ok(V.groups.invites().some((i) => i.pub === pub), 'and the first one is still there');
  const mine = await V.groups.create('Mine', { myName: 'Vi' });
  await tick(300);
  assert.deepEqual(refused.filter((kind) => kind === KINDS.SETTINGS), []);
  stop(V);
  newBrowser(V.id.pk);
  const V2 = await device(r, vi);
  await V2.groups.idle();
  await until(() => V2.groups.entry(mine), 'a group made after it is on the other device');
  stop(A, F, V2);
});

test('invited again after leaving once: a move in between takes the invitation back from nobody', async () => {
  const r = relay();
  const A = await device(r, host('Ada'));
  const [C, X, V] = [await device(r, person('Cy')), await device(r, person('Xan')), await device(r, person('Vi'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X, V]) await letIn(A, d, pub);
  await tick(1100);
  await V.groups.leave(pub);
  await until(() => at(A, pub) !== pub && together(pub, A, C, X), 'moved on without Vi', 9000);
  await A.groups.invite(pub, [V.id.pk]);
  await until(() => V.groups.invites().length === 1, 'invited again');
  await tick(1100);
  const was = at(A, pub);
  await A.groups.kick(pub, X.id.pk);
  await until(() => at(A, pub) !== was && together(pub, A, C), 'moved');
  await tick(2500);
  assert.equal(A.groups.awaited(pub).length, 1, 'Vi is still waited for');
  assert.equal(V.groups.invites().length, 1);
  await V.groups.acceptInvite(V.groups.invites()[0].id);
  await until(() => together(pub, A, C, V) && names(A, pub) === 'Ada, Cy, Vi', 'and comes in', 9000);
  stop(A, C, X, V);
});

test('a yes to a member’s invitation after the group has moved twice: they come in for everybody', async () => {
  const r = relay();
  const A = await device(r, host('Ada'));
  const [C, X, Y, V] = [await device(r, person('Cy')), await device(r, person('Xan')), await device(r, person('Yve')), await device(r, person('Vi'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X, Y]) await letIn(A, d, pub);
  await C.groups.invite(pub, [V.id.pk]);
  await until(() => V.groups.invites().length === 1, 'invited');
  for (const d of [X, Y]) {
    await tick(1100);
    const was = at(A, pub);
    await A.groups.kick(pub, d.id.pk);
    await until(() => at(A, pub) !== was && together(pub, A, C), 'moved');
  }
  await V.groups.acceptInvite(V.groups.invites()[0].id);
  await until(() => A.groups.allRequests().some((x) => x.pk === V.id.pk), 'Vi at the door', 9000);
  await A.groups.admit(pub, V.id.pk);
  await until(() => together(pub, A, C, V) && [A, C, V].every((d) => names(d, pub) === 'Ada, Cy, Vi'), 'in, for all of them', 9000);
  await V.groups.say(pub, 'hi, I am Vi');
  await until(async () => (await texts(C, pub)).includes('hi, I am Vi') && (await texts(A, pub)).includes('hi, I am Vi'), 'and read');
  stop(A, C, X, Y, V);
});

test('put out by mistake and invited again while their phone was off: the invitation is there when it comes back', async () => {
  const r = relay();
  const A = await device(r, host('Ada'));
  const [C, X] = [await device(r, person('Cy')), await device(r, person('Xan'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X]) await letIn(A, d, pub);
  await tick(1100);
  const late = [];
  const put = X.db.put.bind(X.db);
  X.net.db.put = async (ev, ...a) => (late.push([ev, a]), 'ignored');
  await A.groups.kick(pub, X.id.pk);
  await until(() => at(A, pub) !== pub && together(pub, A, C), 'moved');
  await tick(1100);
  await A.groups.invite(pub, [X.id.pk]);
  await tick(1200);
  X.net.db.put = put;
  const wrap = ([ev]) => (ev.kind === KINDS.GIFT_WRAP ? 1 : 0);
  for (const [ev, a] of late.sort((p, q) => wrap(p) - wrap(q))) await put(ev, ...a); // the removal first, then the invitation
  await until(() => X.groups.invites().some((i) => i.pub === pub) || X.groups.entry(pub), 'the invitation counts', 9000);
  if (X.groups.invites().length) await X.groups.acceptInvite(X.groups.invites()[0].id);
  await until(() => together(pub, A, C, X) && names(C, pub) === 'Ada, Cy, Xan', 'Xan is in again', 9000);
  stop(A, C, X);
});

test('let in again before the removal is through: they get the keys of the address the group moves to', async () => {
  const r = relay({ limit: 60 });
  const ada = host('Ada');
  let A = await device(r, ada);
  const ds = [];
  for (const n of ['Bo', 'Cy', 'Di', 'Ed', 'Xan']) ds.push(await device(r, person(n)));
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of ds) await letIn(A, d, pub);
  const [C, X] = [ds[1], ds.at(-1)];
  for (let i = 0; i < 61; i++) await A.groups.say(pub, `m${i}`);
  await until(() => A.groups.entry(pub).who?.in.length === 6, 'written down');
  stop(A);
  newBrowser(A.id.pk);
  // a relay that does not answer about older events yet: the removal is said, and the move waits
  let silent = true;
  A = await device(r, ada, {
    beforeStart: (d) => {
      const ask = d.net.pool.fetchFrom;
      d.net.pool.fetchFrom = async (...a) => {
        if (!silent) return ask(...a);
        await tick(50);
        throw new Error('no answer');
      };
    },
  });
  await A.groups.idle();
  await A.groups.kick(pub, X.id.pk);
  await until(() => !X.groups.entry(pub), 'Xan is told');
  if (at(A, pub) === pub) {
    await tick(1100);
    await A.groups.invite(pub, [X.id.pk]);
    await tick(300);
    if (at(A, pub) === pub) assert.equal(X.groups.invites().length, 0, 'no keys of an address where the others take nothing from Xan');
  } else await A.groups.invite(pub, [X.id.pk]);
  silent = false;
  await until(() => X.groups.invites().length, 'invited, to where the group is now', 60000);
  await X.groups.acceptInvite(X.groups.invites()[0].id);
  await until(() => at(A, pub) !== pub && together(pub, A, C, X), 'all at the same address', 9000);
  await X.groups.say(pub, 'thanks');
  await until(async () => (await texts(C, pub)).includes('thanks') && (await texts(A, pub)).includes('thanks'), 'and read by the others', 9000);
  stop(A, ...ds);
});

test('a host who hands out new keys twice a second keeps nobody from their other groups', async () => {
  const r = relay({ eoseFor: (f) => (f.some((x) => x.kinds?.includes(KINDS.GROUP_MESSAGE)) ? 800 : 5) });
  const [V, M, C, X] = [await device(r, host('Vi')), await device(r, host('Mal')), await device(r, person('Cy')), await device(r, person('Xan'))];
  const mals = await M.groups.create('Mal’s', { myName: 'Mal' });
  await letIn(M, V, mals);
  const vis = await V.groups.create('Vi’s', { myName: 'Vi' });
  for (const d of [C, X]) await letIn(V, d, vis);
  await tick(1500);
  const o = M.groups.entry(mals);
  let on = true;
  let n = 1;
  const flood = (async () => {
    while (on) {
      const w = sk();
      await M.dm.sendRumor(V.id.pk, KINDS.GROUP_KEYS, { pub: mals, r: o.r, at: getPublicKey(hexToBytes(w)), w, k: sk(), host: M.id.pk, name: 'x', n: ++n, m: 1 }, { self: false });
      await tick(400);
    }
  })();
  const follows = await reaches(() => at(V, mals) !== mals && n > 5, 9000);
  await C.groups.say(vis, 'hello Vi');
  V.groups.kick(vis, X.id.pk).catch(() => {});
  const read = await reaches(async () => (await texts(V, vis)).includes('hello Vi'), 9000);
  const moved = await reaches(() => at(V, vis) !== vis && !X.groups.entry(vis), 9000);
  on = false;
  await flood;
  stop(V, M, C, X);
  assert.ok(follows, 'Vi follows Mal’s group about');
  assert.ok(read, 'Vi reads their own group meanwhile');
  assert.ok(moved, 'and puts somebody out of it');
});

test('one device lets somebody in while another moves the group: they are handed the keys of where it is now', async () => {
  const base = relay({ delay: 20 });
  const r = Object.create(base, { publish: { value: (ev) => (ev.kind === KINDS.SETTINGS ? setTimeout(() => base.publish(ev), 400) : base.publish(ev)) } });
  const ada = host('Ada');
  const [L, P] = [await device(r, ada), await device(r, ada)];
  const [C, X, Y] = [await device(r, person('Cy')), await device(r, person('Xan')), await device(r, person('Yve'))];
  const pub = await L.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X]) await letIn(L, d, pub);
  await until(() => P.groups.members(pub).length === 3, 'the phone knows them');
  await tick(1100);
  await Y.groups.knock({ pub, host: L.id.pk, invite: L.groups.entry(pub).invite, name: 'g', myName: 'Yve' });
  await until(() => P.groups.allRequests().length === 1, 'at the door');
  await Promise.all([L.groups.kick(pub, X.id.pk), P.groups.admit(pub, Y.id.pk)]);
  await until(() => at(L, pub) !== pub && together(pub, L, P, C, Y) && [L, P, C].every((d) => names(d, pub) === 'Ada, Cy, Yve'), 'Yve is in where the group is now', 20000);
  await until(() => !L.groups.allRequests().length && !P.groups.allRequests().length, 'and at nobody’s door');
  await until(() => !X.groups.entry(pub), 'Xan is told');
  stop(L, P, C, X, Y);
});
