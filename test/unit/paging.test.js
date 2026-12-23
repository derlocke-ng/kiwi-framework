// Reading a relay further back than its first answer (shared/paging.js).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { now, sign } from '../../shared/events.js';
import { Pages, readAll, readBack } from '../../shared/paging.js';
import { device, person, relay } from './capped-net.mjs';

const who = person();
const T = now() - 100_000;
const ev = (i, created_at = T + i) => sign({ kind: 1, created_at, tags: [['n', String(i)]], content: '' }, who.sk);
const fill = (r, n, at) => {
  for (let i = 0; i < n; i++) r.put(ev(i, at?.(i)));
};
const F = { kinds: [1] };

test('everything a relay holds, page by page; a relay with little is asked once', async () => {
  const r = relay();
  fill(r, 1230);
  const d = device(r);
  assert.equal((await d.pool.fetch([F])).length, 500, 'one answer is no more than that');
  const got = await readAll(d.pool, F);
  assert.equal(got.events.length, 1230);
  assert.equal(got.whole, true);
  const small = relay();
  fill(small, 12);
  const one = await readAll(device(small).pool, F);
  assert.equal(one.events.length, 12);
  assert.equal(small.asked.length, 1);
});

test('one relay’s page does not hide another’s gap; one that does not answer is no “that is all”', async () => {
  const a = relay();
  const b = relay();
  for (let i = 0; i < 800; i++) a.put(ev(i, T + i));
  for (let i = 1000; i < 1800; i++) b.put(ev(i, T + i * 10));
  const d = device([a, b]);
  assert.equal((await readAll(d.pool, F)).events.length, 1600);
  const ask = d.pool.fetchFrom;
  d.pool.fetchFrom = async (url, f, o) => {
    if (url.includes('r1')) throw new Error('slow');
    return ask(url, f, o);
  };
  const got = await readAll(d.pool, F);
  assert.equal(got.events.length, 800);
  assert.equal(got.whole, false);
});

test('a second with more in it than a page holds is stepped over, not asked for again and again', async () => {
  const r = relay();
  fill(r, 900, (i) => (i < 100 ? T + i : T + 5000));
  const { events } = await readAll(device(r).pool, F);
  assert.equal(events.filter((e) => e.created_at < T + 5000).length, 100, 'what lies behind it is found');
  assert.ok(r.asked.length < 8);
});

test('as many pages as asked for, and where the rest begins', async () => {
  const r = relay();
  fill(r, 2000);
  const d = device(r);
  let n = 0;
  const rest = await readBack(d.pool, 'wss://r0.example', F, { pages: 2, onpage: (list) => (n += list.length) });
  assert.ok(rest > 0 && n === 1000);
  await readBack(d.pool, 'wss://r0.example', F, { until: rest, onpage: (list) => (n += list.length) });
  assert.ok(n >= 2000);
  assert.equal(await readBack(d.pool, 'wss://r0.example', F, { back: T + 1900, onpage() {} }), 0, 'back to a day is the end of it');
});

test('a list a person scrolls through: each relay from where it was, done when all of them said so', async () => {
  const a = relay();
  const b = relay();
  fill(a, 130);
  for (let i = 500; i < 510; i++) b.put(ev(i));
  const pages = new Pages(device([a, b]).pool, [F]);
  const seen = new Set();
  const more = () => pages.next(60, (list) => list.forEach((e) => seen.add(e.id)));
  assert.equal(pages.done, false);
  await Promise.all([more(), more()]); // asked twice at once: one page
  assert.equal(seen.size, 70);
  assert.equal(pages.done, false);
  await more();
  await more();
  assert.equal(seen.size, 140);
  assert.equal(pages.done, true);
});
