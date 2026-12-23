// More of a group under strain (shared/groups.js, 0.38.2): two devices of one person with different lists of groups,
// a relay that says nothing or has been filled, people who leave in the middle of a move, and notes that take the
// host's page a long time. Each went wrong before: somebody put out was let in again by an older list, somebody could
// not be put out at all, or a removal stood behind something slow.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { device, forge, hexToBytes, KINDS, letIn, mem, names, newBrowser, newRoot, now, reaches, relay, seal, sign, sk, texts, tick, until } from './group-net.mjs';

const { addrOf } = await import('../../shared/groups.js');
const { nip59 } = await import('../../shared/nostr.mjs');
const { wrapRumor } = await import('../../shared/pq.js');
const at = (d, pub) => (d.groups.entry(pub) ? addrOf(d.groups.entry(pub)) : null);
const together = (pub, ...ds) => ds.every((d) => at(d, pub) && at(d, pub) === at(ds[0], pub));
const person = (alias, more = {}) => ({ sk: sk(), alias, ...more });
const stop = (...ds) => ds.forEach((d) => d.stop());
/** What a person's devices keep in localStorage, taken out, and put back when that device is opened again. */
function shelve(d) {
  const kept = [...mem.entries()].filter(([k]) => k.includes(d.id.pk.slice(0, 16)));
  newBrowser(d.id.pk);
  return () => {
    newBrowser(d.id.pk);
    for (const [k, v] of kept) mem.set(k, v);
  };
}
/** A relay whose answer about somebody's settings takes `slow.ms`. */
function lateSettings(options) {
  const base = relay(options);
  const slow = { ms: 0 };
  const r = Object.create(base, {
    subscribe: {
      value(filters, h) {
        let sub;
        let off = false;
        const go = () => {
          if (!off) sub = base.subscribe(filters, h);
        };
        if (slow.ms && filters[0].kinds?.includes(KINDS.SETTINGS)) setTimeout(go, slow.ms);
        else go();
        return { close: () => ((off = true), sub?.close()) };
      },
    },
  });
  return { r, slow };
}
/** Notes to somebody, wrapped by whoever holds `from`. */
const note = async (r, to, from, kind, body, created_at = now()) => r.publish(await wrapRumor(nip59.createRumor({ kind, created_at, tags: [['p', to]], content: JSON.stringify(body) }, hexToBytes(from)), from, to, null, {}));

test('two people put out at the same moment on two devices, the group’s relay slower than the account’s: both are out, and both are told', async () => {
  const base = relay({ delay: 20 });
  let slow = 0;
  const r = Object.create(base, { publish: { value: (ev) => (slow && ((ev.kind >= 7820 && ev.kind <= 7828) || ev.kind === 30720) ? setTimeout(() => base.publish(ev), slow) : base.publish(ev)) } });
  const ada = person('Ada', { root: newRoot() });
  const [A, P] = [await device(r, ada), await device(r, ada)];
  const [C, X, Y] = [await device(r, person('Cy')), await device(r, person('Xan')), await device(r, person('Yve'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X, Y]) await letIn(A, d, pub);
  await until(() => P.groups.members(pub).length === 4, 'the phone knows them');
  await tick(1200);
  slow = 400;
  await Promise.all([A.groups.kick(pub, X.id.pk), P.groups.kick(pub, Y.id.pk)]);
  await until(() => !X.groups.entry(pub) && !Y.groups.entry(pub), 'both are told', 20000);
  await until(() => together(pub, A, P, C) && names(A, pub) === 'Ada, Cy' && names(P, pub) === 'Ada, Cy', 'the others are together', 20000);
  for (const d of [A, P]) {
    assert.equal(Object.keys(d.groups.entry(pub).barred).length, 2);
    assert.deepEqual(d.groups.entry(pub).putOut, []);
  }
  stop(A, P, C, X, Y);
});

test('a laptop opened after weeks, with its old list of groups: nobody put out comes back, and the old link stays shut', async () => {
  const { r, slow } = lateSettings();
  const ada = person('Ada', { root: newRoot() });
  const L = await device(r, ada);
  const [C, Y] = [await device(r, person('Cy')), await device(r, person('Yve'))];
  const pub = await L.groups.create('Crew', { myName: 'Ada', open: true });
  const old = L.groups.entry(pub).invite;
  const enter = (host, d) => d.groups.knock({ pub, host: host.id.pk, invite: old, name: 'Crew', myName: d.id.alias });
  for (const d of [C, Y]) {
    await enter(L, d);
    await until(() => L.groups.members(pub).some((m) => m.pk === d.id.pk) && d.groups.entry(pub), d.id.alias);
  }
  // Vi is let in on the laptop and has not come yet: the laptop will see them there and write its entry
  const vi = person('Vi');
  let V = await device(r, vi);
  await enter(L, V);
  V.stop();
  await until(() => L.groups.awaited(pub).length === 1, 'Vi is waited for');
  await tick(200);
  L.stop();
  const open = shelve(L);
  const P = await device(r, ada);
  await P.groups.idle();
  V = await device(r, { ...vi, db: V.dbName });
  await until(() => P.groups.members(pub).length === 4, 'Vi has come');
  await tick(1100);
  await P.groups.kick(pub, Y.id.pk);
  await until(() => together(pub, P, C, V) && !Y.groups.entry(pub), 'Yve is out');
  const fresh = P.groups.entry(pub).invite;
  assert.notEqual(fresh, old);
  await tick(300);
  P.stop();
  await tick(1100);
  open();
  slow.ms = 600;
  const L2 = await device(r, { ...ada, db: L.dbName }, { wait: false });
  await L2.started;
  await L2.groups.setPinned?.(pub, true); // something small, before the account's list has come
  await until(() => L2.groups.heard && together(pub, L2, C, V), 'the laptop is where the group is', 9000);
  await tick(1500);
  slow.ms = 0;
  assert.equal(L2.groups.entry(pub).invite, fresh);
  assert.equal(Object.keys(L2.groups.entry(pub).barred).length, 1);
  await enter(L2, Y);
  await tick(1200);
  assert.equal(names(L2, pub), 'Ada, Cy, Vi');
  assert.equal(Y.groups.entry(pub), null, 'the link they had lets nobody in');
  stop(L2, C, V, Y);
});

test('a laptop with an old list brings back no group left on the phone, and loses none joined there', async () => {
  const { r, slow } = lateSettings();
  const A = await device(r, person('Ada', { root: newRoot() }));
  const cy = person('Cy');
  const L = await device(r, cy);
  const pubs = {};
  for (const n of ['Timer', 'Left', 'New']) pubs[n] = await A.groups.create(n, { myName: 'Ada' });
  for (const n of ['Timer', 'Left']) await letIn(A, L, pubs[n]);
  await tick(1200);
  L.stop();
  const open = shelve(L);
  const P = await device(r, cy);
  await P.groups.idle();
  await P.groups.leave(pubs.Left);
  await letIn(A, P, pubs.New);
  await A.groups.setTimer(pubs.Timer, 3600); // the laptop learns of it before it has the account's list, and writes it into the entry
  await tick(1200);
  P.stop();
  open();
  slow.ms = 300;
  const L2 = await device(r, { ...cy, db: L.dbName });
  await until(() => L2.groups.heard, 'heard', 9000);
  await tick(1200);
  const mine = (d) => d.groups.list().map((g) => g.name).sort().join(', ');
  assert.equal(mine(L2), 'New, Timer');
  L2.stop();
  newBrowser(cy.pk || L2.id.pk);
  slow.ms = 0;
  const T = await device(r, cy);
  await T.groups.idle();
  assert.equal(mine(T), 'New, Timer', 'and the account’s own list says so');
  assert.ok(T.groups.settings.get('left')[pubs.Left]);
  stop(A, T);
});

test('a removal asked for before the account’s list has come outlives the page, and is done on the newest entry', async () => {
  const { r, slow } = lateSettings();
  const ada = person('Ada', { root: newRoot() });
  let A = await device(r, ada);
  const [C, X] = [await device(r, person('Cy')), await device(r, person('Xan'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X]) await letIn(A, d, pub);
  await tick(1200);
  A.stop();
  slow.ms = 60000; // this page never hears of the settings
  A = await device(r, { ...ada, db: A.dbName });
  await A.groups.kick(pub, X.id.pk);
  assert.equal(names(A, pub), 'Ada, Cy', 'the page shows it at once');
  A.stop();
  await tick(100);
  slow.ms = 0;
  A = await device(r, { ...ada, db: A.dbName });
  await until(() => at(A, pub) !== pub && together(pub, A, C) && !X.groups.entry(pub), 'done on the next page', 12000);
  assert.equal(names(C, pub), 'Ada, Cy');
  stop(A, C, X);
});

test('a relay that says nothing when it is asked for the older events: nobody is left behind, and the removal is said at once', async () => {
  const r = relay({ limit: 55 }); // (more than MANY in shared/groups.js, else nobody is asked for older ones)
  const ada = person('Ada', { root: newRoot() });
  const A = await device(r, ada);
  const ds = [];
  for (const n of ['Cy', 'Bo', 'Di', 'Ed', 'Flo', 'Gus', 'Hal', 'Ian', 'Jo', 'Xan']) ds.push(await device(r, person(n)));
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of ds) await letIn(A, d, pub);
  // joinings and leavings of people who came and went, newer than those who are in
  const g = A.groups.entry(pub);
  await tick(1200);
  for (let i = 0; i < 30; i++) {
    const who = sk();
    for (const kind of [KINDS.GROUP_JOIN, KINDS.GROUP_LEAVE]) await forge(r, { w: g.w, k: g.k, sk: who, kind, content: JSON.stringify({ name: `p${i}` }), tags: [['h', pub], ['at', pub]] });
  }
  await tick(1200);
  A.stop();
  newBrowser(A.id.pk);
  const X = ds.pop();
  let asked = 0;
  const A2 = await device(r, ada, {
    beforeStart: (d) => {
      d.net.pool.fetchFrom = async () => {
        asked++;
        await tick(50);
        throw new Error('no answer');
      };
    },
  });
  await A2.groups.idle();
  await tick(500);
  await A2.groups.kick(pub, X.id.pk);
  await until(() => !X.groups.entry(pub), 'told');
  await tick(1500);
  assert.ok(asked > 0, 'the relay was asked');
  assert.deepEqual(ds.filter((d) => !together(pub, A2, d)).map((d) => d.id.alias), [], 'left behind');
  stop(A2, X, ...ds);
});

test('the joinings were deleted before the group ever moved: the entry says who is in, and everybody comes along', async () => {
  const r = relay();
  const ada = person('Ada', { root: newRoot() });
  const A = await device(r, ada);
  const [C, D, M] = [await device(r, person('Cy')), await device(r, person('Di')), await device(r, person('Mal'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, D, M]) await letIn(A, d, pub);
  await until(() => A.groups.entry(pub).who?.in?.length === 4, 'written down');
  A.stop();
  newBrowser(A.id.pk);
  for (let i = r.events.length - 1; i >= 0; i--) if (r.events[i].kind === KINDS.GROUP_JOIN) r.events.splice(i, 1);
  const A2 = await device(r, ada);
  await A2.groups.idle();
  await A2.groups.kick(pub, M.id.pk);
  await until(() => at(A2, pub) !== pub && together(pub, A2, C, D) && !M.groups.entry(pub), 'moved, with everybody');
  assert.equal(A2.groups.members(pub).length, 3);
  stop(A2, C, D, M);
});

test('someone who leaves while the keys of a move are still on their way to them is gone for the host too', async () => {
  const r = relay();
  const [A, C, X, Y] = [await device(r, person('Ada', { root: newRoot() })), await device(r, person('Cy')), await device(r, person('Xan')), await device(r, person('Yve'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X, Y]) await letIn(A, d, pub);
  await tick(1100);
  const put = X.db.put.bind(X.db);
  const late = [];
  X.net.db.put = async (ev, ...a) => (ev.kind === KINDS.GIFT_WRAP ? (late.push([ev, a]), 'ignored') : put(ev, ...a));
  await A.groups.kick(pub, Y.id.pk);
  await until(() => together(pub, A, C) && late.length, 'moved');
  await tick(1100);
  await X.groups.leave(pub);
  const there = at(A, pub);
  X.net.db.put = put;
  for (const [ev, a] of late) await put(ev, ...a);
  await until(() => at(A, pub) !== there && together(pub, A, C), 'the group goes on without them', 9000);
  assert.equal(names(A, pub), 'Ada, Cy');
  assert.equal(X.groups.entry(pub), null);
  assert.equal(X.groups.invites().length, 0);
  stop(A, C, X, Y);
});

test('a host who says that their group lives at another’s address keeps nobody out of that one', async () => {
  const r = relay();
  const [A, M, V] = [await device(r, person('Ada', { root: newRoot() })), await device(r, person('Mal', { root: newRoot() })), await device(r, person('Vi'))];
  const target = await A.groups.create('Ada’s', { myName: 'Ada' });
  await letIn(A, M, target);
  const mine = await M.groups.create('Mal’s', { myName: 'Mal' });
  await letIn(M, V, mine);
  const g = M.groups.entry(target);
  const o = M.groups.entry(mine);
  await M.dm.sendRumor(V.id.pk, KINDS.GROUP_KEYS, { pub: mine, r: o.r, at: at(M, target), w: g.w, k: g.k, host: M.id.pk, name: 'Mal’s', relays: [], n: 2, m: 1 }, { self: false });
  await until(() => at(V, mine) === at(M, target), 'taken there');
  await letIn(A, V, target);
  await A.groups.say(target, 'welcome');
  await until(async () => (await texts(V, target)).includes('welcome'), 'Vi reads Ada’s group');
  assert.deepEqual(await texts(V, mine), []);
  stop(A, M, V);
});

test('a crowd at an open door holds up neither what is said nor a move; one member who asks again and again is answered once', async () => {
  const r = relay();
  const [A, C, X] = [await device(r, person('Ada', { root: newRoot() })), await device(r, person('Cy')), await device(r, person('Xan'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada', open: true });
  const { invite } = A.groups.entry(pub);
  for (const d of [C, X]) {
    await d.groups.knock({ pub, host: A.id.pk, invite, name: 'g', myName: d.id.alias });
    await until(() => A.groups.members(pub).some((m) => m.pk === d.id.pk), d.id.alias);
  }
  const known = [C.id.pk, X.id.pk];
  const send = A.dm.sendRumor.bind(A.dm);
  let toCy = 0;
  A.dm.sendRumor = async (to, kind, ...a) => {
    if (!known.includes(to)) await tick(2000); // a look for a key nobody has
    if (to === C.id.pk && kind === KINDS.GROUP_KEYS) toCy++;
    return send(to, kind, ...a);
  };
  for (let i = 0; i < 8; i++) await note(r, A.id.pk, sk(), KINDS.GROUP_KNOCK, { pub, invite, name: `Guest ${i}` });
  for (let i = 0; i < 30; i++) await note(r, A.id.pk, C.id.sk, KINDS.GROUP_KNOCK, { pub, ask: 1 }, now() - i);
  await C.groups.say(pub, 'hello Ada');
  await until(async () => (await texts(A, pub)).includes('hello Ada'), 'Ada reads Cy meanwhile', 1500);
  await until(() => toCy > 0, 'Cy is answered');
  await tick(300);
  assert.equal(toCy, 1);
  await X.groups.leave(pub);
  await until(() => at(A, pub) !== pub, 'and the group moves', 4000);
  stop(A, C, X);
});

test('keys with half a character in them are read once, and taken for what they are', async () => {
  const r = relay();
  const vi = person('Vi');
  let V = await device(r, vi);
  const s = sk();
  const w = sk();
  const { getPublicKey } = await import('../../shared/nostr.mjs');
  await note(r, V.id.pk, s, KINDS.GROUP_KEYS, { pub: getPublicKey(hexToBytes(w)), w, k: sk(), host: getPublicKey(hexToBytes(s)), name: 'x\ud800', relays: ['wss://\ud800', { toString: 1 }] });
  await tick(500);
  const invite = V.groups.invites()[0];
  if (invite) assert.equal(encodeURIComponent(invite.name), 'x%EF%BF%BD');
  V.stop();
  let again = 0;
  V = await device(r, { ...vi, db: V.dbName }, {
    beforeStart: (d) => {
      const handle = d.groups.handleRumor.bind(d.groups);
      d.groups.handleRumor = (...a) => (again++, handle(...a));
    },
  });
  await V.groups.idle();
  await tick(300);
  assert.equal(again, 0, 'not handed over on every page there is');
  stop(V);
});

test('a removal does not wait for a relay that is slow about old events', async () => {
  const r = relay();
  const ada = person('Ada', { root: newRoot() });
  let A = await device(r, ada);
  const [C, X, Y] = [await device(r, person('Cy')), await device(r, person('Xan')), await device(r, person('Yve'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X, Y]) await letIn(A, d, pub);
  await A.groups.say(pub, 'hi');
  await A.groups.kick(pub, Y.id.pk);
  await until(() => at(A, pub) !== pub && together(pub, A, C, X), 'moved');
  await tick(1000);
  A.stop();
  for (const k of [...mem.keys()]) if (k.startsWith('groups.mend')) mem.delete(k);
  A = await device(r, { ...ada, db: A.dbName }, {
    beforeStart: (d) => {
      const from = d.net.pool.fetchFrom;
      d.net.pool.urlsOf = () => ['wss://slow'];
      d.net.pool.fetchFrom = (u, q) => (q[0].ids ? tick(20000).then(() => []) : from(u, q));
    },
  });
  await A.groups.idle();
  await tick(1500);
  const before = at(A, pub);
  A.groups.kick(pub, X.id.pk);
  await until(() => at(A, pub) !== before && !X.groups.entry(pub), 'put out', 6000);
  stop(A, C, X, Y);
});

test('put out by mistake and invited again right away; and a phone whose clock is ahead does not keep a group it has left', async () => {
  const r = relay({ delay: 20 });
  const [A, C, X] = [await device(r, person('Ada', { root: newRoot() })), await device(r, person('Cy')), await device(r, person('Xan'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X]) await letIn(A, d, pub);
  await tick(1200);
  const kicked = A.groups.kick(pub, X.id.pk);
  await tick(1200);
  await A.groups.invite(pub, [X.id.pk]);
  await kicked;
  if (await reaches(() => X.groups.invites().length > 0, 3000)) await X.groups.acceptInvite(X.groups.invites()[0].id);
  await until(() => together(pub, A, C, X) && names(A, pub) === 'Ada, Cy, Xan', 'in again', 9000);
  await X.groups.say(pub, 'thanks');
  for (const d of [A, C]) await until(async () => (await texts(d, pub)).includes('thanks'), `${d.id.alias} reads them`);
  await C.groups.update(pub, { joined: now() + 300 });
  await C.groups.leave(pub);
  await tick(500);
  assert.equal(C.groups.entry(pub), null);
  stop(A, C, X);
});

test('more made-up members than a page holds: the list stays bounded, and looking at it stays quick', async () => {
  const r = relay();
  const [A, C, M] = [await device(r, person('Ada', { root: newRoot() })), await device(r, person('Cy')), await device(r, person('Mal'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, M]) await letIn(A, d, pub);
  const g = M.groups.entry(pub);
  for (let i = 0; i < 1100; i++) await forge(r, { w: g.w, k: g.k, sk: sk(), kind: KINDS.GROUP_JOIN, content: JSON.stringify({ name: `${i} `.padEnd(60, 'ü') }), tags: [['h', pub], ['at', pub]] });
  await until(() => C.groups.info(pub).members.size >= 1000, 'taken in', 60000);
  await tick(300);
  assert.ok(C.groups.members(pub).length <= 1000);
  const t = performance.now();
  for (let i = 0; i < 5; i++) C.groups.members(pub);
  assert.ok(performance.now() - t < 1500, `${Math.round(performance.now() - t)} ms`);
  // the host puts Mal out: the made-up ones cost it nothing that lasts, and Cy comes along
  A.groups.sendKeys = ((real) => (pk, ...a) => (pk === C.id.pk ? real(pk, ...a) : Promise.resolve({ pq: true })))(A.groups.sendKeys.bind(A.groups));
  await A.groups.kick(pub, M.id.pk);
  await until(() => at(A, pub) !== pub && together(pub, A, C), 'moved', 20000);
  stop(A, C, M);
});
