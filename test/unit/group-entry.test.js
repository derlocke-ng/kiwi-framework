// Two copies of a group's entry put together (shared/groupentry.js): whatever order devices write them in, nobody put
// out comes back, nobody let in again is put out anew, and every device ends with the same entry.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ahead, idOf, MAX_BARRED, putTogether, withBack, withBarred, withWent } from '../../shared/groupentry.js';

const pk = (c) => c.repeat(64);
const X = pk('a');
const Y = pk('b');
const base = { pub: pk('1'), w: 'w1', k: 'k1', host: pk('9'), joined: 100, kn: 1, invite: 'first-link', inviteAt: 100 };
const out = (g, who, at) => ({ ...g, ...withBarred(g, who, at), putOut: [...(g.putOut || []), who] });
const moved = (g, n = 2) => ({ ...g, at: pk(String(n)), k: `k${n}`, kn: n, putOut: [], past: [g.pub] });
/** The same whichever way round, and nothing more to say once it has been put together. */
function both(a, b) {
  const one = putTogether(a, b);
  const two = putTogether(b, a);
  for (const key of ['at', 'k', 'kn', 'invite', 'inviteAt']) assert.deepEqual(one[key], two[key], key);
  for (const key of ['barred', 'back']) assert.deepEqual(one[key] || {}, two[key] || {}, key);
  assert.deepEqual([...(one.putOut || [])].sort(), [...(two.putOut || [])].sort());
  assert.equal(putTogether(one, a), one, 'nothing left to write');
  assert.equal(putTogether(one, b), one);
  return one;
}

test('two removals on two devices at one key: both stand, and both are still to be done', () => {
  const g = both(out(base, X, 200), out(base, Y, 201));
  assert.deepEqual(Object.keys(g.barred).sort(), [idOf(X), idOf(Y)]);
  assert.deepEqual(g.putOut.sort(), [X, Y]);
});

test('a removal asked for here while the other device moved the group without knowing of it is still to be done; one it knows of is not', () => {
  assert.deepEqual(both(moved(base), out(base, X, 200)).putOut, [X]);
  assert.deepEqual(both(moved(out(base, X, 200)), out(base, X, 200)).putOut, []);
});

test('somebody let in again is not put out by an older copy, nor let in by one when they were put out after it', () => {
  const removed = out(base, X, 200);
  const again = { ...removed, ...withBack(removed, X, 150) }; // a clock that is behind: said after it all the same
  assert.deepEqual(both(removed, again).barred, {});
  assert.deepEqual(both(removed, again).putOut, []);
  const third = out(again, X, 160);
  assert.ok(both(again, third).barred[idOf(X)]);
  assert.deepEqual(both(removed, third).putOut, [X]);
});

test('the link made last counts, the group joined last, and the host the id proves', () => {
  assert.equal(both(moved(base), { ...base, invite: 'new-link', inviteAt: 200 }).invite, 'new-link');
  assert.equal(putTogether(base, { ...base, joined: 300 }).joined, 300);
  const g = putTogether({ ...moved(base), host: pk('7') }, { ...base, r: 'proof' });
  assert.deepEqual([g.host, g.r, g.k], [base.host, 'proof', 'k2']);
});

test('people let in on two devices are both awaited, unless they have come or were put out', () => {
  const a = { ...base, let: [X], letAs: { [idOf(X)]: 'Xan' } };
  const b = { ...base, let: [Y], letAs: { [idOf(Y)]: 'Yve' } };
  assert.deepEqual(putTogether(a, b).let.sort(), [X, Y]);
  assert.deepEqual(putTogether(a, b, { isIn: (p) => p === Y }).let, [X]);
  assert.deepEqual(putTogether({ ...a, ...withBarred(a, Y, 200), putOut: [Y] }, b).let, [X]);
  assert.deepEqual(putTogether(moved(a), b).let, [X], 'from before the last key: they may have come and gone');
});

test('somebody let in on one device just before another moved the group is waited for, unless they had left', () => {
  const b = { ...base, let: [Y], letAs: { [idOf(Y)]: 'Yve' }, letAt: { [idOf(Y)]: 9_990 } };
  const front = { ...moved(base), movedAt: 10_000 };
  for (const out of [putTogether(front, b), putTogether(b, front)]) {
    assert.deepEqual(out.let, [Y]);
    assert.deepEqual(out.letAt, { [idOf(Y)]: 9_990 });
    assert.deepEqual(out.due, [Y], 'and handed the keys of where the group is now');
    assert.equal(putTogether(out, b), out, 'once');
  }
  assert.deepEqual(putTogether({ ...front, went: { [idOf(Y)]: 9_995 } }, b).let || [], [], 'the group moved because they had left');
  const come = { ...front, who: { at: front.at, in: [front.host, Y], h: 2, n: 2 } };
  assert.equal(putTogether(come, b), come, 'they have come since');
  assert.deepEqual(putTogether({ ...front, movedAt: 20_000 }, b).let || [], [], 'long before');
});

test('somebody let in again by a version that does not say when is in; a removal still to be done stands', () => {
  const phone = { ...base, ...withBarred(base, X, 100), putOut: [] };
  const laptop = { ...base, barred: {}, let: [X] };
  for (const out of [putTogether(phone, laptop), putTogether(laptop, phone)]) {
    assert.equal(out.barred[idOf(X)], undefined);
    assert.ok(out.back[idOf(X)] >= 100);
    assert.deepEqual(out.let, [X]);
  }
  const open = { ...phone, putOut: [X] };
  for (const out of [putTogether(open, laptop), putTogether(laptop, open)]) assert.ok(out.barred[idOf(X)]);
});

test('both devices moved the group at once, one of them without knowing of a removal: it stands, and is done once more', () => {
  const phone = { ...moved(base), ...withBarred(base, X, 100), putOut: [], movedAt: 200 };
  const laptop = { ...moved(base), barred: {}, let: [X], letAt: { [idOf(X)]: 150 }, movedAt: 200 };
  for (const out of [putTogether(phone, laptop), putTogether(laptop, phone)]) {
    assert.ok(out.barred[idOf(X)], 'still out');
    assert.deepEqual(out.putOut, [X], 'they were handed these keys: others are made');
    assert.deepEqual(out.let || [], []);
  }
});

test('somebody who had left when the group moved, and was let in again since on the other device, is waited for', () => {
  const front = { ...moved(base), movedAt: 1_000, went: { [idOf(Y)]: 998 }, let: [] };
  const invited = { ...base, let: [Y], letAt: { [idOf(Y)]: 1_005 } };
  for (const out of [putTogether(front, invited), putTogether(invited, front)]) {
    assert.deepEqual(out.let, [Y]);
    assert.deepEqual(out.due, [Y]);
  }
  const during = { ...invited, letAt: { [idOf(Y)]: 999 } };
  for (const out of [putTogether(front, during), putTogether(during, front)]) assert.deepEqual(out.let, [Y], 'after they left, before the other device had moved the group');
  const before = { ...invited, letAt: { [idOf(Y)]: 995 } };
  assert.deepEqual(putTogether(front, before).let || [], [], 'let in before they left');
});

test('somebody let in who has not been handed the keys yet is owed them in either copy, and nobody else is', () => {
  const phone = { ...base, let: [Y], letAt: { [idOf(Y)]: 150 }, due: [Y] };
  const laptop = { ...base, let: [], name: 'pinned meanwhile' };
  for (const out of [putTogether(laptop, phone), putTogether(phone, laptop)]) {
    assert.deepEqual([out.let, out.due, out.owe], [[Y], [Y], undefined]);
    assert.equal(putTogether(out, phone), out);
  }
  assert.deepEqual(putTogether(laptop, { ...phone, due: [] }).due || [], [], 'sent already');
  const sent = { ...phone, due: [] };
  assert.equal(putTogether(sent, phone), sent, 'nor once more by a copy from before');
});

test('who has gone is kept by the newest date, fifty of them, for an entry of any age', () => {
  assert.deepEqual(withWent(undefined, [[Y, 100]]), { [idOf(Y)]: 100 });
  assert.deepEqual(withWent({ [idOf(Y)]: 100 }, [[Y, 200]]), { [idOf(Y)]: 200 }, 'gone twice');
  assert.deepEqual(withWent({ [idOf(Y)]: 200 }, [[Y, 100]]), { [idOf(Y)]: 200 });
  const many = withWent({}, Array.from({ length: 70 }, (_, i) => [String(i).padStart(16, '0'), i + 1]));
  assert.ok(Object.keys(many).length === 50 && Math.min(...Object.values(many)) === 21, 'the last fifty');
});

test('of two keys made at once every device takes the same one; the list of people put out stays bounded', () => {
  const a = { ...moved(base), at: pk('3'), k: 'ka' };
  const b = { ...moved(base), at: pk('4'), k: 'kb' };
  assert.notEqual(ahead(a, b), ahead(b, a));
  assert.equal(both(a, b).k, 'ka');
  let g = base;
  for (let i = 0; i < MAX_BARRED + 20; i++) g = { ...g, ...withBarred(g, String(1000 + i).padEnd(64, '0'), 1000 + i) };
  assert.equal(Object.keys(g.barred).length, MAX_BARRED);
  assert.ok(g.barred[idOf(String(1000 + MAX_BARRED + 19).padEnd(64, '0'))], 'the newest are kept');
});

test('a copy that knows nothing more is left as it is', () => {
  const g = moved(out(base, X, 200));
  assert.equal(putTogether(g, base), g);
  assert.equal(putTogether(g, undefined), g);
  assert.equal(putTogether(g, structuredClone(g)), g);
});
