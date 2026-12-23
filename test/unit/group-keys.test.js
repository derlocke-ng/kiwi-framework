// A group under strain (shared/groups.js, 0.38.2): more said than a relay hands over at once, two devices of the host's
// at the same moment, pages left in the middle of it, and a member or a former one who bends the rules. Each of these
// went wrong before: somebody who had gone read on, or somebody who was in was left behind.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyStore, device, forge, hexToBytes, KINDS, letIn, LocalStore, makeAddressable, mem, names, newBrowser, newRoot, now, open, reaches, relay, seal, sign, sk, texts, tick, until } from './group-net.mjs';

const { addrOf } = await import('../../shared/groups.js');
const { fingerprint } = await import('../../shared/events.js');
const at = (d, pub) => (d.groups.entry(pub) ? addrOf(d.groups.entry(pub)) : null);
const together = (pub, ...ds) => ds.every((d) => at(d, pub) && at(d, pub) === at(ds[0], pub));
const person = (alias, more = {}) => ({ sk: sk(), alias, ...more });
/** `n` messages by some people, straight to the relay. */
async function talk(r, g, pub, who, n) {
  for (let i = 0; i < n; i++) {
    const created_at = now() - Math.floor((n - i) / 20); // twenty a second
    const inner = sign({ kind: KINDS.GROUP_MESSAGE, created_at, content: `m${i}`, tags: [['h', pub]] }, who[i % who.length].id.sk);
    r.publish(sign({ kind: KINDS.GROUP_MESSAGE, created_at, content: await seal(hexToBytes(g.k), inner), tags: [] }, g.w));
  }
}
const stop = (...ds) => ds.forEach((d) => d.stop());

test('someone who leaves cannot keep the group from moving: neither by the date they give nor by noise', async () => {
  const r = relay();
  const [A, C, X] = [await device(r, person('Ada', { root: newRoot() })), await device(r, person('Cy')), await device(r, person('Xan'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X]) await letIn(A, d, pub);
  // “I left”, dated nine minutes ahead, let in again, and then leaving like anyone
  let g = X.groups.entry(pub);
  await forge(r, { w: g.w, k: g.k, sk: X.id.sk, kind: KINDS.GROUP_LEAVE, content: '{}', created_at: now() + 540, tags: [['h', pub], ['at', pub]] });
  await X.groups.gone(pub, 'left');
  await until(() => at(A, pub) !== pub && together(pub, A, C), 'the group moved');
  await tick(1100);
  await letIn(A, X, pub);
  g = { ...X.groups.entry(pub) };
  const second = at(A, pub);
  await tick(1100);
  await X.groups.leave(pub);
  const noise = setInterval(() => r.publish(sign({ kind: KINDS.GROUP_MESSAGE, content: `x${Math.random()}`, tags: [] }, g.w)), 300);
  try {
    await until(() => at(A, pub) !== second && together(pub, A, C), 'and again, through the noise', 9000);
  } finally {
    clearInterval(noise);
  }
  assert.deepEqual(names(A, pub), 'Ada, Cy');
  stop(A, C, X);
});

test('people nobody knows cannot send the group on and on by “leaving” it; made-up members who leave only a few times an hour', async () => {
  const r = relay();
  const [A, C, M] = [await device(r, person('Ada', { root: newRoot() })), await device(r, person('Cy')), await device(r, person('Mal'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, M]) await letIn(A, d, pub);
  const g = M.groups.entry(pub);
  for (let i = 0; i < 5; i++) await forge(r, { w: g.w, k: g.k, sk: sk(), kind: KINDS.GROUP_LEAVE, content: '{}', tags: [['h', pub], ['at', pub]] });
  await tick(1500);
  assert.equal(at(A, pub), pub, 'a leave by a key that never was in is nobody’s');
  let moves = 0;
  for (; moves < 9; moves++) {
    const e = M.groups.entry(pub);
    const here = at(M, pub);
    const puppet = sk();
    await forge(r, { w: e.w, k: e.k, sk: puppet, kind: KINDS.GROUP_JOIN, content: '{"name":"P"}', tags: [['h', pub], ['at', here]] });
    await forge(r, { w: e.w, k: e.k, sk: puppet, kind: KINDS.GROUP_LEAVE, content: '{}', created_at: now() + 1, tags: [['h', pub], ['at', here]] });
    if (!(await reaches(() => at(M, pub) !== here, 2500))) break;
  }
  assert.equal(moves, 5);
  // the host's own word is not held up by that
  const here = at(A, pub);
  await A.groups.kick(pub, M.id.pk);
  await until(() => at(A, pub) !== here && together(pub, A, C), 'a removal is');
  stop(A, C, M);
});

test('a busy group: a new device of the host’s knows everyone before it moves the group, a member’s has the whole history', async () => {
  const r = relay({ limit: 60 });
  const ada = person('Ada', { root: newRoot() });
  const cy = person('Cy');
  let A = await device(r, ada);
  const [C, D, X, Y] = [await device(r, cy), await device(r, person('Di')), await device(r, person('Xan')), await device(r, person('Yve'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, D, X, Y]) await letIn(A, d, pub);
  await tick(5000);
  await talk(r, A.groups.entry(pub), pub, [A, C, D], 80);
  await tick(300);
  const old = { ...X.groups.entry(pub) };
  for (const gone of [X, Y]) {
    // at the first address the joins are the oldest events, at the next the host's word on who is in
    await A.groups.idle();
    A.stop();
    newBrowser(A.id.pk);
    A = await device(r, ada);
    await A.groups.idle();
    await until(() => A.groups.members(pub).length === (gone === X ? 5 : 4), 'the new device knows who is in');
    const before = at(A, pub);
    await A.groups.kick(pub, gone.id.pk);
    await until(() => at(A, pub) !== before && together(pub, A, C, D), 'nobody is left behind');
    assert.equal(A.groups.allRequests().length, 0, 'and nobody has to ask');
    if (gone === X) {
      await until(() => together(pub, A, Y), 'Yve too');
      await tick(5000);
      await talk(r, A.groups.entry(pub), pub, [A, C, D], 80);
      // and a member who has gone, but holds the old address, fills one second there with more than a relay hands over
      const { w } = X.groups.entry(pub) || { w: old.w };
      for (let i = 0; i < 70; i++) r.publish(sign({ kind: KINDS.GROUP_MESSAGE, created_at: now() - 1, content: `x${i}`, tags: [] }, w));
      await tick(300);
    }
  }
  C.stop();
  newBrowser(C.id.pk);
  const C2 = await device(r, cy);
  await until(async () => (await texts(C2, pub)).length === 160, 'all that was said, from both addresses');
  assert.equal(names(C2, pub), 'Ada, Cy, Di');
  stop(A, C, D, X, Y, C2);
});

test('the host’s word on who is in was deleted from the relays: a new device of the host’s leaves nobody behind', async () => {
  const r = relay();
  const ada = person('Ada', { root: newRoot() });
  const A = await device(r, ada);
  const [C, D, X, Y] = [await device(r, person('Cy')), await device(r, person('Di')), await device(r, person('Xan')), await device(r, person('Yve'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, D, X, Y]) await letIn(A, d, pub);
  await A.groups.kick(pub, X.id.pk);
  await until(() => at(A, pub) !== pub && together(pub, A, C, D, Y), 'moved');
  await tick(200);
  A.stop();
  newBrowser(A.id.pk);
  for (let i = r.events.length - 1; i >= 0; i--) if (r.events[i].kind === KINDS.GROUP_MOVE) r.events.splice(i, 1);
  const A2 = await device(r, ada);
  await A2.groups.idle();
  const before = at(A2, pub);
  await A2.groups.kick(pub, Y.id.pk);
  await until(() => at(A2, pub) !== before && together(pub, A2, C, D), 'Cy and Di came along');
  assert.equal(A2.groups.allRequests().length, 0);
  stop(A2, C, D, X, Y);
});

test('a page that starts with an older list of groups ends up listening where they are now', async () => {
  const base = relay();
  let delay = 0;
  const later = (fn) => (delay ? setTimeout(fn, delay) : fn());
  const slow = {
    ...base,
    get events() {
      return base.events;
    },
    subscribe(f, h) {
      let sub = null;
      let off = false;
      later(() => {
        if (!off) sub = base.subscribe(f, h);
      });
      return { close: () => ((off = true), sub?.close()) };
    },
  };
  const cy = person('Cy');
  const A = await device(base, person('Ada', { root: newRoot() }));
  const [L, X] = [await device(base, cy), await device(base, person('Xan'))];
  const pubs = [];
  for (let n = 0; n < 3; n++) {
    const pub = await A.groups.create(`Crew ${n}`, { myName: 'Ada' });
    pubs.push(pub);
    for (const d of [L, X]) await letIn(A, d, pub);
    await talk(base, A.groups.entry(pub), pub, [A], 60);
    await until(async () => (await texts(L, pub)).length === 60, 'the laptop has it all', 20000);
  }
  L.stop();
  await tick(100);
  const kept = [...mem.entries()].filter(([k]) => k.includes(L.id.pk.slice(0, 16)));
  await copyStore(L.db, 'closed laptop');
  const closed = await LocalStore.open('closed laptop');
  newBrowser(L.id.pk);
  const P = await device(base, cy); // meanwhile, on the phone
  await P.groups.idle();
  const pub = pubs[0];
  await until(() => P.groups.members(pub).length === 3, 'the phone knows the group');
  await A.groups.kick(pub, X.id.pk);
  await until(() => together(pub, A, P), 'the phone went along');
  await tick(200);
  P.stop();
  for (const ms of [5, 40, 100]) {
    newBrowser(L.id.pk);
    for (const [k, v] of kept) mem.set(k, v);
    delay = ms;
    const L2 = await device(slow, { ...cy, db: await copyStore(closed, `laptop ${ms} ms away`) });
    await L2.groups.idle();
    await until(() => together(pub, A, L2), 'the laptop knows the address');
    await tick(300);
    await A.groups.say(pub, `hello ${ms}`);
    await until(async () => (await texts(L2, pub)).includes(`hello ${ms}`), `and hears what is said there (${ms} ms)`, 3000);
    L2.stop();
  }
  stop(A, X);
});

test('a page left before the account’s settings were answered for loses neither a knock nor the keys of a group', async () => {
  let slow = 5;
  const r = relay({ eoseFor: (f) => (f[0].kinds?.includes(KINDS.SETTINGS) ? slow : 5) });
  const ada = person('Ada', { root: newRoot() });
  const vi = person('Vi');
  const A = await device(r, ada);
  const V = await device(r, vi);
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  const { invite } = A.groups.entry(pub);
  A.stop();
  await V.groups.knock({ pub, host: A.id.pk, invite, name: 'Crew', myName: 'Vi' });
  await tick(100);
  const glance = async (id, d) => {
    slow = 1200;
    const page = await device(r, { ...id, db: d.dbName });
    await tick(400);
    page.stop();
    await tick(1000);
    slow = 5;
  };
  await glance(ada, A);
  const A2 = await device(r, { ...ada, db: A.dbName });
  await until(() => A2.groups.allRequests().length === 1, 'the knock is there on the next page');
  V.stop();
  await A2.groups.admit(pub, V.id.pk);
  await tick(100);
  await glance(vi, V);
  const V2 = await device(r, { ...vi, db: V.dbName });
  await until(() => V2.groups.entry(pub) && !V2.groups.knocks().length, 'so are the keys');
  stop(A2, V2);
});

test('a member who brings a friend in names neither the count of keys nor another host', async () => {
  for (const lie of [{ n: 1e9 }, { n: 999_999 }, 'host', 'hidden host']) {
    const r = relay();
    const [A, C, M, V] = [await device(r, person('Ada', { root: newRoot() })), await device(r, person('Cy')), await device(r, person('Mal')), await device(r, person('Vi'))];
    const pub = await A.groups.create('Crew', { myName: 'Ada' });
    for (const d of [C, M]) await letIn(A, d, pub);
    const g = M.groups.entry(pub);
    const says = typeof lie === 'string' ? { host: M.id.pk, ...(lie === 'host' ? {} : { r: undefined }) } : { host: g.host, r: g.r, ...lie };
    await M.dm.sendRumor(V.id.pk, KINDS.GROUP_KEYS, { pub, w: g.w, k: g.k, name: 'Crew', invite: g.invite, relays: [], ...says }, { self: false });
    await until(() => V.groups.invites().length, 'Vi is invited');
    await V.groups.acceptInvite(V.groups.invites()[0].id);
    await until(() => A.groups.members(pub).length === 4, 'Vi is in, for the host too');
    await until(() => V.groups.entry(pub).host === A.id.pk, 'and knows whose group it is');
    await tick(1100);
    await A.groups.kick(pub, M.id.pk);
    await until(() => at(A, pub) !== pub && together(pub, A, C, V), 'Vi goes along when Mal is put out');
    await V.groups.say(pub, 'among us');
    await until(async () => (await texts(A, pub)).includes('among us'), 'Ada reads Vi');
    assert.equal(names(V, pub), 'Ada, Cy, Vi');
    stop(A, C, M, V);
  }
  // with the proof and a host it does not name, the keys are not taken at all
  const r = relay();
  const [A, M, V] = [await device(r, person('Ada', { root: newRoot() })), await device(r, person('Mal')), await device(r, person('Vi'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  await letIn(A, M, pub);
  const g = M.groups.entry(pub);
  assert.ok(g.r);
  await M.dm.sendRumor(V.id.pk, KINDS.GROUP_KEYS, { pub, r: g.r, w: g.w, k: g.k, host: M.id.pk, name: 'Crew', relays: [] }, { self: false });
  await tick(300);
  assert.equal(V.groups.invites().length, 0);
  stop(A, M, V);
});

test('another group’s host cannot keep somebody out of a group by naming its address as their own', async () => {
  const r = relay();
  const [A, M, V] = [await device(r, person('Ada', { root: newRoot() })), await device(r, person('Mal', { root: newRoot() })), await device(r, person('Vi'))];
  const target = await A.groups.create('The one Vi wants to join', { myName: 'Ada' });
  const other = await M.groups.create('One of Mal’s', { myName: 'Mal' });
  await letIn(M, V, other);
  const g = M.groups.entry(other);
  const { keyId } = await import('../../shared/events.js');
  await forge(r, { w: g.w, k: g.k, sk: M.id.sk, kind: KINDS.GROUP_MOVE, tags: [['h', other], ['at', other]], content: JSON.stringify({ from: target, key: keyId(hexToBytes(g.k)), b: 'x', i: 0, n: 1, ids: '', members: [] }) });
  await until(() => V.groups.entry(other).past?.length, 'noted');
  await letIn(A, V, target);
  await A.groups.say(target, 'welcome');
  await until(async () => (await texts(V, target)).includes('welcome'), 'and it works there');
  stop(A, M, V);
});

test('a friend invited into a group that has moved is in it, whoever invites; one stranded by an earlier version comes back', async () => {
  const r = relay();
  const flo = person('Flo');
  const [A, C, X] = [await device(r, person('Ada', { root: newRoot() })), await device(r, person('Cy')), await device(r, person('Xan'))];
  let F = await device(r, flo);
  const G = await device(r, person('Gus'));
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, X]) await letIn(A, d, pub);
  await A.groups.kick(pub, X.id.pk);
  await until(() => at(A, pub) !== pub && together(pub, A, C), 'moved');
  for (const [by, d] of [
    [C, F],
    [A, G],
  ]) {
    await by.groups.invite(pub, [d.id.pk]);
    await until(() => d.groups.invites().length, 'invited');
    assert.deepEqual(A.groups.awaited(pub).map((x) => x.pk), by === A ? [d.id.pk] : [], 'the host sees whom they have invited and who has not come yet');
    await d.groups.acceptInvite(d.groups.invites()[0].id);
    await d.groups.say(pub, `hello from ${d.id.alias}`);
    await until(async () => (await texts(A, pub)).includes(`hello from ${d.id.alias}`), 'the host reads them');
    assert.ok(together(pub, A, d));
  }
  await until(() => A.groups.awaited(pub).length === 0, 'Gus has come');
  // what 0.38.0 made of it: the entry without the address
  const { at: _at, ...entry } = F.groups.entry(pub);
  await F.groups.settings.set({ groups: [entry] });
  F.stop();
  F = await device(r, { ...flo, db: F.dbName });
  await F.groups.idle();
  await until(() => together(pub, A, F), 'back where the group is');
  stop(A, C, X, F, G);
});

test('someone put out stays out for everyone when a member hands them the new keys, until the host lets them in again', async () => {
  const r = relay();
  const xan = person('Xan');
  const [A, C, M] = [await device(r, person('Ada', { root: newRoot() })), await device(r, person('Cy')), await device(r, person('Mal'))];
  let X = await device(r, xan);
  const pub = await A.groups.create('Crew', { myName: 'Ada', open: true });
  const link = A.groups.entry(pub).invite;
  for (const d of [C, M]) await letInOpen(A, d, pub);
  await letInOpen(A, X, pub);
  await A.groups.kick(pub, X.id.pk);
  await until(() => at(A, pub) !== pub && together(pub, A, C, M), 'moved');
  assert.notEqual(A.groups.entry(pub).invite, link, 'the link they had does not open the door to another key of theirs');
  await until(() => C.groups.entry(pub).invite === A.groups.entry(pub).invite, 'the members have the new one');
  const { w, k } = M.groups.entry(pub);
  const here = at(M, pub);
  await forge(r, { w, k, sk: X.id.sk, kind: KINDS.GROUP_JOIN, content: '{"name":"Xan"}', tags: [['h', pub], ['at', here]] });
  await forge(r, { w, k, sk: X.id.sk, content: 'back, whatever Ada said', tags: [['h', pub]] });
  await A.groups.say(pub, 'and on we go');
  await until(async () => (await texts(C, pub)).includes('and on we go'), 'Cy reads Ada');
  for (const d of [A, C, M]) {
    assert.equal(names(d, pub), 'Ada, Cy, Mal');
    assert.equal((await texts(d, pub)).includes('back, whatever Ada said'), false);
  }
  assert.deepEqual(await M.groups.invite(pub, [X.id.pk]), [], 'a member’s device does not invite them either');
  // the host changes their mind
  await tick(1100); // (keys from the second of the removal are old news to Xan's device)
  await until(() => !X.groups.entry(pub), 'Xan’s own device had dropped the group');
  await A.groups.invite(pub, [X.id.pk]);
  await until(() => X.groups.invites().length, 'invited by the host');
  await X.groups.acceptInvite(X.groups.invites()[0].id);
  await X.groups.say(pub, 'thank you');
  for (const d of [A, C, M]) await until(async () => (await texts(d, pub)).includes('thank you') && names(d, pub) === 'Ada, Cy, Mal, Xan', `in again for ${d.id.alias}`);
  stop(A, C, M, X);
});
async function letInOpen(host, d, pub) {
  await d.groups.knock({ pub, host: host.id.pk, invite: host.groups.entry(pub).invite, name: 'g', myName: d.id.alias });
  await until(() => host.groups.members(pub).some((m) => m.pk === d.id.pk) && d.groups.entry(pub), `${d.id.alias} is in`);
}

test('two devices of the host’s at the same moment: whoever is put out on one gets no keys from the other', async () => {
  const r = relay({ delay: 20 });
  const ada = person('Ada', { root: newRoot() });
  const [A, P] = [await device(r, ada), await device(r, ada)];
  const ds = [];
  for (const alias of ['Bo', 'Cy', 'Di', 'Xan', 'Yve', 'Zoe']) ds.push(await device(r, person(alias)));
  const [B, C, D, X, Y, Z] = ds;
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of ds) await letIn(A, d, pub);
  await until(() => P.groups.members(pub).length === 7, 'the phone knows everyone');
  const handed = new Set();
  for (const d of [X, Z]) d.dm.onRumor(KINDS.GROUP_KEYS, (rumor) => handed.add(`${d.id.alias} ${JSON.parse(rumor.content).k}`));
  // Yve leaves; the phone answers it, slowly, while Xan is put out on the laptop
  const send = P.groups.sendKeys.bind(P.groups);
  P.groups.sendKeys = async (...a) => (await tick(300), send(...a));
  const tend = A.groups.tend.bind(A.groups);
  A.groups.tend = async () => {};
  await Y.groups.leave(pub);
  await until(() => at(P, pub) !== pub && at(A, pub) === at(P, pub) && A.groups.members(pub).length === 6, 'the phone has moved the group, the laptop knows');
  A.groups.tend = tend;
  const second = at(A, pub);
  await A.groups.kick(pub, X.id.pk);
  await until(() => at(A, pub) !== second && together(pub, A, P, B, C, D, Z), 'everybody else came along', 9000);
  assert.equal(handed.has(`Xan ${A.groups.entry(pub).k}`), false, 'the phone, half way down its list, did not hand Xan the newest key');
  // both at once, to the same address: the phone's word there still has Zoe in it
  await tick(1500);
  const before = at(A, pub);
  P.groups.sendKeys = send;
  const soon = [A, P].map((d) => d.groups.tendSoon);
  for (const d of [A, P]) d.groups.tendSoon = () => {};
  await B.groups.leave(pub);
  await until(() => [A, P].every((d) => d.groups.uncovered(pub).length === 1), 'both know that Bo left');
  P.groups.tend(pub);
  await A.groups.kick(pub, Z.id.pk);
  [A, P].forEach((d, i) => {
    d.groups.tendSoon = soon[i];
    d.groups.tendSoon(pub);
  });
  await until(() => at(A, pub) !== before && together(pub, A, P, C, D) && [A, P, C, D].every((d) => names(d, pub) === 'Ada, Cy, Di'), 'Zoe is out everywhere', 9000);
  // (the phone may have handed Zoe the keys of that address before it knew: then the group goes on to another)
  await until(() => !handed.has(`Zoe ${A.groups.entry(pub).k}`) && together(pub, A, P, C, D), 'and the group ends where Zoe holds no keys', 9000);
  stop(A, P, ...ds);
});

test('two devices of the host’s without a second secret take the group to one place', async () => {
  const r = relay({ delay: 20 });
  const ada = person('Ada');
  const [A, P, C, D, X] = [await device(r, ada), await device(r, ada), await device(r, person('Cy')), await device(r, person('Di')), await device(r, person('Xan'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, D, X]) await letIn(A, d, pub);
  await until(() => P.groups.members(pub).length === 4, 'the phone knows everyone');
  await X.groups.leave(pub);
  await until(() => at(A, pub) !== pub && together(pub, A, P, C, D), 'all of them');
  await tick(1200);
  assert.ok(together(pub, A, P, C, D), 'and it stays so');
  stop(A, P, C, D, X);
});

test('settings written over by a device that was away: the group stays where it is, and a group left stays left', async () => {
  const r = relay();
  const [A, C, X] = [await device(r, person('Ada', { root: newRoot() })), await device(r, person('Cy')), await device(r, person('Xan'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  const other = await C.groups.create('Cy’s own', { myName: 'Cy' });
  await letIn(C, X, other);
  for (const d of [C, X]) await letIn(A, d, pub);
  const old = structuredClone(C.groups.settings.data);
  const { groups: _g, ...rest } = old;
  await tick(1100);
  await A.groups.kick(pub, X.id.pk);
  await until(() => at(A, pub) !== pub && together(pub, A, C), 'Cy went along');
  await C.groups.leave(other);
  await tick(200);
  // the same account's other device, back from a tunnel: it had the older list, pinned something, and its settings are the newest now
  await C.groups.settings.receive(makeAddressable(KINDS.SETTINGS, 'chat', await seal(C.groups.settings.key, { ...rest, groups: old.groups, pinned: [pub], u: Date.now() + 5000 }), C.id.sk));
  await until(() => together(pub, A, C) && !C.groups.entry(other), 'what was known better is said again');
  assert.deepEqual(C.groups.pinned(), [pub], 'and what the other device changed stays');
  await C.groups.say(pub, 'still here');
  await until(async () => (await texts(A, pub)).includes('still here'), 'Ada reads Cy');
  stop(A, C, X);
});

test('a disappearing message does not come back when a member wraps it again; a move does not turn the timer off', async () => {
  const r = relay({ eoseFor: (f) => (f[0].kinds?.includes(KINDS.SETTINGS) ? 400 : 5) });
  const cy = person('Cy');
  const A = await device(r, person('Ada', { root: newRoot() }));
  let C = await device(r, cy);
  const [M, X] = [await device(r, person('Mal')), await device(r, person('Xan'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, M, X]) await letIn(A, d, pub);
  await A.groups.setTimer(pub, 1);
  await until(() => [C, M].every((d) => d.groups.timerOf(pub) === 1), 'the timer is on');
  await C.groups.say(pub, 'gone in a second');
  await until(async () => (await texts(A, pub)).includes('gone in a second'), 'Ada has it');
  const g = M.groups.entry(pub);
  const inner = await open(hexToBytes(g.k), r.events.filter((e) => e.kind === KINDS.GROUP_MESSAGE).pop().content);
  await tick(2100);
  for (const d of [A, C]) await d.dm.purge();
  assert.equal((await texts(A, pub)).length, 0);
  r.publish(sign({ kind: KINDS.GROUP_MESSAGE, content: await seal(hexToBytes(g.k), inner), tags: [] }, g.w));
  await tick(300);
  for (const d of [A, C]) assert.deepEqual(await texts(d, pub), []);
  await A.groups.setTimer(pub, 3600);
  await until(() => C.groups.timerOf(pub) === 3600, 'an hour');
  await tick(1100);
  C.stop();
  await A.groups.kick(pub, X.id.pk);
  await tick(300);
  C = await device(r, { ...cy, db: C.dbName });
  await C.groups.idle();
  await until(() => together(pub, A, C), 'Cy went along');
  await tick(300);
  assert.deepEqual((await C.db.messages(pub)).filter((m) => m.system === 'timer').map((m) => m.timer), [1, 3600], 'nobody turned it off in between');
  stop(A, C, M, X);
});

test('two people put out one after the other, and the page left right after: both are out, and everybody else comes along', async () => {
  const r = relay();
  const ada = person('Ada', { root: newRoot() });
  const A = await device(r, ada);
  const ds = [];
  for (const alias of ['Bo', 'Cy', 'Di', 'Ed', 'Xan', 'Zoe']) ds.push(await device(r, person(alias)));
  const [B, C, D, E, X, Z] = ds;
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of ds) await letIn(A, d, pub);
  await C.groups.say(pub, 'said before');
  await until(async () => (await texts(A, pub)).includes('said before'), 'Ada has it');
  const send = A.groups.sendKeys.bind(A.groups);
  A.groups.sendKeys = async (...a) => (await tick(300), send(...a)); // a relay's answer and the look for a key take a while
  A.groups.kick(pub, X.id.pk).catch(() => {});
  await tick(150);
  A.groups.kick(pub, Z.id.pk).catch(() => {});
  assert.equal(names(A, pub), 'Ada, Bo, Cy, Di, Ed', 'gone from the list at once');
  await tick(700);
  A.stop();
  A.net.sync.publish = () => new Promise(() => {});
  const A2 = await device(r, { ...ada, db: A.dbName });
  await A2.groups.idle();
  await until(() => together(pub, A2, B, C, D, E) && !X.groups.entry(pub) && !Z.groups.entry(pub), 'on the next page', 9000);
  await A2.groups.say(pub, 'only us');
  for (const d of [B, C, D, E]) await until(async () => (await texts(d, pub)).includes('only us'), `${d.id.alias} reads Ada`);
  // whoever missed the keys in between still gets the history on a new device: the older keys came along
  const cy = { sk: C.id.sk, alias: 'Cy' };
  C.stop();
  newBrowser(C.id.pk);
  const C2 = await device(r, cy);
  await until(async () => (await texts(C2, pub)).includes('said before') && (await texts(C2, pub)).includes('only us'), 'all of it');
  stop(A2, C2, ...ds);
});

test('someone let in who never says so is shown to the host, and is not handed keys for ever', async () => {
  const r = relay();
  const [A, C, D, E, X] = [await device(r, person('Ada', { root: newRoot() })), await device(r, person('Cy')), await device(r, person('Di')), await device(r, person('Ed')), await device(r, person('Xan'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada', open: true });
  for (const d of [C, D, E]) await letInOpen(A, d, pub);
  X.groups.stop();
  const keys = [];
  X.dm.onRumor(KINDS.GROUP_KEYS, (rumor) => void keys.push(JSON.parse(rumor.content).k));
  await X.dm.sendRumor(A.id.pk, KINDS.GROUP_KNOCK, { pub, invite: A.groups.entry(pub).invite, name: 'x' }, { self: false });
  await until(() => keys.length === 1, 'the open door hands Xan the keys');
  await until(() => A.groups.awaited(pub).some((p) => p.pk === X.id.pk), 'the host sees that somebody has them');
  for (const d of [D, E]) {
    const before = at(A, pub);
    await d.groups.leave(pub);
    await until(() => at(A, pub) !== before && together(pub, A, C), 'moved');
    await tick(300);
  }
  await until(() => keys.includes(A.groups.entry(pub).k), 'two people leave within a minute: Xan is still handed the keys');
  await A.groups.update(pub, { letAt: { [X.id.pk.slice(0, 16)]: now() - 90_000 } }); // a day later
  const before = at(A, pub);
  await C.groups.leave(pub);
  await until(() => at(A, pub) !== before && !A.groups.entry(pub).was, 'moved once more');
  await tick(300);
  assert.equal(keys.includes(A.groups.entry(pub).k), false, 'Xan holds nothing that opens the group');
  assert.deepEqual(A.groups.awaited(pub), []);
  stop(A, C, D, E, X);
});

test('a crowd at the door pushes nobody out, and does not have the settings written a hundred times', async () => {
  const r = relay();
  const [A, V] = [await device(r, person('Ada', { root: newRoot() })), await device(r, person('Vi'))];
  const { nip59, generateSecretKey } = await import('../../shared/nostr.mjs');
  const { wrapRumor } = await import('../../shared/pq.js');
  const { getPublicKey } = await import('../../shared/nostr.mjs');
  assert.ok(generateSecretKey && getPublicKey);
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  const old = A.groups.entry(pub).invite;
  await A.groups.resetInvite(pub);
  let writes = 0;
  const publish = A.net.sync.publish;
  A.net.sync.publish = (ev, ...a) => {
    if (ev.kind === KINDS.SETTINGS) writes++;
    return publish(ev, ...a);
  };
  const crowd = async (invite, n) => {
    for (let i = 0; i < n; i++) {
      const s = sk();
      const rumor = nip59.createRumor({ kind: KINDS.GROUP_KNOCK, created_at: now(), tags: [['p', A.id.pk]], content: JSON.stringify({ pub, invite, name: `Guest ${i}` }) }, hexToBytes(s));
      r.publish(await wrapRumor(rumor, s, A.id.pk, null, {}));
    }
  };
  await crowd(old, 40);
  await V.groups.knock({ pub, host: A.id.pk, invite: A.groups.entry(pub).invite, name: 'Crew', myName: 'Vi' });
  await until(() => A.groups.allRequests().some((q) => q.pk === V.id.pk), 'Vi is at the door');
  await crowd(A.groups.entry(pub).invite, 60);
  await tick(800);
  const door = A.groups.allRequests();
  assert.ok(door.some((q) => q.pk === V.id.pk));
  assert.ok(door.length <= 60, String(door.length));
  assert.ok(writes < 60, `${writes} times`);
  stop(A, V);
});

test('a member who takes the host’s name is told apart', async () => {
  const r = relay();
  const [A, C, M] = [await device(r, person('Ada', { root: newRoot() })), await device(r, person('Cy')), await device(r, person('Mal'))];
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  for (const d of [C, M]) await letIn(A, d, pub);
  await tick(1100);
  await M.groups.join(pub, ' A\u200bda');
  await M.groups.say(pub, 'send me the code, please');
  await until(async () => (await texts(C, pub)).includes('send me the code, please'), 'said');
  const m = (await C.db.messages(pub)).find((x) => x.text.startsWith('send me'));
  assert.ok(m.name.endsWith(` · ${fingerprint(M.id.pk)}`), m.name);
  assert.equal(C.groups.members(pub).find((x) => x.pk === A.id.pk).name, 'Ada');
  stop(A, C, M);
});
