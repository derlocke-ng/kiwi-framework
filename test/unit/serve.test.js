// The development static server (scripts/serve.mjs): files under its folder, nothing beside it, and a malformed
// address is a 400, not the end of the server (0.34.3).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const script = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../scripts/serve.mjs');
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

test('files under the folder, never in a folder beside it; malformed addresses answered, the server still up', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiwi-serve-'));
  const site = path.join(dir, '_site');
  fs.mkdirSync(site);
  fs.writeFileSync(path.join(site, 'index.html'), '<p>hub</p>');
  fs.mkdirSync(path.join(dir, '_site-private'));
  fs.writeFileSync(path.join(dir, '_site-private', 'secret.txt'), 'not for the web');
  const port = await freePort();
  const server = spawn(process.execPath, [script, site, String(port)], { stdio: 'ignore' });
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 50; i++) {
      try {
        await fetch(`${base}/`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    const status = async (p) => (await fetch(base + p)).status;
    assert.equal(await status('/'), 200);
    assert.notEqual(await status('/..%2f_site-private/secret.txt'), 200, 'a folder whose name begins like the site’s is not the site');
    assert.equal(await status('/%'), 400);
    assert.equal(await status('/%00'), 400);
    assert.equal(await status('/'), 200, 'and the server is still up');
  } finally {
    server.kill();
  }
});
