// What a host's devices write down about a group, and what others can do to it (shared/groups.js, 0.38.2): whoever is in
// holds the address's secret, so they can have the relays delete every joining and the host's own word, and publish
// joinings of people who do not exist. Somebody is put out all the same, and nobody who is really in is left behind.
// Then the people on their way in: invited, let in again, or saying yes long after, while the group moves.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { device, forge, hexToBytes, keyId, KINDS, letIn, mem, names, newBrowser, newRoot, now, open, reaches, relay, seal, sign, sk, texts, tick, until } from './group-net.mjs';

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
/** What the host's words at an address say, and who said what there: for whoever holds the read key. */
const inside = (ev, k) => open(hexToBytes(k), ev.content).catch(() => null);
const words = async (r, address, k) => {
  const out = [];
  for (const ev of r.events.filter((e) => e.pubkey === address && e.kind === KINDS.GROUP_MOVE)) {
    const inner = await inside(ev, k);
    if (inner) out.push({ id: ev.id, body: JSON.parse(inner.content) });
  }
  return out;
};
const drop = (r, ids) => {
  for (let i = r.events.length - 1; i >= 0; i--) if (ids.includes(r.events[i].id)) r.events.splice(i, 1);
};
/** A device of the host's looks after its word at once, and again as often as asked. */
const watchful = { beforeStart: (d) => (d.groups.wordAfter = 0) };
const lookAgain = async (d, pub, times = 3) => {
  for (let i = 0; i < times; i++) {
    Object.assign(d.groups.info(pub), { wordAt: 0, findAt: 0 });
    d.groups.tendSoon(pub);
    await tick(1200);
  }
};
/** Ada's group with some people in it, after Xan was put out: it has moved once, and the host's word says who is in. */
async function movedOnce(r, A, people) {
  const X = await device(r, person('Xan'));
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [...people, X]) await letIn(A, d, pub);
  await tick(1200);
  await A.groups.kick(pub, X.id.pk);
  await until(() => at(A, pub) !== pub && together(pub, A, ...people), 'the group moves', 20000);
  await until(() => !A.groups.entry(pub).was && A.groups.entry(pub).who?.in.length === people.length + 1 && !X.groups.entry(pub), 'all of it said', 20000);
  return { pub, X, here: at(A, pub), g: people[0].groups.entry(pub) };
}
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

test('somebody whose clock is ahead leaves and is invited again at once, from the host’s next page: the invitation is there', async () => {
  const r = relay();
  const ada = host('Ada');
  let A = await device(r, ada);
  const [C, V] = [await device(r, person('Cy')), await device(r, person('Vi'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, V]) await letIn(A, d, pub);
  await tick(1100);
  const { w, k } = V.groups.entry(pub);
  const when = now() + 60;
  await forge(r, { w, k, sk: V.id.sk, kind: KINDS.GROUP_LEAVE, content: '{}', created_at: when, tags: [['h', pub], ['at', pub]] });
  await V.groups.gone(pub, 'left', when);
  await until(() => at(A, pub) !== pub && together(pub, A, C) && !A.groups.entry(pub).was, 'moved on without Vi', 9000);
  A.stop();
  A = await device(r, { ...ada, db: A.dbName });
  await A.groups.idle();
  await tick(1000);
  await A.groups.invite(pub, [V.id.pk]);
  await until(() => V.groups.invites().length === 1, 'invited again');
  await V.groups.acceptInvite(V.groups.invites()[0].id);
  await until(() => together(pub, A, C, V) && names(A, pub) === 'Ada, Cy, Vi', 'and in', 9000);
  stop(A, C, V);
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
  await until(() => X.groups.invites().some((i) => i.pub === pub) || at(X, pub) === at(A, pub), 'the invitation counts', 9000);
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

test('the part of the host’s word that names who is out is deleted: they do not come in by the other part', async () => {
  const r = relay();
  const cy = person('Cy');
  const A = await device(r, host('Ada'));
  let C = await device(r, cy);
  const M = await device(r, person('Mal'));
  const X = await device(r, person('Xan'));
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, M, X]) await letIn(A, d, pub);
  for (let i = 0; i < 420; i++) await A.groups.say(pub, `m${i}`); // more than fits one part
  await tick(1200);
  await A.groups.kick(pub, X.id.pk);
  await until(() => at(A, pub) !== pub && together(pub, A, C, M) && !A.groups.entry(pub).was, 'moved', 20000);
  const here = at(A, pub);
  const g = M.groups.entry(pub);
  const parts = await words(r, here, g.k);
  assert.ok(parts.length > 1 && parts.find((p) => p.body.i === 0).body.barred.length === 1, 'it takes more than one, and the first says who is out');
  C.stop();
  newBrowser(C.id.pk);
  drop(r, [parts.find((p) => p.body.i === 0).id]);
  await forge(r, { w: g.w, k: g.k, sk: X.id.sk, kind: KINDS.GROUP_JOIN, content: JSON.stringify({ name: 'Xan' }), tags: [['h', pub], ['at', here]] });
  await forge(r, { w: g.w, k: g.k, sk: X.id.sk, content: 'Xan again', tags: [['h', pub]] });
  C = await device(r, cy);
  await C.groups.idle();
  await tick(1500);
  assert.ok(!C.groups.members(pub).some((m) => m.pk === X.id.pk), 'Xan is not in');
  assert.ok(!(await texts(C, pub)).includes('Xan again'));
  await lookAgain(Object.assign(A, { groups: Object.assign(A.groups, { wordAfter: 0 }) }), pub);
  await until(() => names(C, pub) === 'Ada, Cy, Mal', 'the host says it again, and the new device knows who is in', 9000);
  stop(A, C, M, X);
});

test('something else in the place of the host’s word: the host says it again', async () => {
  const r = relay();
  const ada = host('Ada');
  const cy = person('Cy');
  let A = await device(r, ada);
  let C = await device(r, cy);
  const D = await device(r, person('Di'));
  const { pub, X, here, g } = await movedOnce(r, A, [C, D]);
  await D.groups.say(pub, 'from Di');
  stop(A, C);
  newBrowser(A.id.pk);
  newBrowser(C.id.pk);
  drop(r, (await words(r, here, g.k)).filter((w) => w.body.members).map((w) => w.id));
  r.publish(sign({ kind: KINDS.GROUP_MOVE, content: 'x', tags: [] }, g.w));
  A = await device(r, ada, watchful);
  await A.groups.idle();
  await lookAgain(A, pub);
  assert.ok((await words(r, here, g.k)).some((w) => w.body.members), 'said again');
  C = await device(r, cy);
  await C.groups.idle();
  await until(async () => (await texts(C, pub)).includes('from Di'), 'and a member’s new device reads the others');
  stop(A, C, D, X);
});

test('let in again, and the word that says so is deleted: a member’s new device reads them all the same', async () => {
  const r = relay();
  const cy = person('Cy');
  const A = await device(r, host('Ada'), watchful);
  let C = await device(r, cy);
  const { pub, X, here, g } = await movedOnce(r, A, [C]);
  await tick(1100);
  await A.groups.invite(pub, [X.id.pk]);
  await until(() => X.groups.invites().length, 'invited again');
  await X.groups.acceptInvite(X.groups.invites()[0].id);
  await until(() => names(A, pub) === 'Ada, Cy, Xan' && names(C, pub) === 'Ada, Cy, Xan', 'in again');
  await X.groups.say(pub, 'good to be back');
  C.stop();
  newBrowser(C.id.pk);
  const back = (await words(r, here, g.k)).filter((w) => w.body.back).map((w) => w.id);
  assert.ok(back.length);
  drop(r, back);
  await lookAgain(A, pub);
  C = await device(r, cy);
  await C.groups.idle();
  await until(async () => names(C, pub) === 'Ada, Cy, Xan' && (await texts(C, pub)).includes('good to be back'), 'Xan is in for the new device');
  stop(A, C, X);
});

test('the word with the list of what counts is deleted, and another device says it without: the one that has the list says it too, and old messages go along', async () => {
  const r = relay();
  const ada = host('Ada');
  const cy = person('Cy');
  let L = await device(r, ada);
  let C = await device(r, cy);
  const pub = await L.groups.create('Crew', { myName: 'Ada' });
  const X = await device(r, person('Xan'));
  for (const d of [C, X]) await letIn(L, d, pub);
  await C.groups.say(pub, 'an old message');
  await tick(1200);
  await L.groups.kick(pub, X.id.pk);
  await until(() => at(L, pub) !== pub && together(pub, L, C) && !L.groups.entry(pub).was && L.groups.entry(pub).who?.in.length === 2, 'moved', 20000);
  const here = at(L, pub);
  const g = C.groups.entry(pub);
  stop(C, L);
  const mine = [...mem.entries()].filter(([k]) => k.includes(L.id.pk.slice(0, 16)));
  newBrowser(C.id.pk);
  newBrowser(L.id.pk);
  drop(r, (await words(r, here, g.k)).map((w) => w.id));
  const P = await device(r, ada, watchful); // the phone, new
  await P.groups.idle();
  await lookAgain(P, pub);
  assert.deepEqual((await words(r, here, g.k)).filter((w) => w.body.members).map((w) => Boolean(w.body.from)), [false], 'said without the list');
  P.stop();
  newBrowser(L.id.pk);
  for (const [k, v] of mine) if (!k.includes('mend')) mem.set(k, v); // (when it last looked for old messages: long ago)
  await tick(1100);
  wipe(r, pub, [KINDS.GROUP_MESSAGE]); // the messages of the old address deleted too
  L = await device(r, { ...ada, db: L.dbName }, watchful);
  await L.groups.idle();
  await lookAgain(L, pub);
  assert.ok((await words(r, here, g.k)).some((w) => w.body.members && w.body.from), 'and with it');
  await until(() => r.events.some((e) => e.kind === KINDS.GROUP_PAST), 'said again', 15000);
  C = await device(r, cy);
  await C.groups.idle();
  await until(async () => (await texts(C, pub)).includes('an old message'), 'a member’s new device has it');
  stop(L, C, X);
});

test('somebody’s joining is deleted, and the host signs in on a new device: their word says that they are in', async () => {
  const r = relay();
  const ada = host('Ada');
  const cy = person('Cy');
  let A = await device(r, ada);
  let C = await device(r, cy);
  const { pub, X, here, g } = await movedOnce(r, A, [C]);
  const D = await device(r, person('Di'));
  await letIn(A, D, pub);
  await until(() => A.groups.entry(pub).who?.in.includes(D.id.pk) && names(C, pub) === 'Ada, Cy, Di', 'Di is in, for everybody');
  await D.groups.say(pub, 'from Di');
  await tick(1200);
  stop(A, C);
  newBrowser(A.id.pk);
  newBrowser(C.id.pk);
  const theirs = [];
  for (const ev of r.events.filter((e) => e.pubkey === here && e.kind === KINDS.GROUP_JOIN)) if ((await inside(ev, g.k))?.pubkey === D.id.pk) theirs.push(ev.id);
  assert.ok(theirs.length);
  drop(r, theirs);
  A = await device(r, ada, watchful);
  await A.groups.idle();
  await lookAgain(A, pub);
  C = await device(r, cy);
  await C.groups.idle();
  await until(async () => C.groups.members(pub).some((m) => m.pk === D.id.pk) && (await texts(C, pub)).includes('from Di'), 'Di is in for a member’s new device');
  stop(A, C, D, X);
});

test('the host’s word is gone and the entry has not room for everybody: the host sees who is in, and the group moves when somebody leaves', async () => {
  const r = relay();
  const ada = host('Ada');
  const cy = person('Cy');
  let A = await device(r, ada);
  const C = await device(r, cy);
  const D = await device(r, person('Di'));
  const { pub, X, here, g } = await movedOnce(r, A, [C, D]);
  await madeUp(r, g, pub, 105);
  await until(() => A.groups.entry(pub).who?.n === 108 && A.groups.entry(pub).who.in.length < 108, 'made-up people came in', 30000);
  A.stop();
  newBrowser(A.id.pk);
  wipe(r, here, [KINDS.GROUP_JOIN, KINDS.GROUP_MOVE]);
  await D.groups.say(pub, 'from Di');
  // a relay that does not answer may still have the word: nothing is taken for known
  let silent = true;
  A = await device(r, ada, {
    beforeStart: (d) => {
      d.groups.wordAfter = 0;
      const real = d.net.pool.fetchFrom;
      d.net.pool.fetchFrom = async (...a) => {
        if (silent) throw new Error('no answer');
        return real(...a);
      };
    },
  });
  await A.groups.idle();
  await lookAgain(A, pub, 2);
  assert.ok(!A.groups.info(pub).rostered, 'the relay has not answered');
  silent = false;
  await lookAgain(A, pub, 4);
  await until(async () => (await texts(A, pub)).includes('from Di'), 'the host reads Di');
  await until(async () => (await words(r, here, g.k)).some((w) => w.body.members), 'who is in is said again');
  await D.groups.leave(pub);
  await until(() => at(A, pub) !== here && together(pub, A, C), 'the group moves without Di', 25000);
  assert.notEqual(A.groups.entry(pub).k, g.k);
  stop(A, C, D, X);
});

test('the page is left the moment the host says yes: the next page hands them the keys', async () => {
  const r = relay();
  const ada = host('Ada');
  let A = await device(r, ada);
  const Y = await device(r, person('Yve'));
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  await tick(1200);
  await Y.groups.knock({ pub, host: A.id.pk, invite: A.groups.entry(pub).invite, name: 'Crew', myName: 'Yve' });
  await until(() => A.groups.allRequests().length === 1, 'at the door');
  A.dm.sendRumor = () => new Promise(() => {}); // still looking for Yve’s key
  A.groups.admit(pub, Y.id.pk).catch(() => {});
  await tick(400);
  A.stop();
  A = await device(r, { ...ada, db: A.dbName });
  await A.groups.idle();
  await until(() => Y.groups.entry(pub) && !Y.groups.knocks().length, 'Yve is in', 9000);
  await until(() => names(A, pub) === 'Ada, Yve' && !(A.groups.entry(pub).due || []).length, 'and the host knows');
  stop(A, Y);
});

test('let in on the phone while the laptop is saying that the group moves: they get the keys of where it is now', async () => {
  const r = relay();
  const ada = host('Ada');
  const [L, P] = [await device(r, ada), await device(r, ada)];
  const [C, X, Y] = [await device(r, person('Cy')), await device(r, person('Xan')), await device(r, person('Yve'))];
  const pub = await L.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X]) await letIn(L, d, pub);
  await until(() => P.groups.members(pub).length === 3 && !(P.groups.entry(pub).let || []).length, 'the phone knows them');
  await tick(1200);
  const sayWho = L.groups.sayWho.bind(L.groups);
  let begun;
  const middle = new Promise((res) => (begun = res));
  L.groups.sayWho = async (...a) => {
    begun();
    await tick(1500);
    return sayWho(...a);
  };
  P.groups.tend = async () => {};
  const kicked = L.groups.kick(pub, X.id.pk);
  await middle;
  Y.groups.friendCheck = () => true;
  await P.groups.invite(pub, [Y.id.pk]);
  await until(() => (L.groups.entry(pub).let || []).includes(Y.id.pk), 'the laptop has heard of it');
  P.stop();
  await kicked;
  await until(() => L.groups.awaited(pub).length === 1 && !(L.groups.entry(pub).due || []).length, 'waited for, and handed the keys');
  await Y.groups.acceptInvite(Y.groups.invites()[0].id);
  await until(() => together(pub, L, C, Y) && names(L, pub) === 'Ada, Cy, Yve', 'in, at the present address');
  stop(L, C, X, Y);
});

test('with the door open a crowd of made-up people pushes nobody out whom a member brought in', async () => {
  const r = relay();
  const A = await device(r, host('Ada'));
  const [C, Z] = [await device(r, person('Cy')), await device(r, person('Zoe'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  await letIn(A, C, pub);
  await C.groups.invite(pub, [Z.id.pk]);
  await until(() => Z.groups.invites().length === 1, 'invited');
  await Z.groups.acceptInvite(Z.groups.invites()[0].id);
  await until(() => A.groups.entry(pub).who?.in.includes(Z.id.pk), 'Zoe has a place in the entry');
  await A.groups.setOpen(pub, true);
  await until(() => A.groups.info(pub).open, 'open');
  const g = C.groups.entry(pub);
  const { invite } = A.groups.entry(pub);
  for (let i = 0; i < 105; i++) {
    const s = sk();
    const knock = await A.groups.handleRumor({ kind: KINDS.GROUP_KNOCK, pubkey: getPublicKey(hexToBytes(s)), created_at: now(), tags: [], content: JSON.stringify({ pub, invite, name: `p${i}` }) }, 'hub');
    await knock.later;
    await forge(r, { w: g.w, k: g.k, sk: s, kind: KINDS.GROUP_JOIN, content: JSON.stringify({ name: `p${i}` }), tags: [['h', pub], ['at', pub]] });
  }
  await until(() => A.groups.entry(pub).who.n === 108, 'all of them in', 60000);
  await tick(3000);
  for (const d of [A, C, Z]) assert.ok(A.groups.entry(pub).who.in.includes(d.id.pk), `${d.id.alias} keeps their place`);
  stop(A, C, Z);
});

test('a stranger’s invitation to a group that is not theirs gives way to the host’s', async () => {
  const r = relay();
  const [A, C, V] = [await device(r, host('Ada')), await device(r, person('Cy')), await device(r, person('Vi'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  await letIn(A, C, pub);
  const s = sk();
  const w = sk();
  const send = async (from, body) => r.publish(await wrapRumor(nip59.createRumor({ kind: KINDS.GROUP_KEYS, tags: [['p', V.id.pk]], content: JSON.stringify(body) }, hexToBytes(from)), from, V.id.pk, null, {}));
  const theirs = { pub, at: getPublicKey(hexToBytes(w)), w, k: sk(), host: getPublicKey(hexToBytes(s)), name: 'Crew', invite: 'x', n: 999998 };
  await send(s, theirs);
  await until(() => V.groups.invites().length === 1, 'the stranger’s');
  await tick(1100);
  await A.groups.invite(pub, [V.id.pk]);
  await until(() => V.groups.invites()[0].host === A.id.pk && V.groups.invites()[0].r, 'the host’s, with the proof');
  assert.equal(V.groups.invites().length, 1);
  assert.equal(V.groups.invites()[0].from, A.id.pk, 'and it says who invites');
  await tick(1100);
  await send(s, { ...theirs, n: 999999 });
  await tick(500);
  assert.equal(V.groups.invites()[0].host, A.id.pk, 'not the other way round');
  await V.groups.acceptInvite(V.groups.invites()[0].id);
  await until(() => together(pub, A, C, V) && !A.groups.awaited(pub).length, 'with the others');
  stop(A, C, V);
});

test('letters that take three bytes count as three: strangers never fill the settings, and a busy host is still knocked at', async () => {
  const A = await device(relay(), host('Ada'));
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  const wide = (n) => '字'.repeat(n);
  const bytes = () => new TextEncoder().encode(JSON.stringify([A.groups.invites(), A.groups.waiting(), A.groups.answered()])).length;
  A.groups.friendCheck = () => false;
  await A.groups.settings.set({ requests: Array.from({ length: 199 }, () => ({ pub: sk(), pk: sk(), name: wide(60), at: now() })) });
  assert.equal(A.groups.room(44_000), null, 'nearly fifty thousand bytes, and half as many letters');
  await A.groups.settings.set({ requests: [] });
  // three hundred knocks answered long ago make room for one that is waiting
  await A.groups.settings.set({ answered: Array.from({ length: 300 }, () => `${sk()}:${sk()}:${now()}`), left: Object.fromEntries(Array.from({ length: 550 }, () => [sk(), now()])) });
  const before = bytes();
  const knock = { kind: KINDS.GROUP_KNOCK, pubkey: getPublicKey(hexToBytes(sk())), created_at: now(), tags: [], content: JSON.stringify({ pub, invite: A.groups.entry(pub).invite, name: 'Bea' }) };
  await A.groups.rumor(knock, 'hub');
  await until(() => A.groups.allRequests().length === 1, 'Bea is at the door');
  assert.ok(bytes() < before && A.groups.answered().length === 50, 'the oldest answers are forgotten');
  A.stop();
});

test('a question asked before somebody was put out is no question to come back', async () => {
  const r = relay();
  const A = await device(r, host('Ada'));
  const [C, X] = [await device(r, person('Cy')), await device(r, person('Xan'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X]) await letIn(A, d, pub);
  await A.groups.settings.set({ requests: [{ pub, pk: X.id.pk, name: 'Xan', at: now(), old: 1 }] });
  assert.equal(A.groups.allRequests().length, 0, 'a member');
  await tick(1100);
  await A.groups.kick(pub, X.id.pk);
  await until(() => at(A, pub) !== pub && together(pub, A, C) && !X.groups.entry(pub), 'put out');
  assert.equal(A.groups.allRequests().length, 0, 'nobody is at the door');
  await tick(1100);
  await A.groups.settings.set({ requests: [{ pub, pk: X.id.pk, name: 'Xan', at: now(), old: 1 }] });
  assert.equal(A.groups.allRequests().length, 1, 'asked again since');
  stop(A, C, X);
});

test('put out, and in again later: whoever asks for the keys since then gets none of the time they were out', async () => {
  const r = relay();
  const A = await device(r, host('Ada'));
  const [C, X, Y] = [await device(r, person('Cy')), await device(r, person('Xan')), await device(r, person('Yve'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X, Y]) await letIn(A, d, pub);
  await tick(1200);
  const old = X.groups.entry(pub).k;
  for (const d of [X, Y]) {
    const was = at(A, pub);
    await A.groups.kick(pub, d.id.pk);
    await until(() => at(A, pub) !== was && together(pub, A, C) && !A.groups.entry(pub).was, 'moved', 15000);
    if (d === X) await C.groups.say(pub, 'glad Xan is gone');
    await tick(1100);
  }
  await A.groups.invite(pub, [X.id.pk]);
  await until(() => X.groups.invites().length, 'invited again');
  await X.groups.acceptInvite(X.groups.invites()[0].id);
  await until(() => names(A, pub) === 'Ada, Cy, Xan', 'in again', 9000);
  await C.groups.say(pub, 'welcome back');
  await until(async () => (await texts(X, pub)).includes('welcome back'), 'Xan reads the others');
  await X.dm.sendRumor(A.id.pk, KINDS.GROUP_KNOCK, { pub, ask: 1, kid: keyId(hexToBytes(old)), name: 'Xan' });
  await tick(2500);
  assert.deepEqual(X.groups.entry(pub).keys, [], 'no older keys');
  assert.ok(!(await texts(X, pub)).includes('glad Xan is gone'));
  stop(A, C, X, Y);
});

test('a member who missed two moves asks, and gets the keys of both, also from a device of the host’s that has just signed in', async () => {
  for (const fresh of [false, true]) {
    const r = relay();
    const ada = host('Ada');
    const cy = person('Cy');
    let A = await device(r, ada);
    let C = await device(r, cy);
    const [X, Y] = [await device(r, person('Xan')), await device(r, person('Yve'))];
    const pub = await A.groups.create('Crew', { myName: 'Ada' });
    for (const d of [C, X, Y]) await letIn(A, d, pub);
    await tick(1200);
    C.stop();
    const send = A.dm.sendRumor.bind(A.dm);
    A.dm.sendRumor = async (to, ...rest) => (to === C.id.pk ? { pq: true } : send(to, ...rest)); // what is sent to Cy gets lost
    for (const d of [X, Y]) {
      const was = at(A, pub);
      await A.groups.kick(pub, d.id.pk);
      await until(() => at(A, pub) !== was && !A.groups.entry(pub).was && !(A.groups.entry(pub).due || []).length, 'moved', 15000);
      await A.groups.say(pub, `after ${d.id.alias}`);
      await tick(1100);
    }
    delete A.dm.sendRumor;
    if (fresh) {
      A.stop();
      newBrowser(A.id.pk);
      A = await device(r, ada);
      await A.groups.idle();
    }
    C = await device(r, { ...cy, db: C.dbName });
    await until(() => together(pub, A, C), 'Cy is where the others are', 15000);
    await until(async () => (await texts(C, pub)).filter((x) => x.startsWith('after')).length === 2, `and has what was said in between (${fresh ? 'a new device' : 'the same'})`, 15000);
    stop(A, C, X, Y);
  }
});

test('the phone goes away right after a yes: the laptop, open all the while, hands them the keys', async () => {
  const r = relay();
  const ada = host('Ada');
  const [L, P] = [await device(r, ada), await device(r, ada)];
  const Y = await device(r, person('Yve'));
  const pub = await L.groups.create('Crew', { myName: 'Ada' });
  await until(() => P.groups.entry(pub), 'the phone has it');
  await tick(1500);
  await Y.groups.knock({ pub, host: L.id.pk, invite: L.groups.entry(pub).invite, name: 'Crew', myName: 'Yve' });
  await until(() => P.groups.allRequests().length === 1, 'at the door');
  P.dm.sendRumor = () => new Promise(() => {}); // still looking for Yve’s key
  P.groups.admit(pub, Y.id.pk).catch(() => {});
  await until(() => (L.groups.entry(pub).due || []).length === 1, 'the laptop hears of it');
  P.stop();
  await until(() => Y.groups.entry(pub), 'Yve is in', 15000);
  await until(() => names(L, pub) === 'Ada, Yve' && !(L.groups.entry(pub).due || []).length, 'and the laptop knows');
  stop(L, Y);
});

test('several friends invited at once: a page that goes away leaves none out, and one who cannot be reached keeps no other from it', async () => {
  const r = relay();
  const ada = host('Ada');
  let A = await device(r, ada);
  const all = [await device(r, person('Bea')), await device(r, person('Cy')), await device(r, person('Di'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  await tick(1200);
  const send = A.dm.sendRumor.bind(A.dm);
  A.dm.sendRumor = async (to, ...rest) => {
    if (to === all[0].id.pk) throw new Error('another key');
    return send(to, ...rest);
  };
  await assert.rejects(A.groups.invite(pub, [all[0].id.pk, all[1].id.pk]), (err) => err.message === 'another key' && err.sent.join() === all[1].id.pk);
  await until(() => all[1].groups.invites().length === 1, 'Cy is invited');
  assert.deepEqual(A.groups.awaited(pub).map((x) => x.pk), [all[1].id.pk], 'and Bea is not waited for');
  A.dm.sendRumor = () => new Promise(() => {}); // a look for each one’s key, and the page is left
  A.groups.invite(pub, [all[0].id.pk, all[2].id.pk]).catch(() => {});
  await tick(500);
  A.stop();
  A = await device(r, { ...ada, db: A.dbName });
  await until(() => all.every((d) => d.groups.invites().length === 1), 'all of them are invited', 9000);
  stop(A, ...all);
});

test('answers to knocks that are forgotten for want of room: no knock from before comes back, and none dated ahead shuts the door', async () => {
  const A = await device(relay(), host('Ada'));
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  const knock = (pk, when) => A.groups.rumor({ kind: KINDS.GROUP_KNOCK, pubkey: pk, created_at: when, tags: [], content: JSON.stringify({ pub, invite: A.groups.entry(pub).invite, name: 'Bea' }) }, 'hub');
  const [first, ahead_, late] = [sk(), sk(), sk()].map((x) => getPublicKey(hexToBytes(x)));
  const day = now() - 86_400;
  const answered = [`${pub}:${first}:${day}`, `${pub}:${ahead_}:${now() + 900_000}`, ...Array.from({ length: 298 }, (_, i) => `${sk()}:${sk()}:${day + i}`)];
  await A.groups.settings.set({ answered, left: Object.fromEntries(Array.from({ length: 550 }, () => [sk(), now()])) });
  await knock(late, now() - 5);
  await until(() => A.groups.allRequests().length === 1, 'somebody new is at the door');
  assert.ok(A.groups.answered().length === 50 && !A.groups.answered().includes(answered[0]), 'the first answer is forgotten');
  await knock(first, day);
  await tick(200);
  assert.deepEqual(A.groups.allRequests().map((x) => x.pk), [late], 'who was told no a day ago is not at the door again');
  await tick(1100);
  await knock(first, now());
  await until(() => A.groups.allRequests().length === 2, 'unless they knock anew');
  A.stop();
});

test('an open door and a crowd: the keys are owed to no more people than are waited for', async () => {
  const A = await device(relay(), host('Ada'));
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  A.dm.sendRumor = () => new Promise(() => {}); // a relay that takes its time
  for (let i = 0; i < 70; i++) A.groups.letIn(pub, sk()).catch(() => {});
  await until(() => A.groups.entry(pub).let?.length === 50, 'fifty are waited for');
  await tick(500);
  assert.equal(A.groups.entry(pub).due.length, 50);
  A.stop();
});

test('invited, and the group moves twice before they say yes: they are in with that yes', async () => {
  const r = relay();
  const A = await device(r, host('Ada'));
  const [C, X, Y, V] = [await device(r, person('Cy')), await device(r, person('Xan')), await device(r, person('Yve')), await device(r, person('Vi'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X, Y]) await letIn(A, d, pub);
  await A.groups.invite(pub, [V.id.pk]);
  await until(() => V.groups.invites().length === 1, 'invited');
  for (const d of [X, Y]) {
    const was = at(A, pub);
    await A.groups.kick(pub, d.id.pk);
    await until(() => at(A, pub) !== was && together(pub, A, C) && !A.groups.entry(pub).was, 'moved', 15000);
  }
  await V.groups.acceptInvite(V.groups.invites()[0].id);
  await until(() => names(A, pub) === 'Ada, Cy, Vi' && together(pub, A, C, V), 'Vi is in, where the others are', 9000);
  assert.deepEqual(A.groups.allRequests(), [], 'and not at the door');
  stop(A, C, X, Y, V);
});

test('somebody asks for the keys and leaves in the same moment: the answer is no invitation to the group they left', async () => {
  const r = relay();
  const A = await device(r, host('Ada'));
  const [C, V] = [await device(r, person('Cy')), await device(r, person('Vi'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, V]) await letIn(A, d, pub);
  const send = A.dm.sendRumor.bind(A.dm);
  A.dm.sendRumor = async (...a) => (await tick(600), send(...a)); // the look for Vi’s key takes a moment
  await V.dm.sendRumor(A.id.pk, KINDS.GROUP_KNOCK, { pub, ask: 1, kid: keyId(hexToBytes(V.groups.entry(pub).k)), name: 'Vi' });
  await tick(300);
  await V.groups.leave(pub);
  await tick(2500);
  assert.deepEqual(V.groups.invites(), []);
  await until(() => names(A, pub) === 'Ada, Cy' && names(C, pub) === 'Ada, Cy', 'and the group goes on without them', 9000);
  stop(A, C, V);
});
