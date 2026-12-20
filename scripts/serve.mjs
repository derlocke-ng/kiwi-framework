// Tiny static file server for local testing: node scripts/serve.mjs [dir] [port]. It answers this machine alone
// (HOST=0.0.0.0 to show the site to others on the network), never anything outside `dir`, and a malformed address
// gets a 400, not the end of the server (0.34.3: until then `/..%2f<sibling>` read a folder beside it, and `/%`
// stopped it).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2] || '_site');
const port = Number(process.argv[3] || process.env.PORT || 8080);
const host = process.env.HOST || '127.0.0.1';

/** A path under the root, or null: the root itself or something inside it, never a folder whose name begins like it. */
const within = (rel) => {
  const abs = path.resolve(root, `.${rel}`);
  return abs === root || abs.startsWith(root + path.sep) ? abs : null;
};
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
};

http
  .createServer((req, res) => {
    let rel;
    try {
      rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch {
      return res.writeHead(400).end();
    }
    if (rel.includes('\0')) return res.writeHead(400).end();
    let file = within(rel);
    if (!file) return res.writeHead(403).end();
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    fs.readFile(file, (err, data) => {
      if (err) return res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(data);
    });
  })
  .listen(port, host, () => console.log(`serving ${root} on http://localhost:${port}${host === '127.0.0.1' ? '' : ` (listening on ${host})`}`));
