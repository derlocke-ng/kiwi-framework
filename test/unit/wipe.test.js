// "Wipe this device" (shared/wipe.js): what goes, what stays.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { clearKept, goes } from '../../shared/wipe.js';

test('every list a module keeps for a person goes; the look, the language and the relays stay', () => {
  const kept = {
    removeItem(k) {
      delete this[k];
    },
  };
  const pk = 'ab'.repeat(8);
  const theirs = ['wjs.identity', 'wjs.identity.prev', `wjs.settings.chat.${pk}`, `chat.seen.${pk}`, `chat.read.${pk}`, `groups.seen.${pk}`, `groups.early.${pk}`, `people.skip.${pk}`, `wjs.peers.${pk}`, `wjs.pq.${pk}`, 'loadout.lastBackup', 'pong.name', 'wjs.device'];
  const device = ['wjs.theme', 'wjs.accent', 'wjs.lang', 'wjs.relays', 'somebody.elses'];
  for (const k of [...theirs, ...device]) kept[k] = '1';
  clearKept([kept, null]);
  assert.deepEqual(Object.keys(kept).filter((k) => k !== 'removeItem').sort(), [...device].sort());
});

test('no module keeps anything under a name the wipe does not know', () => {
  const root = new URL('../../', import.meta.url).pathname;
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(join(root, dir))) {
      const path = `${dir}/${name}`;
      if (name === 'locales' || name === 'node_modules') continue;
      if (statSync(join(root, path)).isDirectory()) walk(path);
      else if (/\.(js|ts|tsx)$/.test(name)) files.push(path);
    }
  };
  for (const dir of ['shared', 'ui', 'hub', 'apps']) walk(dir);
  const names = new Set();
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8');
    for (const m of text.matchAll(/(?:store\.(?:get|set)|(?:local|session)Storage\.(?:getItem|setItem))\(\s*['`]([^'`$]+)/g)) names.add(m[1]);
    for (const m of text.matchAll(/(?:Key|KEY)\s*=\s*['`]([a-z]+\.[^'`$]*)/g)) names.add(m[1]);
  }
  assert.ok(names.size > 15, 'they are found at all');
  const unknown = [...names].filter((k) => !goes(`${k}x`) && !/^wjs\.(theme|accent|lang|relays|directory|debug|pow\.cores)$/.test(k));
  assert.deepEqual(unknown, []);
});
