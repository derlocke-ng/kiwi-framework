import test from 'node:test';
import assert from 'node:assert/strict';
import { People } from '../../shared/people.js';
import { KINDS } from '../../shared/events.js';
import { generateSecretKey, getPublicKey, bytesToHex, matchFilters } from '../../shared/nostr.mjs';

// Two (or more) devices on one relay, in memory: every published event reaches every store.
function world() {
  const nets = [];
  const make = () => {
    const events = [];
    const listeners = new Set();
    const db = {
      async query(filters) {
        return events.filter((e) => matchFilters(filters, e)).sort((a, b) => b.created_at - a.created_at);
      },
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      async put(ev) {
        if (events.some((e) => e.id === ev.id)) return 'ignored';
        events.push(ev);
        for (const fn of listeners) fn(ev);
        return 'stored';
      },
    };
    // the relay answers at once: nothing stored for anyone (a wrap is read once the relays have answered about the settings)
    const subscribe = (_filters, handlers) => {
      setTimeout(() => handlers?.oneose?.('wss://r'), 0);
      return { close() {} };
    };
    const net = { db, pool: { subscribe }, sync: { async publish(ev) { for (const n of nets) await n.db.put(ev); } } };
    nets.push(net);
    return net;
  };
  return { make };
}
const identity = (alias = null) => {
  const sk = generateSecretKey();
  return { sk: bytesToHex(sk), pk: getPublicKey(sk), alias };
};
const until = async (fn, what) => {
  for (let i = 0; i < 200; i++) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out: ${what}`);
};

test('a request and an accept make two people mutual friends; shares reach friends only; removing drops both', async () => {
  const w = world();
  const a = identity('alice');
  const b = identity('bob');
  const c = identity('carol');
  const A = await new People(a, w.make()).start();
  const B = await new People(b, w.make()).start();
  const C = await new People(c, w.make()).start();

  assert.equal(await A.request(b.pk), 'requested');
  assert.deepEqual(A.outgoing().map((r) => r.pk), [b.pk]);
  await until(() => B.incoming().length === 1, 'B gets the request');
  assert.equal(B.incoming()[0].name, 'alice', 'the request carries the asker’s name');
  assert.ok(!B.isFriend(a.pk) && !A.isFriend(b.pk), 'not friends until accepted');

  assert.equal(await B.accept(a.pk), 'friends');
  assert.ok(B.isFriend(a.pk));
  await until(() => A.isFriend(b.pk), 'the accept reaches A');
  assert.equal(A.nameOf(b.pk), 'bob');
  assert.deepEqual(A.outgoing(), []);
  assert.deepEqual(B.incoming(), []);

  // shares go to friends only, wait for their app, and are taken once
  assert.equal(await A.share('loadout', { type: 'board', url: 'x' }, [b.pk, c.pk]), 1, 'carol is not a friend');
  await until(() => B.shares('loadout').length === 1, 'B holds the share');
  const got = [];
  B.onShare('loadout', (s) => got.push(s));
  assert.equal(got.length, 1, 'a listener gets what was waiting');
  assert.equal(got[0].name, 'alice');
  assert.deepEqual(got[0].payload, { type: 'board', url: 'x' });
  await B.consume(got[0].id);
  assert.deepEqual(B.shares(), []);

  // a forged share from a non-friend is ignored, an unsolicited accept is treated as a request
  await C.send(a.pk, KINDS.SHARE, { app: 'loadout', payload: { url: 'evil' } });
  await C.send(a.pk, KINDS.FRIEND_ACCEPT, { name: 'carol' });
  await until(() => A.incoming().some((r) => r.pk === c.pk), 'carol shows up as a request');
  assert.deepEqual(A.shares(), [], 'nothing from a stranger');
  await A.ignore(c.pk);
  assert.deepEqual(A.incoming(), []);

  // circles hold friends only; removing a friend is mutual
  const id = await A.circleCreate('Crew');
  await A.circleSet(id, [b.pk, c.pk]);
  assert.deepEqual(A.membersOf(id), [b.pk]);
  await A.remove(b.pk);
  assert.ok(!A.isFriend(b.pk));
  assert.deepEqual(A.membersOf(id), []);
  await until(() => !B.isFriend(a.pk), 'B dropped A too');
  for (const p of [A, B, C]) p.stop();
});

test('a friend note without the signature of someone who signs is not taken: whoever has their nostr key cannot take a friend away', async () => {
  const { unwrapRumor, wrapRumor } = await import('../../shared/pq.js');
  const w = world();
  const a = identity('alice');
  const b = identity('bob');
  // Bob's device holds a signing key of Alice's (shared/pq.js, once her key event is known): what comes from her
  // without that signature, as a plain wrap does, is `signed: false`
  let aliceSigns = false;
  const pq = {
    wrap: (rumor, toPk) => wrapRumor(rumor, b.sk, toPk),
    unwrap: async (ev) => {
      const out = await unwrapRumor(ev, b.sk, b.pk);
      const fromAlice = aliceSigns && out.rumor.pubkey === a.pk;
      return { ...out, signed: fromAlice ? false : null, pinned: fromAlice };
    },
  };
  const A = await new People(a, w.make()).start();
  const B = await new People(b, w.make(), { pq }).start();
  await A.request(b.pk);
  await until(() => B.incoming().length === 1, 'B gets the request');
  await B.accept(a.pk);
  await until(() => A.isFriend(b.pk), 'friends');
  aliceSigns = true;
  // a "removed" in Alice's name, in a plain wrap, as anyone with her nostr key could send it
  await A.remove(b.pk);
  await B.idle();
  await pause(100);
  assert.ok(B.isFriend(a.pk), 'Bob keeps Alice: the note was not signed with her post-quantum key');
});

test('two people who ask each other become friends, and a blocked person cannot ask', async () => {
  const w = world();
  const a = identity('alice');
  const b = identity('bob');
  const c = identity();
  const blockedByA = new Set([c.pk]);
  const A = await new People(a, w.make(), { isBlocked: (pk) => blockedByA.has(pk) }).start();
  const B = await new People(b, w.make()).start();
  const C = await new People(c, w.make()).start();
  await Promise.all([A.request(b.pk), B.request(a.pk)]);
  await until(() => A.isFriend(b.pk) && B.isFriend(a.pk), 'both asked, both friends');
  assert.deepEqual([...A.outgoing(), ...A.incoming(), ...B.outgoing(), ...B.incoming()], []);
  await C.request(a.pk);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(A.incoming(), [], 'a blocked person’s request never shows');
  assert.ok(A.settings.get('seen', []).length >= 2, 'wraps are marked seen either way');
  for (const p of [A, B, C]) p.stop();
});

// ---- a device that has just signed in (0.34.1) ----

/** One relay that keeps what was published, and devices on it; a new device's relay answers when the test says so. */
function relayWorld() {
  const log = [];
  const nets = [];
  const store = () => {
    const events = [];
    const listeners = new Set();
    return {
      events,
      async query(filters) {
        return events.filter((e) => matchFilters(filters, e)).sort((a, b) => b.created_at - a.created_at);
      },
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      async put(ev) {
        if (events.some((e) => e.id === ev.id)) return 'ignored';
        events.push(ev);
        for (const fn of listeners) fn(ev);
        return 'stored';
      },
    };
  };
  const publish = async (ev) => {
    log.push(ev);
    for (const n of nets) await n.db.put(ev);
  };
  /** A device that was there all along: every event reaches its store as it is published. */
  const make = () => {
    const subscribe = (_filters, handlers) => {
      setTimeout(() => handlers?.oneose?.('wss://r'), 0);
      return { close() {} };
    };
    const net = { db: store(), pool: { subscribe }, sync: { publish } };
    nets.push(net);
    return net;
  };
  /**
   * A device with an empty store: its relay hands out the wraps it holds at once, and what it holds of the settings
   * only when the test calls `answer()` (the newest of each address, then "that is all").
   */
  const fresh = () => {
    const held = [];
    const published = [];
    const subscribe = (filters, handlers) => {
      if (filters.some((f) => f.kinds?.includes(KINDS.GIFT_WRAP))) {
        setTimeout(() => {
          for (const ev of [...log]) if (ev.kind === KINDS.GIFT_WRAP && matchFilters(filters.map(({ since, ...f }) => f), ev)) handlers.onevent(ev, 'wss://r');
        }, 0);
      } else held.push({ filters, handlers });
      return { close() {} };
    };
    const net = {
      db: store(),
      pool: { subscribe },
      sync: {
        async publish(ev) {
          published.push(ev);
          await publish(ev);
        },
      },
    };
    nets.push(net);
    const answer = () => {
      for (const { filters, handlers } of held.splice(0)) {
        const newest = new Map();
        for (const ev of log) {
          if (!matchFilters(filters, ev)) continue;
          const address = `${ev.pubkey}:${ev.tags.find((t) => t[0] === 'd')?.[1]}`;
          if (!newest.has(address) || newest.get(address).created_at <= ev.created_at) newest.set(address, ev);
        }
        for (const ev of newest.values()) handlers.onevent?.(ev, 'wss://r');
        handlers.oneose?.('wss://r');
      }
    };
    return { net, published, answer };
  };
  return { log, make, fresh };
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('a device that has just signed in reads old wraps only once it has the account’s lists: nothing answered comes back, nothing is written over', async () => {
  const w = relayWorld();
  const [a, b, c, d, e] = ['alice', 'bob', 'carol', 'dave', 'eve'].map(identity);
  const A = await new People(a, w.make()).start();
  const B = await new People(b, w.make()).start();
  const C = await new People(c, w.make()).start();
  const D = await new People(d, w.make()).start();
  const E = await new People(e, w.make()).start();
  // Bob asked and was accepted: a friend
  await B.request(a.pk);
  await until(() => A.incoming().some((r) => r.pk === b.pk), 'bob’s request');
  await A.accept(b.pk);
  await until(() => B.isFriend(a.pk), 'bob has alice');
  // Carol asked and was ignored
  await C.request(a.pk);
  await until(() => A.incoming().some((r) => r.pk === c.pk), 'carol’s request');
  await A.ignore(c.pk);
  // Dave was asked, accepted, and later removed Alice
  await A.request(d.pk);
  await until(() => D.incoming().some((r) => r.pk === a.pk), 'dave is asked');
  await D.accept(a.pk);
  await until(() => A.isFriend(d.pk), 'dave accepted');
  await pause(1100); // his next note is a second later, as it would be
  await D.remove(a.pk);
  await until(() => !A.isFriend(d.pk), 'dave is gone');
  // Eve asked, and waits
  await E.request(a.pk);
  await until(() => A.incoming().some((r) => r.pk === e.pk), 'eve’s request');
  const crew = await A.circleCreate('Crew');
  await A.circleSet(crew, [b.pk]);
  await A.idle();
  const lists = (p) => ({ friends: p.friends().map((f) => f.pk), incoming: p.incoming().map((r) => r.pk), outgoing: p.outgoing().map((r) => r.pk), crew: p.membersOf(crew) });
  const expected = { friends: [b.pk], incoming: [e.pk], outgoing: [], crew: [b.pk] };
  assert.deepEqual(lists(A), expected);
  const seenBefore = A.settings.get('seen', []).length;
  assert.ok(seenBefore >= 5, 'the first device read every one of those wraps');

  // Alice signs in on a new device: the relay hands it 30 days of wraps before it has said anything about her settings
  const phone = w.fresh();
  const A2 = await new People(a, phone.net).start();
  await pause(150);
  assert.deepEqual(lists(A2), { friends: [], incoming: [], outgoing: [], crew: [] }, 'nothing is read before the lists are here: no old request shows');
  assert.equal(phone.published.length, 0, 'and nothing is written');
  phone.answer();
  await until(() => A2.friends().length === 1, 'the lists arrive');
  await A2.idle();
  assert.deepEqual(lists(A2), expected, 'the account as it is: Bob a friend, Eve waiting, Carol and Dave gone');
  assert.equal(phone.published.length, 0, 'every wrap was read before, on another device: nothing to write');
  assert.equal(A2.settings.get('seen', []).length, seenBefore, 'the list of wraps read is the account’s, not this device’s own');
  assert.deepEqual(lists(A), expected, 'and the first device sees no change');

  // a new note is still news: Carol asks again
  await pause(1100);
  await C.request(a.pk);
  await until(() => A2.incoming().some((r) => r.pk === c.pk) && A.incoming().some((r) => r.pk === c.pk), 'carol asks again, on both devices');
  for (const p of [A, A2, B, C, D, E]) p.stop();
});

test('a wrap read again when the list of wraps read is gone: a friend note that is not newer than the last one applied is old news', async () => {
  const w = relayWorld();
  const [a, b, c, d] = ['alice', 'bob', 'carol', 'dave'].map(identity);
  const A = await new People(a, w.make()).start();
  const B = await new People(b, w.make()).start();
  const C = await new People(c, w.make()).start();
  const D = await new People(d, w.make()).start();
  await B.request(a.pk);
  await until(() => A.incoming().some((r) => r.pk === b.pk), 'bob’s request');
  await A.accept(b.pk);
  await C.request(a.pk);
  await until(() => A.incoming().some((r) => r.pk === c.pk), 'carol’s request');
  await A.ignore(c.pk);
  await A.request(d.pk);
  await until(() => D.incoming().some((r) => r.pk === a.pk), 'dave is asked');
  await D.accept(a.pk);
  await until(() => A.isFriend(d.pk), 'dave accepted');
  await pause(1100);
  await D.remove(a.pk);
  await until(() => !A.isFriend(d.pk), 'dave is gone');
  await pause(1100);
  await D.request(a.pk); // and asked again: that one waits
  await until(() => A.incoming().some((r) => r.pk === d.pk), 'dave asks again');
  await A.idle();
  // the list of wraps read is lost (a version before 0.34.1 wrote a new device's short list over it)
  await A.settings.set({ seen: [] });
  A.stop();
  const again = await new People(a, w.make()).start(); // the same account on a page whose store holds none of it
  const phone = w.fresh();
  const A2 = await new People(a, phone.net).start();
  phone.answer();
  await until(() => A2.friends().length === 1, 'the lists arrive');
  await A2.idle();
  await pause(100);
  assert.deepEqual(A2.friends().map((f) => f.pk), [b.pk], 'Bob is a friend still, Dave is not again');
  assert.deepEqual(A2.incoming().map((r) => r.pk), [d.pk], 'Dave’s newest request waits; Carol’s ignored one and Bob’s old one stay gone');
  assert.deepEqual(A2.outgoing(), []);
  for (const p of [again, A2, B, C, D]) p.stop();
});
