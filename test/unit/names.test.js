// A stranger's name on screen: cleaned, and with the start of their key beside it where it reads like someone I know.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanName, looksOf, shownName } from '../../shared/names.js';

const ANN = 'a'.repeat(64);
const EVE = 'e'.repeat(64);
const people = { friends: () => [{ pk: ANN, name: 'Ann Miller' }, { pk: 'b'.repeat(64), name: '' }] };

test('a friend goes by the name I know, whatever they write; a stranger by the one they wrote', () => {
  assert.equal(shownName(ANN, 'Somebody Else', people, 'me'), 'Ann Miller');
  assert.equal(shownName(EVE, 'Eve', people, 'me'), 'Eve');
  assert.equal(shownName(EVE, '', people, 'me'), 'eeee-eeee-eeee');
  assert.equal(shownName(EVE, undefined, null, null), 'eeee-eeee-eeee');
  assert.equal(shownName(EVE, { toString: 1 }, people), 'eeee-eeee-eeee', 'not a text at all');
});

test('a stranger who takes a friend’s name, or mine, stands with their key', () => {
  for (const name of ['Ann Miller', 'ann miller', 'Ann  Miller', 'Аnn Мiller', 'Ann Mil1er', 'Ａnn Miller', 'Ann\u200b Miller', 'Ánn Miller', 'Ann Miller (you)', 'AnnMiller✓'])
    assert.match(shownName(EVE, name, people, 'kiwi_fan'), /· eeee-eeee-eeee$/, name);
  assert.match(shownName(EVE, 'Kiwi_Fan', people, 'kiwi_fan'), /· eeee/);
  assert.match(shownName(EVE, 'kiwi fan (you)', people, 'kiwi_fan'), /· eeee/);
  for (const name of ['Anna', 'Miller', 'Bob']) assert.equal(shownName(EVE, name, people, 'kiwi_fan'), name);
});

test('signs that hide or turn text are gone, and a name is one short line', () => {
  assert.equal(cleanName('a\u202eb\nc'), 'a b c');
  assert.equal(cleanName('x'.repeat(5000)).length, 60);
  assert.equal(cleanName('👩‍🚀'.repeat(100)).length <= 120, true);
  assert.equal(looksOf('…'), '');
});
