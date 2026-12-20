// The container's entrypoint (container/entrypoint.sh), run in a scratch folder: what it writes for nginx and the
// page, and what it prints. A TURN login's password stays out of the log; HUB_CALDAV_ALLOW limits the calendar's way to
// a Nextcloud, and its absence is said out loud (0.34.3).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const script = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../container/entrypoint.sh');

function run(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiwi-entry-'));
  const conf = path.join(dir, 'conf');
  const out = { stdout: '', stderr: '' };
  try {
    out.stdout = execFileSync('sh', [script], { env: { PATH: process.env.PATH, HUB_ROOT: dir, HUB_NGINX_DIR: conf, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  } catch (err) {
    out.stdout = String(err.stdout || '');
    out.stderr = String(err.stderr || '');
    throw err;
  }
  const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
  return { ...out, json: read(path.join(dir, 'hub.local.json')), dav: read(path.join(conf, 'caldav.conf')), dir };
}

/** The same, with what it printed to stderr. */
function runAll(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiwi-entry-'));
  const conf = path.join(dir, 'conf');
  const stderrFile = path.join(dir, 'stderr.txt');
  const fd = fs.openSync(stderrFile, 'w');
  const stdout = execFileSync('sh', [script], { env: { PATH: process.env.PATH, HUB_ROOT: dir, HUB_NGINX_DIR: conf, ...env }, stdio: ['ignore', 'pipe', fd] }).toString();
  fs.closeSync(fd);
  const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
  return { stdout, stderr: fs.readFileSync(stderrFile, 'utf8'), json: read(path.join(dir, 'hub.local.json')), dav: read(path.join(conf, 'caldav.conf')) };
}

test('a TURN login goes to the page, its password not to the log', () => {
  const r = runAll({ HUB_ICE: 'turn:turn.example:3478', HUB_ICE_USERNAME: 'hub', HUB_ICE_CREDENTIAL: 's3cret-pass' });
  assert.ok(r.json.includes('"credential": "s3cret-pass"'), 'the page needs it');
  assert.equal(r.stdout.includes('s3cret-pass'), false, 'the log does not');
  assert.ok(r.stdout.includes('"credential": "(hidden)"'));
});

test('the calendar’s forwarding: limited to HUB_CALDAV_ALLOW; unset, open, and said so', () => {
  const limited = runAll({ HUB_CALDAV: 'https://cloud.example', HUB_CALDAV_ALLOW: '10.0.0.0/8, fd00::/8 not;an-address' });
  assert.match(limited.dav, /allow 10\.0\.0\.0\/8;/);
  assert.match(limited.dav, /allow fd00::\/8;/);
  assert.match(limited.dav, /deny all;/);
  assert.equal(limited.dav.includes('not;an-address'), false, 'what is no address is left out');
  assert.match(limited.stderr, /not an address/);
  const open = runAll({ HUB_CALDAV: 'https://cloud.example' });
  assert.equal(/deny all/.test(open.dav), false);
  assert.match(open.stderr, /HUB_CALDAV_ALLOW is not set/);
  const all = runAll({ HUB_CALDAV: 'https://cloud.example', HUB_CALDAV_ALLOW: 'all' });
  assert.equal(/deny all/.test(all.dav), false);
  assert.equal(/HUB_CALDAV_ALLOW is not set/.test(all.stderr), false);
  assert.ok(run({ HUB_CALDAV: 'https://cloud.example', HUB_CALDAV_ALLOW: 'all' }).json.includes('"caldav"'));
});
