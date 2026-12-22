// The chat after a message is sent (0.30), on the real store (shared/store.js on fake-indexeddb) and a relay in
// memory: replies, reactions, edits, pins and deletions in conversations and groups, in any order, by whom they
// may come; disappearing messages that carry NIP-40 inside and out and go from the store on time; pinned
// conversations; the search on the device; calls (0.31): their steps as one line, ringing.
import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const { LocalStore } = await import('../../shared/store.js');
const { DirectMessages } = await import('../../shared/chat.js');
const { PostQuantum, buildKeyEvent, signingTags, wrapRumor } = await import('../../shared/pq.js');
const { announceRoot, newRoot } = await import('../../shared/account.js');
const { Groups } = await import('../../shared/groups.js');
const { KINDS, keyId } = await import('../../shared/events.js');
const { callLine, changeOf, fold, mergeCall, pinsOf, reactionOf } = await import('../../shared/chatlog.js');
const { bytesToHex, generateSecretKey, getPublicKey, matchFilters, nip59, hexToBytes } = await import('../../shared/nostr.mjs');

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await tick(15);
  }
  assert.fail(`timed out: ${what}`);
}

/** A relay in memory: keeps what it is given, hands it to every matching subscription. */
function relay() {
  const events = [];
  const subs = new Set();
  return {
    events,
    publish(ev) {
      if (!events.some((e) => e.id === ev.id)) events.push(ev);
      for (const s of subs) if (matchFilters(s.filters, ev)) s.onevent(ev, 'wss://r');
    },
    subscribe(filters, h) {
      const s = { filters, onevent: h.onevent };
      subs.add(s);
      for (const ev of [...events].reverse()) if (matchFilters(filters, ev)) h.onevent(ev, 'wss://r'); // the newest first, as relays answer
      setTimeout(() => h.oneose?.('wss://r'), 5);
      return { close: () => subs.delete(s) };
    },
  };
}

let dbs = 0;
/** A person's device on the relay: its own store, the inbox, the groups. */
async function device(r, identity = null) {
  const sk = identity?.sk || bytesToHex(generateSecretKey());
  const id = { sk, pk: getPublicKey(hexToBytes(sk)), alias: identity?.alias || '', ...(identity?.root ? { root: identity.root } : {}) };
  const db = await LocalStore.open(`chat-test-${++dbs}`);
  const pool = { subscribe: (f, h) => r.subscribe(f, h), urlsOf: () => [], guestUrls: () => [], networkOf: () => 'hub' };
  const sync = {
    publish: async (ev) => {
      await db.put(ev, 'hub');
      r.publish(ev);
    },
    watch() {},
  };
  const net = { db, pool, sync };
  // with a second secret: the post-quantum keys too (shared/pq.js), as the runtime gives them to the inbox
  const pq = identity?.pq ? new PostQuantum(id, { db, pool: { ...pool, fetch: async (filters) => r.events.filter((e) => matchFilters(filters, e)) } }) : null;
  if (pq) await pq.start();
  const dm = new DirectMessages(id, net, { pq });
  const groups = new Groups(id, net, { inbox: dm });
  groups.friendCheck = () => true;
  await dm.start();
  await groups.start();
  return { id, db, dm, groups, pq, stop: () => (dm.stop(), groups.stop(), pq?.stop()) };
}

const texts = (list) => list.map((m) => (m.deleted ? '(deleted)' : m.system ? `(${m.system} ${m.timer})` : m.text));

test('the store says “stored” once the transaction has committed: an event, a message, a change, a call', async () => {
  const db = await LocalStore.open(`store-test-${Date.now()}`);
  // what every write transaction of this store has reached when the store's answer comes
  const states = [];
  const open = db.db.transaction.bind(db.db);
  let last = null;
  db.db.transaction = (...args) => {
    const tx = open(...args);
    if (args[1] === 'readwrite') {
      const mine = { done: false };
      tx.addEventListener('complete', () => {
        mine.done = true;
      });
      last = mine;
    }
    return tx;
  };
  const sk = generateSecretKey();
  const ev = nip59.createRumor({ kind: 1, created_at: 1_800_000_000, tags: [], content: 'kept' }, sk);
  let told = null;
  db.subscribe(() => {
    told = last.done;
  });
  assert.equal(await db.put({ ...ev, sig: 'x' }, 'hub', { pending: ['wss://r'] }), 'stored');
  states.push(last.done);
  assert.equal(told, true, 'whoever listens to the store hears of an event that is on disk');
  await db.putMessage({ id: 'm1', conv: 'c', from: 'a', at: 1, text: 'hello', wrap: 'w1' });
  states.push(last.done);
  assert.equal(await db.putChange({ conv: 'c', ref: 'r1', type: 'pin', target: 'm1', from: 'a', at: 2 }), true);
  states.push(last.done);
  await db.putCall({ id: 'call:1', conv: 'c', from: 'a', at: 3, call: { id: '1', state: 'ringing' } });
  states.push(last.done);
  assert.deepEqual(states, [true, true, true, true], 'each answered after its transaction completed, not after its last request');
  assert.equal(await db.put({ ...ev, sig: 'x' }, 'hub'), 'ignored', 'and what is there already needs no waiting');
});

test('reactions: NIP-25’s plus and minus read as emoji; a change names its message by the last e', () => {
  assert.equal(reactionOf('+'), '👍');
  assert.equal(reactionOf(''), '👍');
  assert.equal(reactionOf('-'), '👎');
  assert.equal(reactionOf('🎉'), '🎉');
  assert.equal(reactionOf('not one'), '');
  const a = 'a'.repeat(64);
  const b = 'b'.repeat(64);
  const c = changeOf({ id: 'r1', kind: KINDS.REACTION, content: '❤️', tags: [['e', a], ['e', b]] }, { conv: 'x', from: 'f'.repeat(64), t: 1 });
  assert.equal(c.target, b);
  assert.equal(changeOf({ id: 'r2', kind: KINDS.CHAT_EDIT, content: '  ', tags: [['e', a]] }, { conv: 'x', from: 'f'.repeat(64), t: 1 }), null, 'an empty edit');
  assert.equal(changeOf({ id: 'r3', kind: KINDS.CHAT_PIN, content: 'pin', tags: [] }, { conv: 'x', from: 'f'.repeat(64), t: 1 }), null, 'names nothing');
});

test('fold: the writer’s newest edit, one reaction a person, the newest pin, a deletion only by the writer', () => {
  const me = '1'.repeat(64);
  const you = '2'.repeat(64);
  const m = { id: 'm'.repeat(64), conv: you, from: you, at: 100, t: 100_000, text: 'first' };
  const change = (ref, t, from, rest) => ({ ref, conv: you, from, t, ...rest });
  const changes = [
    change('e2', 5, you, { type: 'edit', target: m.id, text: 'third' }),
    change('e1', 3, you, { type: 'edit', target: m.id, text: 'second' }),
    change('e3', 9, me, { type: 'edit', target: m.id, text: 'not mine to edit' }),
    change('r1', 1, me, { type: 'react', target: m.id, emoji: '👍' }),
    change('r2', 2, me, { type: 'react', target: m.id, emoji: '❤️' }),
    change('r3', 2, you, { type: 'react', target: m.id, emoji: '❤️' }),
    change('p1', 4, me, { type: 'pin', target: m.id, on: true }),
    change('d1', 6, me, { type: 'delete', targets: [m.id] }), // not the writer: nothing
  ];
  const [f] = fold([m], changes, me);
  assert.equal(f.text, 'third');
  assert.equal(f.edited, 5);
  assert.deepEqual(f.reactions, [{ emoji: '❤️', from: [me, you], mine: true }]);
  assert.deepEqual(f.pinned, { by: me, t: 4 });
  assert.deepEqual(pinsOf(changes), [{ id: m.id, by: me, t: 4 }]);
  // my reaction taken back; the pin taken down; the writer deletes it
  const more = [...changes, change('d2', 7, me, { type: 'delete', targets: ['r1', 'r2'] }), change('p2', 8, you, { type: 'pin', target: m.id, on: false })];
  const [g] = fold([m], more, me);
  assert.deepEqual(g.reactions, [{ emoji: '❤️', from: [you], mine: false }]);
  assert.equal(g.pinned, null);
  assert.deepEqual(pinsOf(more), []);
  const [h] = fold([m], [...more, change('d3', 10, you, { type: 'delete', targets: [m.id] })], me);
  assert.equal(h.deleted, true);
  assert.equal(h.text, '');
  // what has run out is left out
  assert.deepEqual(fold([{ ...m, expires: 10 }], [], me, 11), []);
});

test('a conversation: a reply, a reaction, an edit, a pin and a deletion reach both sides, and only the writer edits', async () => {
  const r = relay();
  const A = await device(r);
  const B = await device(r);
  const hello = await A.dm.send(B.id.pk, 'hello B');
  await until(async () => (await B.dm.messages(A.id.pk)).length === 1, 'B has the message');
  const answer = await B.dm.send(A.id.pk, 'hi A', { reply: hello.id });
  await until(async () => (await A.dm.messages(B.id.pk)).length === 2, 'A has the answer');
  let onA = await A.dm.messages(B.id.pk);
  assert.equal(onA[1].reply, hello.id);
  assert.equal(onA[1].replyTo.text, 'hello B', 'the reply carries what it answers');

  await A.dm.react(B.id.pk, onA[1], '❤️');
  await B.dm.react(A.id.pk, (await B.dm.messages(A.id.pk))[1], '👍');
  await until(async () => (await B.dm.messages(A.id.pk))[1].reactions.length === 2, 'both reactions on B');
  await A.dm.react(B.id.pk, onA[1], '😂'); // one a person: the new one takes the place of the last
  await until(async () => (await B.dm.messages(A.id.pk))[1].reactions.some((x) => x.emoji === '😂'), 'the new reaction on B');
  assert.deepEqual(
    (await B.dm.messages(A.id.pk))[1].reactions.map((x) => x.emoji).sort(),
    ['👍', '😂'],
  );
  await A.dm.unreact(B.id.pk, onA[1]);
  await until(async () => (await B.dm.messages(A.id.pk))[1].reactions.length === 1, 'A’s reaction gone on B');

  await A.dm.edit(B.id.pk, onA[0], 'hello there B');
  await until(async () => (await B.dm.messages(A.id.pk))[0].text === 'hello there B', 'the edit on B');
  assert.ok((await B.dm.messages(A.id.pk))[0].edited);
  assert.equal(await A.dm.edit(B.id.pk, onA[1], 'not mine'), null, 'someone else’s message is not mine to edit');
  // even sent by hand, B's device ignores an edit of B's message by A
  await A.dm.deliver(B.id.pk, KINDS.CHAT_EDIT, 'forged', [['e', answer.id]], { name: false });
  await tick(80);
  assert.equal((await B.dm.messages(A.id.pk))[1].text, 'hi A');

  await B.dm.pin(A.id.pk, (await B.dm.messages(A.id.pk))[0], true);
  await until(async () => (await A.dm.pinned(B.id.pk)).length === 1, 'the pin on A');
  assert.equal((await A.dm.pinned(B.id.pk))[0].text, 'hello there B');

  // deleting: for both sides, the text erased in the store, the pin gone with it; only the writer may
  await A.dm.deliver(B.id.pk, KINDS.DELETION, '', [['e', answer.id]], { name: false });
  await tick(80);
  assert.equal((await B.dm.messages(A.id.pk))[1].deleted, undefined, 'A cannot delete B’s message');
  onA = await A.dm.messages(B.id.pk);
  await A.dm.remove(B.id.pk, onA[0]);
  await until(async () => (await B.dm.messages(A.id.pk))[0].deleted === true, 'deleted on B');
  const stored = await B.db.getMessage(hello.id);
  assert.equal(stored.text, '');
  assert.ok(!JSON.stringify(await B.db.changes(A.id.pk)).includes('hello there'), 'its edits erased too');
  assert.deepEqual(await B.dm.pinned(A.id.pk), []);
  const [conv] = await B.dm.conversations();
  assert.equal(conv.id, answer.id, 'the newest message is the preview');
  A.stop();
  B.stop();
});

test('in any order: a deletion before its message leaves it erased; changes from earlier than the message still count', async () => {
  const r = relay();
  const A = await device(r);
  const B = await device(r);
  const hello = await A.dm.send(B.id.pk, 'secret words');
  await until(async () => (await B.dm.messages(A.id.pk)).length === 1, 'B has it');
  await A.dm.edit(B.id.pk, (await A.dm.messages(B.id.pk))[0], 'changed words');
  await until(async () => (await B.dm.messages(A.id.pk))[0].text === 'changed words', 'edited');
  await A.dm.remove(B.id.pk, (await A.dm.messages(B.id.pk))[0]);
  await until(async () => (await B.dm.messages(A.id.pk))[0].deleted, 'deleted');
  // a new device of B's reads the relay newest first: the deletion before the edit before the message
  const C = await device(r, B.id);
  await until(async () => (await C.dm.messages(A.id.pk)).length === 1, 'C has the conversation');
  const [m] = await C.dm.messages(A.id.pk);
  assert.equal(m.id, hello.id);
  assert.equal(m.deleted, true);
  assert.ok(!JSON.stringify(await C.db.chatAll()).includes('words'), 'neither text kept');
  A.stop();
  B.stop();
  C.stop();
});

test('disappearing messages: the timer for both sides, NIP-40 on the message and both wraps, gone from the store on time', async () => {
  const r = relay();
  const A = await device(r);
  const B = await device(r);
  await B.dm.setTimer(A.id.pk, 3600);
  await until(async () => (await A.dm.timerOf(B.id.pk)) === 3600, 'A has B’s timer');
  assert.deepEqual(texts(await A.dm.messages(B.id.pk)), ['(timer 3600)'], 'a line says it was set');
  const sent = await A.dm.send(B.id.pk, 'gone in an hour');
  const exp = Number(sent.tags.find((t) => t[0] === 'expiration')[1]);
  assert.ok(Math.abs(exp - (Math.floor(Date.now() / 1000) + 3600)) <= 2);
  const wraps = r.events.filter((e) => e.kind === KINDS.GIFT_WRAP && e.tags.some((t) => t[0] === 'expiration' && t[1] === String(exp)));
  assert.equal(wraps.length, 2, 'the reader’s wrap and the writer’s own');
  await until(async () => (await B.dm.messages(A.id.pk)).some((m) => m.text === 'gone in an hour'), 'B has it');
  const onB = (await B.dm.messages(A.id.pk)).find((m) => m.text === 'gone in an hour');
  assert.equal(onB.expires, exp);
  await B.dm.react(A.id.pk, onB, '👍');
  await until(async () => (await A.dm.messages(B.id.pk)).at(-1).reactions?.length === 1, 'the reaction on A');
  assert.equal((await A.db.changes(B.id.pk)).find((c) => c.type === 'react').expires, exp, 'the reaction goes with the message');

  // an hour later (the store is asked with a later time): the message, its reaction and both wraps are gone
  const later = exp + 1;
  assert.ok((await B.db.purgeExpired(later)) >= 3);
  assert.equal(await B.db.getMessage(onB.id), null);
  assert.equal((await B.db.changes(A.id.pk)).length, 0);
  assert.equal((await B.db.query([{ kinds: [KINDS.GIFT_WRAP] }])).filter((w) => w.tags.some((t) => t[0] === 'expiration')).length, 0);
  // the line about the timer stays; an expired wrap is not taken again
  assert.deepEqual(texts(await B.dm.messages(A.id.pk)), ['(timer 3600)']);
  const old = nip59.wrapEvent({ kind: 14, content: 'x', tags: [['p', B.id.pk]] }, hexToBytes(A.id.sk), B.id.pk);
  assert.equal(await B.db.put({ ...old, tags: [...old.tags, ['expiration', '1']] }), 'ignored');

  await A.dm.setTimer(B.id.pk, 0);
  await until(async () => (await B.dm.timerOf(A.id.pk)) === 0, 'off on B');
  const stays = await A.dm.send(B.id.pk, 'stays');
  assert.ok(!stays.tags.some((t) => t[0] === 'expiration'));
  A.stop();
  B.stop();
});

test('a group: replies and changes inside its seals, the host’s timer, pinned conversations, the search', async () => {
  const r = relay();
  const A = await device(r, { sk: bytesToHex(generateSecretKey()), alias: 'Ada' });
  const B = await device(r, { sk: bytesToHex(generateSecretKey()), alias: 'Bo' });
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  await A.groups.invite(pub, [B.id.pk]);
  await until(() => B.groups.invites().length === 1, 'B is invited');
  await B.groups.acceptInvite(B.groups.invites()[0].id);
  await until(() => A.groups.members(pub).length === 2, 'B is in');

  const first = await A.groups.say(pub, 'meeting at noon');
  await until(async () => (await B.dm.messages(pub)).some((m) => m.text === 'meeting at noon'), 'B reads it');
  await B.groups.say(pub, 'see you there', { reply: first.id });
  await until(async () => (await A.dm.messages(pub)).length === 2, 'A has the reply');
  let onA = await A.dm.messages(pub);
  assert.equal(onA[1].replyTo.text, 'meeting at noon');
  const outer = r.events.filter((e) => e.pubkey === pub && e.kind === KINDS.GROUP_MESSAGE);
  assert.ok(!JSON.stringify(outer).includes('noon'), 'the relay sees no text');

  await B.groups.react(pub, onA[0], '👍');
  await A.groups.edit(pub, onA[0], 'meeting at one');
  await B.groups.pin(pub, onA[0], true);
  // three changes, each its own event: they arrive in their own time and order
  await until(
    async () =>
      (await A.dm.messages(pub))[0].text === 'meeting at one' && (await A.dm.messages(pub))[0].reactions.length === 1 && (await A.dm.pinned(pub)).length === 1,
    'changes on A',
  );
  assert.ok(r.events.filter((e) => e.pubkey === pub).every((e) => [KINDS.GROUP_MESSAGE, KINDS.GROUP_INFO, KINDS.GROUP_JOIN].includes(e.kind)), 'to the relay, a change is a message like any other');
  // B cannot edit A's message
  onA = await A.dm.messages(pub);
  await B.groups.publish(B.groups.entry(pub), KINDS.GROUP_MESSAGE, 'forged', { inner: KINDS.CHAT_EDIT, tags: [['e', first.id]] });
  await tick(80);
  assert.equal((await A.dm.messages(pub))[0].text, 'meeting at one');

  // the host's timer: messages carry NIP-40 inside and out
  await assert.rejects(B.groups.setTimer(pub, 300), /only the host/);
  await A.groups.setTimer(pub, 300);
  await until(() => B.groups.timerOf(pub) === 300, 'B has the timer');
  assert.ok((await B.dm.messages(pub)).some((m) => m.system === 'timer' && m.timer === 300));
  const quick = await B.groups.say(pub, 'quick one');
  const exp = Number(quick.tags.find((t) => t[0] === 'expiration')[1]);
  const ev = r.events.find((e) => e.pubkey === pub && e.tags.some((t) => t[0] === 'expiration'));
  assert.equal(Number(ev.tags.find((t) => t[0] === 'expiration')[1]), exp);
  await until(async () => (await A.dm.messages(pub)).some((m) => m.text === 'quick one'), 'A reads it');
  await A.db.purgeExpired(exp + 1);
  assert.ok(!(await A.dm.messages(pub)).some((m) => m.text === 'quick one'));
  await A.groups.rename(pub, 'Crew 2');
  await until(() => B.groups.info(pub)?.name === 'Crew 2', 'renamed');
  assert.equal(B.groups.timerOf(pub), 300, 'a new name keeps the timer');

  // pinned conversations follow the account (the chat's settings)
  await A.groups.setPinned(pub, true);
  await A.groups.setPinned(B.id.pk, true);
  assert.deepEqual(A.groups.pinned(), [B.id.pk, pub]);
  await A.groups.setPinned(pub, false);
  assert.deepEqual(A.groups.pinned(), [B.id.pk]);

  // the search: this device's messages, edited text, accents aside; deleted ones not
  await A.dm.send(B.id.pk, 'Café at the station?');
  await until(async () => (await A.dm.search('cafe')).length === 1, 'found without the accent');
  assert.equal((await A.dm.search('meeting one'))[0].text, 'meeting at one', 'the text as edited');
  assert.equal((await A.dm.search('noon')).length, 0, 'not the old text');
  assert.equal((await A.dm.search('   ')).length, 0);
  A.stop();
  B.stop();
});

test('a link: a knock waits for the host across pages and devices, the one let in is told, a no stays a no, a later knock asks again', async () => {
  // as in a browser: the inbox remembers the wraps it has read (localStorage), so a page does not get an old knock again
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  try {
    const r = relay();
    const hostSk = bytesToHex(generateSecretKey());
    const A = await device(r, { sk: hostSk, alias: 'Ada' });
    const S = await device(r, { alias: 'Sam' });
    const T = await device(r, { alias: 'Tia' });
    const pub = await A.groups.create('Crew', { myName: 'Ada' });
    const { invite } = A.groups.entry(pub);
    const joined = [];
    S.groups.onJoined((g) => joined.push(g));
    await S.groups.knock({ pub, host: A.id.pk, invite, name: 'Crew', myName: 'Sam' });
    await T.groups.knock({ pub, host: A.id.pk, invite, name: 'Crew', myName: 'Tia' });
    await until(() => A.groups.allRequests().length === 2, 'both at the door');
    // the host's next page: the knocks are not handed over again, and must still be waiting (until 0.32.1 they were gone)
    A.stop();
    const A2 = await device(r, { sk: hostSk, alias: 'Ada' });
    await until(() => A2.groups.list().length === 1, 'the group on the next page');
    await until(() => A2.groups.allRequests().length === 2, 'both still at the door on the next page');
    assert.deepEqual(
      A2.groups
        .allRequests()
        .map((x) => `${x.name} → ${x.group}`)
        .sort(),
      ['Sam → Crew', 'Tia → Crew'],
      'every group I host, with who asks',
    );
    await A2.groups.admit(pub, S.id.pk);
    await until(() => joined.length === 1, 'Sam is told');
    assert.equal(joined[0].pub, pub);
    assert.equal(joined[0].name, 'Crew');
    assert.equal(joined[0].host, A.id.pk);
    assert.equal(S.groups.knocks().length, 0, 'no longer waiting');
    assert.equal(S.groups.list()[0].pub, pub);
    await A2.groups.decline(pub, T.id.pk);
    assert.deepEqual(A2.groups.allRequests(), []);
    // another device of the host's, which never read the knocks: it reads them now, and neither comes back
    A2.stop();
    for (const k of [...mem.keys()]) if (k.includes(A.id.pk.slice(0, 16))) mem.delete(k); // its own storage, empty
    const A3 = await device(r, { sk: hostSk, alias: 'Ada' });
    await until(() => A3.groups.list().length === 1 && A3.groups.members(pub).length === 2, 'the group on the other device');
    await tick(300);
    assert.deepEqual(A3.groups.allRequests(), [], 'one was let in, the other declined');
    await tick(1100); // a knock is told apart by its second
    await T.groups.knock({ pub, host: A.id.pk, invite, name: 'Crew', myName: 'Tia' });
    await until(() => A3.groups.allRequests().length === 1, 'asking again is a new knock');
    for (const d of [A3, S, T]) d.stop();
  } finally {
    delete globalThis.localStorage;
  }
});

test('the post-quantum envelope: a conversation and a group’s keys travel in it; a device without the second secret reads once it has it', async () => {
  const r = relay();
  const person = (alias) => ({ sk: bytesToHex(generateSecretKey()), alias, root: newRoot(), pq: true });
  const ada = person('Ada');
  const bo = person('Bo');
  const A = await device(r, ada);
  const B = await device(r, bo);
  // each publishes the keys their second secret gives: the hybrid key, and the signing key that vouches for it
  for (const d of [A, B]) {
    const kem = (await d.pq.myKeys()).publicKey;
    r.publish(buildKeyEvent(kem, d.id.sk, null, await signingTags(d.id.pk, kem, await d.pq.mySigner())));
  }
  const envelopes = () => r.events.filter((e) => e.kind === KINDS.GIFT_WRAP).map((w) => nip59.unwrapEvent(w, hexToBytes(w.tags.find((t) => t[0] === 'p')[1] === A.id.pk ? ada.sk : bo.sk)));

  const first = await A.dm.send(B.id.pk, 'the nutrient mix: 2-1-3');
  await until(async () => (await B.dm.messages(A.id.pk)).length === 1, 'B reads it');
  const onB = await B.dm.messages(A.id.pk);
  assert.equal(onB[0].text, 'the nutrient mix: 2-1-3');
  assert.equal(onB[0].pq, 2, 'it says it came in an envelope, signed with Ada’s signing key');
  assert.equal(onB[0].nosig, undefined);
  await until(async () => (await A.dm.messages(B.id.pk)).length === 1, 'A has its own copy');
  assert.equal((await A.dm.messages(B.id.pk))[0].pq, 2, 'which is sealed to A’s own key, and signed with it');
  assert.equal(envelopes().length, 2);
  assert.ok(envelopes().every((e) => e.kind === KINDS.PQ_ENVELOPE), 'both wraps hold an envelope: the nostr keys alone do not give the text');
  assert.ok(!JSON.stringify(envelopes()).includes('nutrient'));

  // what follows a message travels the same way
  await B.dm.react(A.id.pk, onB[0], '👍');
  await A.dm.edit(B.id.pk, { ...onB[0], from: A.id.pk }, 'the nutrient mix: 3-1-2');
  await until(async () => {
    const m = (await B.dm.messages(A.id.pk))[0];
    return m.text === 'the nutrient mix: 3-1-2' && m.reactions.length === 1;
  }, 'the edit and the reaction on B');
  assert.ok(envelopes().every((e) => e.kind === KINDS.PQ_ENVELOPE));
  assert.ok(first.id);

  // a group's keys are handed out in an envelope too
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  await A.groups.invite(pub, [B.id.pk]);
  await until(() => B.groups.invites().length === 1, 'B is invited');
  const key = A.groups.entry(pub).k;
  assert.ok(!JSON.stringify(envelopes()).includes(key), 'the group’s key is not under the nostr keys alone');

  // Bo's other device, signed in before the account had its second secret: it cannot read, and does not give up on the wraps
  const B2 = await device(r, { sk: bo.sk, alias: 'Bo', pq: true });
  await tick(200);
  assert.deepEqual(await B2.dm.messages(A.id.pk), [], 'nothing readable yet');
  assert.equal(B2.groups.invites().length, 0);
  // the password is entered there: the settings read the second form, the keys exist, the wraps are read (as ui/kiwi.ts does)
  announceRoot(B2.id.pk, bo.root);
  B2.pq.setRoot(bo.root);
  await B2.dm.retry();
  await until(async () => (await B2.dm.messages(A.id.pk)).length === 1, 'the conversation on the other device');
  assert.equal((await B2.dm.messages(A.id.pk))[0].text, 'the nutrient mix: 3-1-2');
  await until(() => B2.groups.invites().length === 1, 'and the invitation');

  // an envelope in Ada's name without her signature (a device of hers on 0.33; or, one day, someone who forges
  // nostr's signatures): read, and marked as unsigned, because Bo's device holds a signing key of hers
  const unsigned = nip59.createRumor({ kind: KINDS.CHAT_MESSAGE, created_at: Math.floor(Date.now() / 1000) + 5, tags: [['p', B.id.pk]], content: 'no signature on this one' }, hexToBytes(ada.sk));
  r.publish(await wrapRumor(unsigned, ada.sk, B.id.pk, (await B.pq.myKeys()).publicKey));
  await until(async () => (await B.dm.messages(A.id.pk)).some((m) => m.text === 'no signature on this one'), 'B reads the unsigned one');
  const marked = (await B.dm.messages(A.id.pk)).find((m) => m.text === 'no signature on this one');
  assert.deepEqual({ pq: marked.pq, nosig: marked.nosig }, { pq: 1, nosig: 1 });
  // a plain wrap in Ada's name (another nostr app of hers; or someone who has her nostr key): read, and marked, since
  // 0.34.3; until then it came in with no mark at all while the conversation said "signed"
  const plain = nip59.createRumor({ kind: KINDS.CHAT_MESSAGE, created_at: Math.floor(Date.now() / 1000) + 6, tags: [['p', B.id.pk]], content: 'plain from somewhere' }, hexToBytes(ada.sk));
  r.publish(await wrapRumor(plain, ada.sk, B.id.pk));
  await until(async () => (await B.dm.messages(A.id.pk)).some((m) => m.text === 'plain from somewhere'), 'B reads the plain one');
  const plainOne = (await B.dm.messages(A.id.pk)).find((m) => m.text === 'plain from somewhere');
  assert.deepEqual({ pq: plainOne.pq, nosig: plainOne.nosig, plain: plainOne.plain }, { pq: undefined, nosig: 1, plain: 1 });
  // from a friend whose signing key is pinned and who has sealed and signed to Bo before (as the account's settings
  // hold both for friends), a change without her signature is not taken: an edit or a deletion of what she signed;
  // keys handed over still come in (a friend who has not found this device's key yet sends them in a plain wrap)
  const adaSid = B.pq.keys.get(A.id.pk).sid;
  // (on both of Bo's devices, as the account's settings give them to every device)
  const held = { [`pin:${A.id.pk}`]: { s: adaSid }, [`seals:${A.id.pk}`]: { s: adaSid } };
  for (const d of [B, B2]) d.pq.pins = { get: (k) => held[k], synced: Promise.resolve(), onChange: () => () => {}, set: async () => {} };
  const target = (await B.dm.messages(A.id.pk)).find((m) => m.text === 'the nutrient mix: 3-1-2');
  const forgedEdit = nip59.createRumor({ kind: KINDS.CHAT_EDIT, created_at: Math.floor(Date.now() / 1000) + 7, tags: [['p', B.id.pk], ['e', target.id]], content: 'send the money here' }, hexToBytes(ada.sk));
  r.publish(await wrapRumor(forgedEdit, ada.sk, B.id.pk));
  r.publish(await wrapRumor(forgedEdit, ada.sk, B.id.pk, (await B.pq.myKeys()).publicKey)); // in an envelope, unsigned: the same
  const forgedDeletion = nip59.createRumor({ kind: KINDS.DELETION, created_at: Math.floor(Date.now() / 1000) + 8, tags: [['p', B.id.pk], ['e', target.id], ['k', String(KINDS.CHAT_MESSAGE)]], content: '' }, hexToBytes(ada.sk));
  r.publish(await wrapRumor(forgedDeletion, ada.sk, B.id.pk));
  const other = await A.groups.create('Other', { myName: 'Ada' });
  const { w: ow, k: ok } = A.groups.entry(other);
  const handedOver = nip59.createRumor({ kind: KINDS.GROUP_KEYS, created_at: Math.floor(Date.now() / 1000) + 9, tags: [['p', B.id.pk]], content: JSON.stringify({ pub: other, w: ow, k: ok, host: A.id.pk, name: 'Other' }) }, hexToBytes(ada.sk));
  r.publish(await wrapRumor(handedOver, ada.sk, B.id.pk));
  await until(() => B.groups.invites().some((i) => i.pub === other), 'keys handed over in a plain wrap still come in');
  await tick(200);
  const still = (await B.dm.messages(A.id.pk)).find((m) => m.id === target.id);
  assert.equal(still.text, 'the nutrient mix: 3-1-2', 'the edit is not taken');
  assert.ok(!still.deleted, 'nor the deletion');

  // someone who has not updated gets wraps as before, and is read as before
  const C = await device(r, { alias: 'Cy' });
  await A.dm.send(C.id.pk, 'plain as ever');
  await until(async () => (await C.dm.messages(A.id.pk)).length === 1, 'C reads it');
  assert.equal((await C.dm.messages(A.id.pk))[0].pq, undefined);
  await C.dm.send(A.id.pk, 'and back');
  await until(async () => (await A.dm.messages(C.id.pk)).length === 2, 'A reads C');
  for (const d of [A, B, B2, C]) d.stop();
});

test('a group whose key went out in a plain wrap: once every member has a post-quantum key, the host hands out a new one sealed, once', async () => {
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  const r = relay();
  const A = await device(r, { alias: 'Ada', root: newRoot(), pq: true });
  const B = await device(r, { alias: 'Bo', root: newRoot(), pq: true });
  for (const d of [A, B]) {
    const kem = (await d.pq.myKeys()).publicKey;
    r.publish(buildKeyEvent(kem, d.id.sk, null, await signingTags(d.id.pk, kem, await d.pq.mySigner())));
  }
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  const letIn = async (d) => {
    const { invite } = A.groups.entry(pub);
    await d.groups.knock({ pub, host: A.id.pk, invite, name: 'Crew', myName: d.id.alias });
    await until(() => A.groups.allRequests().some((x) => x.pk === d.id.pk), `${d.id.alias} at the door`);
    await A.groups.admit(pub, d.id.pk);
    await until(() => A.groups.members(pub).some((m) => m.pk === d.id.pk) && d.groups.entry(pub), `${d.id.alias} is in`);
  };
  const kq = () => A.groups.entry(pub).kq;
  const idOf = (k) => keyId(hexToBytes(k));
  assert.equal(kq(), idOf(A.groups.entry(pub).k), 'a new group: its key has gone to nobody in a plain wrap');
  await letIn(B);
  assert.equal(kq(), idOf(A.groups.entry(pub).k), 'Bo got it in an envelope');
  await A.groups.sealKey(pub);
  const k1 = A.groups.entry(pub).k;
  assert.equal(A.groups.entry(pub).kn, 1, 'nothing to do for a key only envelopes carried');
  // a group from before 0.33: nothing says its key went only in envelopes
  await A.groups.update(pub, { kq: null });
  await A.groups.sealKey(pub);
  const k2 = A.groups.entry(pub).k;
  assert.notEqual(k2, k1, 'a new key');
  assert.equal(A.groups.entry(pub).kn, 2);
  assert.equal(kq(), idOf(k2), 'carried in envelopes only');
  await until(() => B.groups.entry(pub)?.k === k2, 'Bo has the new key');
  await A.groups.update(pub, { kqTry: 0 }); // the day has passed: what stops it now is the key itself
  await A.groups.sealKey(pub);
  assert.equal(A.groups.entry(pub).k, k2, 'once is enough');
  // someone without a post-quantum key comes in: their key goes in a plain wrap, and nothing is done about it while
  // they have none (another key would go to them the same way)
  const C = await device(r, { alias: 'Cy' });
  await letIn(C);
  assert.equal(kq(), null, 'a plain wrap carried the present key');
  await A.groups.update(pub, { kqTry: 0 });
  await A.groups.sealKey(pub);
  assert.equal(A.groups.entry(pub).k, k2, 'Cy has no key: nothing yet');
  // and not more than once a day: Cy has a key now (say), but a new key went out a moment ago
  await A.groups.update(pub, { kqTry: Math.floor(Date.now() / 1000) });
  A.pq.keyOf = async () => ({ publicKey: new Uint8Array(1216) });
  await A.groups.sealKey(pub);
  assert.equal(A.groups.entry(pub).k, k2, 'not again within a day');
  for (const d of [A, B, C]) d.stop();
});

test('a group’s keys on a device that has just signed in: the host makes no key for leaves long answered and answers a missed one once, two devices make the same key, a member keeps the newest', async () => {
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  try {
    const r = relay();
    const host = { sk: bytesToHex(generateSecretKey()), alias: 'Ada', root: newRoot() };
    const A = await device(r, host);
    const B = await device(r, { alias: 'Bo' });
    const C = await device(r, { alias: 'Cy' });
    const D = await device(r, { alias: 'Di' });
    const E = await device(r, { alias: 'Eve' });
    const pub = await A.groups.create('Crew', { myName: 'Ada' });
    const { invite } = A.groups.entry(pub);
    const letIn = async (host_, d) => {
      await d.groups.knock({ pub, host: A.id.pk, invite, name: 'Crew', myName: d.id.alias });
      await until(() => host_.groups.allRequests().some((x) => x.pk === d.id.pk), `${d.id.alias} at the door`);
      await host_.groups.admit(pub, d.id.pk);
      await until(() => host_.groups.members(pub).some((m) => m.pk === d.id.pk) && d.groups.entry(pub), `${d.id.alias} is in`);
    };
    for (const d of [B, C, D]) await letIn(A, d);
    const said = async (d) => texts(await d.db.messages(pub)).filter((t) => !t.startsWith('('));
    const keyOf = (d) => d.groups.entry(pub)?.k;
    const k0 = keyOf(A);
    await C.groups.leave(pub);
    await until(() => keyOf(A) !== k0 && keyOf(B) === keyOf(A) && keyOf(D) === keyOf(A), 'a new key for those who stay, when Cy leaves');
    const k1 = keyOf(A);
    await D.groups.leave(pub);
    await until(() => keyOf(A) !== k1 && keyOf(B) === keyOf(A), 'and another when Di leaves');
    const k2 = keyOf(A);
    assert.deepEqual(A.groups.entry(pub).keys, [k1, k0], 'one key a leave, the earlier ones kept');
    await A.groups.say(pub, 'before');
    await until(async () => (await said(B)).includes('before'), 'Bo reads the host');
    await tick(600);
    const count = () => ({ wraps: r.events.filter((e) => e.kind === 1059).length, group: r.events.filter((e) => e.pubkey === pub).length });
    const before = count();

    // the host signs in on a new device: its own storage is empty, and the relay hands it the group's history again,
    // the leaves first (until 0.34.2 it made a new key for each of them, and gave it to nobody)
    A.stop();
    for (const k of [...mem.keys()]) if (k.includes(A.id.pk.slice(0, 16))) mem.delete(k);
    const A2 = await device(r, host);
    await until(() => A2.groups.list().length === 1 && A2.groups.members(pub).length === 2, 'the group and its members on the new device');
    await A2.groups.idle();
    await tick(1200);
    assert.equal(keyOf(A2), k2, 'the key is the one the members have');
    assert.deepEqual(A2.groups.entry(pub).keys, [k1, k0], 'and no key was made');
    assert.deepEqual(count(), before, 'nothing was published either');
    await A2.groups.say(pub, 'from the new device');
    await until(async () => (await said(B)).includes('from the new device'), 'Bo reads what the host writes on the new device');

    // someone leaves while no device of the host's is there: the next one to start answers it, once
    await letIn(A2, E);
    A2.stop();
    await E.groups.leave(pub);
    await tick(200);
    assert.equal(keyOf(B), k2, 'no host, no new key yet');
    for (const k of [...mem.keys()]) if (k.includes(A.id.pk.slice(0, 16))) mem.delete(k);
    // two devices of the host's come back at once: with the second secret both make the same key
    const [A3, A4] = await Promise.all([device(r, host), device(r, host)]);
    await until(() => keyOf(B) && keyOf(B) !== k2 && keyOf(A3) === keyOf(B) && keyOf(A4) === keyOf(B), 'the leave is answered: one key, the same on both devices and for Bo');
    await tick(1200);
    const k3 = keyOf(B);
    assert.deepEqual([keyOf(A3), keyOf(A4)], [k3, k3], 'still the same after both had their look');
    assert.deepEqual(A3.groups.entry(pub).keys, [k2, k1, k0], 'one new key, not one a device');
    assert.deepEqual(B.groups.entry(pub).keys, [k2, k1, k0].slice(0, B.groups.entry(pub).keys.length), 'Bo was handed one new key');
    assert.equal(B.groups.entry(pub).keys[0], k2);
    await A3.groups.say(pub, 'after Eve');
    await B.groups.say(pub, 'heard');
    await until(async () => (await said(B)).includes('after Eve') && (await said(A4)).includes('heard'), 'host and member read each other');
    assert.equal((await said(E)).includes('after Eve'), false, 'the one who left does not');

    // a removal: the key comes after it, and the look that follows makes no second one
    await letIn(A3, C);
    const k4was = keyOf(A3);
    await A3.groups.kick(pub, C.id.pk);
    await until(() => keyOf(A3) !== k4was && keyOf(B) === keyOf(A3), 'a new key after the removal');
    const k5 = keyOf(A3);
    await tick(1200);
    assert.equal(keyOf(A3), k5, 'one key for one removal');
    assert.equal(keyOf(A4), k5);

    // a member signs in on a new device: the relay hands it every key the host gave it, the newest first (until
    // 0.34.2 each read as a new key, and the device ended up writing under the oldest, which those who left hold)
    const kept = B.groups.entry(pub).keys.length;
    for (const k of [...mem.keys()]) if (k.includes(B.id.pk.slice(0, 16))) mem.delete(k);
    const B2 = await device(r, { sk: B.id.sk, alias: 'Bo' });
    await until(() => B2.groups.list().length === 1, 'the group on Bo’s new device');
    await B2.groups.idle();
    await tick(300);
    assert.equal(keyOf(B2), k5, 'the member’s key is the newest');
    assert.equal(B2.groups.entry(pub).keys.length, kept, 'and none was added or moved');
    assert.equal(keyOf(B), k5, 'on the first device too');
    await B2.groups.say(pub, 'from Bo’s new device');
    await until(async () => (await said(A3)).includes('from Bo’s new device'), 'the host reads it');
    assert.equal((await said(C)).includes('from Bo’s new device'), false, 'and the one removed does not');

    // a host on a version that does not count its keys: a key Bo does not have is the new one by its time, and an
    // earlier one is kept for reading only
    const now = Math.floor(Date.now() / 1000);
    const handOut = async (k, at) => {
      const { w } = A3.groups.entry(pub);
      const rumor = nip59.createRumor({ kind: KINDS.GROUP_KEYS, created_at: at, tags: [['p', B.id.pk]], content: JSON.stringify({ pub, at: getPublicKey(hexToBytes(w)), w, k, host: A.id.pk, name: 'Crew' }) }, hexToBytes(host.sk));
      r.publish(await wrapRumor(rumor, host.sk, B.id.pk));
    };
    const [older, later] = [bytesToHex(generateSecretKey()), bytesToHex(generateSecretKey())];
    await handOut(older, now - 7 * 86_400);
    await until(() => B2.groups.entry(pub).keys.includes(older), 'an earlier key is kept');
    assert.equal(keyOf(B2), k5, 'and is not what Bo writes under');
    await handOut(later, now + 2);
    await until(() => keyOf(B2) === later && keyOf(B) === later, 'a later one is the group’s key from then on');
    assert.equal(B2.groups.entry(pub).keys[0], k5);
    for (const d of [A3, A4, B, B2, C, D, E]) d.stop();
  } finally {
    delete globalThis.localStorage;
  }
});

test('calls: a ring names its caller and a secret; steps merge into one line whatever their order', () => {
  const caller = 'c'.repeat(64);
  const other = 'd'.repeat(64);
  const id = 'ab'.repeat(16);
  const at = Math.floor(Date.now() / 1000) - 60; // a minute ago (a step dated far ahead is no step)
  const ring = callLine({ id, at, caller, video: true, action: 'ring', secret: 'abcdefghijklmnopqrstuv' }, { conv: other, from: caller });
  assert.equal(ring.id, `call:${id}`);
  assert.equal(ring.call.state, 'ringing');
  assert.equal(callLine({ id, at, caller, action: 'ring', secret: 'abcdefghijklmnopqrstuv' }, { conv: caller, from: other }), null, 'a ring by someone else than its caller');
  assert.equal(callLine({ id, at, caller, action: 'ring', secret: 'short' }, { conv: other, from: caller }), null, 'a ring without a proper secret');
  assert.equal(callLine({ id: 'nope', at, caller, action: 'end' }, { conv: other, from: caller }), null);
  // a ring dated far ahead rang until it was answered (until 0.34.3): now it is no ring; a little ahead counts from now
  const t0 = Math.floor(Date.now() / 1000);
  assert.equal(callLine({ id, at: t0 + 86_400 * 365, caller, action: 'ring', secret: 'abcdefghijklmnopqrstuv' }, { conv: other, from: caller }, t0), null, 'a year ahead');
  assert.equal(callLine({ id, at: t0 + 120, caller, action: 'ring', secret: 'abcdefghijklmnopqrstuv' }, { conv: other, from: caller }, t0).at, t0, 'two minutes ahead: from now');
  const answer = callLine({ id, at, caller, action: 'answer' }, { conv: caller, from: other });
  const end = callLine({ id, at, caller, action: 'end', duration: 75 }, { conv: caller, from: other });
  // the end first (a new device reading the relay newest first), then the ring, then the answer
  const line = [end, ring, answer].reduce((a, b) => mergeCall(a, b), null);
  assert.equal(line.call.state, 'ended');
  assert.equal(line.call.duration, 75);
  assert.equal(line.call.secret, 'abcdefghijklmnopqrstuv');
  assert.equal(line.call.video, true);
  assert.equal(line.from, caller);
  assert.equal(mergeCall(ring, callLine({ id, at, caller, action: 'cancel' }, { conv: other, from: caller })).call.state, 'missed');
  assert.equal(mergeCall(callLine({ id, at, caller, action: 'decline' }, { conv: caller, from: other }), ring).call.state, 'declined');
});

test('calls in a conversation and a group: the steps reach both sides as one line, the ring only while the page is open', async () => {
  const r = relay();
  const A = await device(r);
  const B = await device(r);
  const rang = [];
  B.dm.onCall((line) => rang.push(line.call.state));
  const info = { id: 'ef'.repeat(16), at: Math.floor(Date.now() / 1000), caller: A.id.pk, video: false, secret: 'abcdefghijklmnopqrstuv' };
  await A.dm.call(B.id.pk, info, 'ring');
  await until(() => rang.includes('ringing'), 'B rings');
  await B.dm.call(A.id.pk, info, 'answer');
  await A.dm.call(B.id.pk, info, 'end');
  await until(async () => (await B.dm.callById(info.id))?.call.state === 'ended', 'ended on B');
  const [line] = (await A.dm.messages(B.id.pk)).filter((m) => m.system === 'call');
  assert.equal(line.call.state, 'ended');
  assert.ok(!JSON.stringify(r.events).includes(info.secret), 'the secret travels sealed');
  // a group: everyone rings
  const pub = await A.groups.create('Crew', { myName: 'Ada' });
  await A.groups.invite(pub, [B.id.pk]);
  await until(() => B.groups.invites().length === 1, 'invited');
  await B.groups.acceptInvite(B.groups.invites()[0].id);
  await until(() => A.groups.members(pub).length === 2, 'in');
  const g = { ...info, id: '12'.repeat(16) };
  await A.groups.call(pub, g, 'ring');
  await until(async () => (await B.dm.callById(g.id))?.group === true, 'the group’s call on B');
  A.stop();
  B.stop();
});

// ---- a device that has just signed in (0.34.1) ----

test('a device that has just signed in: old messages are not announced and not all unread, and a group left or declined is no invitation again', async () => {
  // as in a browser: the inbox remembers the wraps it has read, and what was read, in localStorage
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  try {
    const r = relay();
    const A = await device(r, { alias: 'Ada' });
    const B = await device(r, { alias: 'Bo' });
    const C = await device(r, { alias: 'Cy' });
    const now = Math.floor(Date.now() / 1000);
    /** A message as it was written `ago` seconds back, in its wrap on the relay. */
    const wrote = async (from, to, text, ago) => {
      const rumor = nip59.createRumor({ kind: KINDS.CHAT_MESSAGE, created_at: now - ago, tags: [['p', to.id.pk]], content: text }, hexToBytes(from.id.sk));
      r.publish(await wrapRumor(rumor, from.id.sk, to.id.pk));
    };
    const told = [];
    A.dm.onMessage((m) => told.push(m.text));
    await wrote(C, A, 'from last week', 6 * 86_400);
    await wrote(B, A, 'three days ago', 3 * 86_400);
    await wrote(B, A, 'an hour ago', 3600);
    await until(async () => (await A.dm.messages(B.id.pk)).length === 2 && (await A.dm.messages(C.id.pk)).length === 1, 'Ada’s first device has them');
    assert.deepEqual(told, [], 'what was written long ago is no news when a relay hands it out now');
    // groups: one Ada joined and left, one she said no to, one she has not answered
    const crew = await B.groups.create('Crew', { myName: 'Bo' });
    const club = await B.groups.create('Club', { myName: 'Bo' });
    const open = await B.groups.create('Open', { myName: 'Bo' });
    for (const pub of [crew, club, open]) await B.groups.invite(pub, [A.id.pk]);
    await until(() => A.groups.invites().length === 3, 'three invitations');
    const invite = (name) => A.groups.invites().find((i) => i.name === name);
    await A.groups.acceptInvite(invite('Crew').id);
    await until(() => A.groups.list().length === 1, 'Ada is in Crew');
    await A.groups.leave(crew);
    await A.groups.declineInvite(invite('Club').id);
    await A.groups.idle();
    assert.deepEqual([A.groups.list().length, A.groups.invites().map((i) => i.name)], [0, ['Open']]);

    // Ada signs in on a new device: its own storage is empty, and the relay hands it everything again
    for (const k of [...mem.keys()]) if (k.includes(A.id.pk.slice(0, 16))) mem.delete(k);
    const A2 = await device(r, { sk: A.id.sk, alias: 'Ada' });
    const told2 = [];
    const invited = [];
    A2.dm.onMessage((m) => told2.push(m.text));
    A2.groups.onInvite((i) => invited.push(i.name));
    await until(async () => (await A2.dm.messages(B.id.pk)).length === 2 && (await A2.dm.messages(C.id.pk)).length === 1, 'the conversations on the new device');
    await A2.groups.idle();
    await tick(80);
    assert.deepEqual(told2, [], 'none of it is announced');
    assert.deepEqual(invited, [], 'nor is any invitation');
    assert.deepEqual([A2.groups.list().length, A2.groups.invites().map((i) => i.name)], [0, ['Open']], 'the group left and the one declined stay gone; the open invitation is there once');
    assert.deepEqual(A.groups.invites().map((i) => i.name), ['Open'], 'and the first device sees no change');
    // unread as the hub counts it: the last message is the other's and newer than what was read here
    const unread = async (d) => (await d.dm.conversations()).filter((c) => c.from !== d.id.pk && DirectMessages.timeOf(c) > d.dm.lastRead(c.conv)).map((c) => c.conv);
    assert.deepEqual(await unread(A2), [B.id.pk], 'what came in the last day is unread on the new device; last week’s is not');
    // and what is written now is news, on both
    await B.dm.send(A.id.pk, 'just now');
    await until(() => told.includes('just now') && told2.includes('just now'), 'a new message is announced on both devices');
    assert.deepEqual([told, told2], [['just now'], ['just now']]);
    for (const d of [A, A2, B, C]) d.stop();
  } finally {
    delete globalThis.localStorage;
  }
});
