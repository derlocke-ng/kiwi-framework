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

/** With the TURN server's secret: nginx makes a login for each call (njs), and the secret stays in one root-only file. */
function runIce(env, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiwi-entry-'))) {
  const conf = path.join(dir, 'conf');
  const main = path.join(dir, 'nginx.conf');
  const njs = path.join(dir, 'ngx_http_js_module.so');
  if (!fs.existsSync(main)) fs.writeFileSync(main, 'user nginx;\nworker_processes auto;\n');
  fs.writeFileSync(njs, '');
  const stderrFile = path.join(dir, 'stderr.txt');
  const fd = fs.openSync(stderrFile, 'w');
  const stdout = execFileSync('sh', [script], {
    env: { PATH: process.env.PATH, HUB_ROOT: dir, HUB_NGINX_DIR: conf, HUB_NGINX_MAIN: main, HUB_NJS_MODULE: njs, ...env },
    stdio: ['ignore', 'pipe', fd],
  }).toString();
  fs.closeSync(fd);
  const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
  return {
    dir,
    stdout,
    stderr: fs.readFileSync(stderrFile, 'utf8'),
    json: read(path.join(dir, 'hub.local.json')),
    main: read(main),
    conf: read(path.join(conf, 'ice.conf')),
    js: read(path.join(conf, 'ice.js')),
    jsPath: path.join(conf, 'ice.js'),
  };
}

test('short-lived TURN logins: the page is told where to ask, nginx makes them, the secret is in one root-only file and nowhere else', async () => {
  const secret = 'c2VjcmV0LWZvci10ZXN0cw==';
  const r = runIce({ HUB_ICE: 'stun:turn.example:3478 turn:turn.example:3478', HUB_ICE_SECRET: secret, HUB_ICE_TTL: '900', HUB_ICE_USERNAME: 'old', HUB_ICE_CREDENTIAL: 'old-pass' });
  const local = JSON.parse(r.json);
  assert.deepEqual(local.ice, [{ urls: ['stun:turn.example:3478', 'turn:turn.example:3478'] }], 'the servers, without a login');
  assert.equal(local.iceLogin, 'ice.json');
  for (const [what, text] of [['hub.local.json', r.json], ['the log', r.stdout + r.stderr], ['the include', r.conf]]) {
    assert.equal(text.includes(secret), false, `the secret is not in ${what}`);
    assert.equal(text.includes('old-pass'), false, `nor the static password, in ${what}`);
  }
  assert.match(r.stderr, /HUB_ICE_USERNAME and HUB_ICE_CREDENTIAL are not used/);
  assert.ok(r.js.includes(secret), 'the script holds it');
  assert.equal(fs.statSync(r.jsPath).mode & 0o777, 0o600, 'for root alone: nginx reads it when it loads its configuration');
  assert.match(r.conf, /js_import hub_ice from .*ice\.js;/);
  assert.match(r.conf, /location = \/ice\.json \{[^}]*limit_except GET \{ deny all; \}[^]*js_content hub_ice\.issue;/);
  assert.match(r.conf, /Cache-Control "no-store"/);
  assert.match(r.main, /^load_module .*ngx_http_js_module\.so;\nuser nginx;/, 'the module, in the main context');
  // a restart: the module is loaded once
  const again = runIce({ HUB_ICE: 'turn:turn.example:3478', HUB_ICE_SECRET: secret }, r.dir);
  assert.equal(again.main.match(/load_module/g).length, 1);
  // what nginx runs, run here: a login that expires after the lifetime, whose credential is the HMAC coturn checks
  const mod = path.join(r.dir, 'ice.mjs');
  fs.writeFileSync(mod, r.js);
  const { default: ice } = await import(mod);
  const sent = {};
  const req = { headersOut: {}, return: (status, body) => Object.assign(sent, { status, body }) };
  const before = Math.floor(Date.now() / 1000);
  ice.issue(req);
  assert.equal(sent.status, 200);
  assert.equal(req.headersOut['Content-Type'], 'application/json');
  const answer = JSON.parse(sent.body);
  assert.equal(answer.ttl, 900);
  const [login] = answer.iceServers;
  assert.deepEqual(login.urls, ['stun:turn.example:3478', 'turn:turn.example:3478']);
  const [expiry, who] = login.username.split(':');
  assert.ok(Number(expiry) >= before + 900 && Number(expiry) <= before + 902, 'it expires after HUB_ICE_TTL');
  assert.match(who, /^hub-[0-9a-f]+$/, 'one per login, so the TURN server counts each');
  const { createHmac } = await import('node:crypto');
  assert.equal(login.credential, createHmac('sha1', secret).update(login.username).digest('base64'));
  ice.issue(req);
  assert.notEqual(JSON.parse(sent.body).iceServers[0].username, login.username, 'another call, another login');
});

test('short-lived TURN logins: not without the njs module, a TURN server or a plain secret; a secret taken away takes its files along', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiwi-entry-'));
  const on = runIce({ HUB_ICE: 'turn:turn.example:3478', HUB_ICE_SECRET: 'abc123' }, dir);
  assert.ok(on.conf && on.js);
  const off = runIce({ HUB_ICE: 'turn:turn.example:3478' }, dir);
  assert.equal(off.conf, null, 'the include is gone');
  assert.equal(off.js, null, 'and the secret with it');
  assert.equal(JSON.parse(off.json).iceLogin, undefined);
  const quoted = runIce({ HUB_ICE: 'turn:turn.example:3478', HUB_ICE_SECRET: 'a"b;c' });
  assert.equal(quoted.conf, null);
  assert.match(quoted.stderr, /HUB_ICE_SECRET may hold letters, digits/);
  const alone = runIce({ HUB_ICE_SECRET: 'abc123', HUB_RELAYS: 'wss://relay.example' });
  assert.equal(alone.conf, null);
  assert.match(alone.stderr, /without HUB_ICE/);
  const ttl = runIce({ HUB_ICE: 'turn:turn.example:3478', HUB_ICE_SECRET: 'abc123', HUB_ICE_TTL: '5' });
  assert.match(ttl.stderr, /from 60 to 86400 seconds; 3600 it is/);
  assert.match(ttl.js, /const TTL = 3600;/);
  const noModule = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kiwi-entry-')), 'none.so');
  const bare = runAll({ HUB_ICE: 'turn:turn.example:3478', HUB_ICE_SECRET: 'abc123', HUB_NJS_MODULE: noModule, HUB_NGINX_MAIN: noModule });
  assert.match(bare.stderr, /no njs module/);
  assert.equal(JSON.parse(bare.json).iceLogin, undefined, 'calls go with the servers alone');
});

test('HUB_REQUIRE_SIGNED: the hub reads people who sign only signed', () => {
  assert.equal(JSON.parse(run({ HUB_REQUIRE_SIGNED: 'true' }).json).policy.requireSigned, true);
  assert.equal(JSON.parse(run({ HUB_REQUIRE_SIGNED: 'no', HUB_RELAYS: 'wss://relay.example' }).json).policy.requireSigned, false);
});

test('a TURN login goes to the page, its password not to the log', () => {
  const r = runAll({ HUB_ICE: 'turn:turn.example:3478', HUB_ICE_USERNAME: 'hub', HUB_ICE_CREDENTIAL: 's3cret-pass' });
  assert.ok(r.json.includes('"credential": "s3cret-pass"'), 'the page needs it');
  assert.equal(r.stdout.includes('s3cret-pass'), false, 'the log does not');
  assert.ok(r.stdout.includes('"credential": "(hidden)"'));
  // a quote or a backslash in the password: JSON escapes it, and nothing of it follows in the log (until 0.38.1 the rest did)
  const quoted = runAll({ HUB_ICE: 'turn:turn.example:3478', HUB_ICE_USERNAME: 'hub', HUB_ICE_CREDENTIAL: 'half"other\\part' });
  assert.equal(JSON.parse(quoted.json).ice[0].credential, 'half"other\\part');
  assert.equal(/half|other|part/.test(quoted.stdout), false, quoted.stdout);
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
