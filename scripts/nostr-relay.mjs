// A small NIP-01 relay for development and tests, with a NIP-11 information
// document. Events are kept in memory and, with a directory given, appended
// to events.jsonl so a restart keeps them; start with an empty directory to
// simulate a relay that lost everything. Production uses strfry.
//
//   node scripts/nostr-relay.mjs [port] [dir]
//
// Environment: RELAY_NAME, RELAY_COUNTRY (NIP-11 fields shown by the apps).
//
// `auth: { allow(pk) }` makes it a members' relay, as a hub's public relay is
// (kiwi-modules 0.9's nostr-relay): a connection is challenged (NIP-42) when it
// first writes, as kiwi's strfry does (`auth.challengeOn: 'connect'` challenges
// at once, as other relays do); anyone reads; a write is refused with "auth-required:"
// until the connection has proved a key, and with "restricted:" when that key
// may not write; a connection that proved a member's key writes anything, by
// whoever it is signed (a board's key, a one-time key of a gift wrap). A gift
// wrap to a member is taken from anyone. `auth.serviceUrl`: the relay tag an
// AUTH answer must carry, compared exactly, as strfry does. With `auth.registerPow` (bits), a new
// account entry (kind 30790, today's form) carrying that much proof of work is
// taken from anyone as the sign-up, and `auth.register(pk)` makes its author a
// member (kiwi-modules' `members: registered`).
//
// NIP-40, as strfry: an event whose `expiration` has passed is refused, and
// one that runs out while stored is no longer handed out (and is dropped).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { randomBytes } from 'node:crypto';
import { getPow } from 'nostr-tools/nip13';
import { verifyEvent } from 'nostr-tools/pure';
import { matchFilters } from 'nostr-tools/filter';
import { isAddressableKind, isReplaceableKind, isEphemeralKind } from 'nostr-tools/kinds';

const MAX_FUTURE = 15 * 60; // seconds a created_at may lie ahead
const MAX_MESSAGE = 256 * 1024;

export const addressOf = (event) => {
  if (isReplaceableKind(event.kind)) return `${event.kind}:${event.pubkey}:`;
  if (isAddressableKind(event.kind)) return `${event.kind}:${event.pubkey}:${event.tags.find((t) => t[0] === 'd')?.[1] ?? ''}`;
  return null;
};

/** NIP-40: when an event goes, in seconds, or 0. */
const expiryOf = (event) => Number(event.tags.find((t) => t[0] === 'expiration')?.[1]) || 0;
const expired = (event) => {
  const exp = expiryOf(event);
  return exp > 0 && exp <= Math.floor(Date.now() / 1000);
};

/** NIP-01 ordering for replaceable events: newest wins, lowest id breaks ties. */
export const supersedes = (a, b) => a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id);

export class EventStore {
  constructor(file = null) {
    this.events = new Map();
    this.byAddress = new Map();
    this.gone = new Set(); // ids their author has had deleted: not taken again
    this.file = file;
    if (file && fs.existsSync(file)) {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          this.add(JSON.parse(line), { persist: false });
        } catch {
          /* skip a damaged line */
        }
      }
    }
  }

  /** @returns {{ ok: boolean, reason: string, stored: boolean }} */
  add(event, { persist = true } = {}) {
    if (this.events.has(event.id)) return { ok: true, reason: 'duplicate: already have this event', stored: false };
    if (expired(event)) return { ok: false, reason: 'invalid: event is expired', stored: false };
    if (isEphemeralKind(event.kind)) return { ok: true, reason: '', stored: false };
    if (this.gone.has(event.id)) return { ok: false, reason: 'blocked: deleted by its author', stored: false };
    if (event.kind === 5) this.erase(event);
    const address = addressOf(event);
    if (address) {
      const current = this.byAddress.get(address);
      if (current && !supersedes(event, current)) return { ok: true, reason: 'duplicate: replaced by a newer event', stored: false };
      if (current) this.events.delete(current.id);
      this.byAddress.set(address, event);
    }
    this.events.set(event.id, event);
    if (persist && this.file) fs.appendFileSync(this.file, `${JSON.stringify(event)}\n`);
    return { ok: true, reason: '', stored: true };
  }

  /** NIP-09, as strfry does it: what an author names by id or address goes, when it is theirs. */
  erase({ pubkey, created_at, tags }) {
    for (const [name, value] of tags) {
      const event = name === 'e' ? this.events.get(value) : name === 'a' ? this.byAddress.get(value) : null;
      if (!event || event.pubkey !== pubkey || event.kind === 5 || (name === 'a' && event.created_at > created_at)) continue;
      this.events.delete(event.id);
      this.gone.add(event.id);
      const address = addressOf(event);
      if (address && this.byAddress.get(address)?.id === event.id) this.byAddress.delete(address);
    }
  }

  /** Matching events, newest first; each filter's own limit, and at most `cap` of each (as strfry's maxFilterLimit). */
  query(filters, cap = Number.POSITIVE_INFINITY) {
    const all = [];
    for (const event of [...this.events.values()]) {
      if (expired(event)) this.events.delete(event.id);
      else if (matchFilters(filters, event)) all.push(event);
    }
    all.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
    const out = new Set();
    for (const f of filters) {
      let left = Math.min(cap, Number.isInteger(f.limit) && f.limit >= 0 ? f.limit : Number.POSITIVE_INFINITY);
      for (const event of all) {
        if (left <= 0) break;
        if (!matchFilters([f], event)) continue;
        out.add(event);
        left--;
      }
    }
    return all.filter((event) => out.has(event));
  }

  get size() {
    return this.events.size;
  }
}

/**
 * The relay for development and tests. It answers this machine alone unless told otherwise (`host`, HOST=0.0.0.0): it
 * keeps everything it is given and answers every question in full, as the suites need, so it is no relay for anyone
 * else (0.34.3: until then it listened on every interface). `cap`: the most events it hands over for one filter, as
 * public relays have it.
 */
export function startRelay({ port = 0, host = '127.0.0.1', dir = null, name = 'dev relay', country = 'DE', auth = null, cap = Number.POSITIVE_INFINITY } = {}) {
  if (dir) fs.mkdirSync(dir, { recursive: true });
  const store = new EventStore(dir ? path.join(dir, 'events.jsonl') : null);
  const info = {
    name,
    description: 'kiwi-framework development relay',
    supported_nips: auth ? [1, 9, 11, 40, 42] : [1, 9, 11, 40],
    software: 'https://github.com/derlocke-ng/kiwi-framework',
    version: 'dev',
    relay_countries: [country],
    limitation: { max_message_length: MAX_MESSAGE, max_subscriptions: 64, auth_required: Boolean(auth), restricted_writes: Boolean(auth), payment_required: false },
  };
  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    if ((req.headers.accept || '').includes('application/nostr+json')) {
      res.writeHead(200, { 'content-type': 'application/nostr+json' });
      return res.end(JSON.stringify(info));
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`${name}: a nostr relay. Connect with a nostr client.\n`);
  });
  const wss = new WebSocketServer({ server, maxPayload: MAX_MESSAGE });
  const clients = new Set(); // { ws, subs: Map<id, filters[]> }
  const authed = new Set(); // every key a connection proved (NIP-42), for tests

  const send = (ws, msg) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };
  const broadcast = (event) => {
    for (const c of clients) for (const [id, filters] of c.subs) if (matchFilters(filters, event)) send(c.ws, ['EVENT', id, event]);
  };

  wss.on('connection', (ws) => {
    const client = { ws, subs: new Map(), challenge: auth ? randomBytes(16).toString('hex') : null, authed: null };
    clients.add(client);
    client.challenged = false;
    const challenge = () => {
      if (client.challenged) return;
      client.challenged = true;
      send(ws, ['AUTH', client.challenge]);
    };
    if (auth && auth.challengeOn === 'connect') challenge();
    ws.on('close', () => clients.delete(client));
    ws.on('error', () => clients.delete(client));
    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
        if (!Array.isArray(msg)) throw new Error('not an array');
      } catch {
        return send(ws, ['NOTICE', 'invalid: could not parse message']);
      }
      const [type, ...rest] = msg;
      if (type === 'EVENT') {
        const event = rest[0];
        if (!event || typeof event !== 'object') return send(ws, ['NOTICE', 'invalid: missing event']);
        if (!verifyEvent(event)) return send(ws, ['OK', event.id || '', false, 'invalid: bad signature or id']);
        if (event.created_at > Math.floor(Date.now() / 1000) + MAX_FUTURE) return send(ws, ['OK', event.id, false, 'invalid: created_at is too far in the future']);
        if (auth) {
          if (!client.authed) challenge(); // the challenge comes before the refusal, as from kiwi's strfry
          const signUp =
            auth.registerPow > 0 && event.kind === 30790 && event.content && event.tags.some((t) => t[0] === 'v' && t[1] === '2') && getPow(event.id) >= auth.registerPow;
          if (signUp) auth.register?.(event.pubkey);
          const toMember = signUp || (event.kind === 1059 && event.tags.some((t) => t[0] === 'p' && auth.allow(t[1])));
          if (!toMember && !client.authed) return send(ws, ['OK', event.id, false, 'auth-required: say who you are to write here']);
          if (!toMember && !auth.allow(client.authed)) return send(ws, ['OK', event.id, false, 'restricted: only members write here']);
        }
        const result = store.add(event);
        send(ws, ['OK', event.id, result.ok, result.reason]);
        if (result.stored || isEphemeralKind(event.kind)) broadcast(event);
      } else if (type === 'REQ') {
        const [id, ...filters] = rest;
        if (typeof id !== 'string' || !filters.length) return send(ws, ['NOTICE', 'invalid: REQ needs an id and filters']);
        if (client.subs.size >= info.limitation.max_subscriptions && !client.subs.has(id)) return send(ws, ['CLOSED', id, 'error: too many subscriptions']);
        client.subs.set(id, filters);
        for (const event of store.query(filters, cap).reverse()) send(ws, ['EVENT', id, event]);
        send(ws, ['EOSE', id]);
      } else if (type === 'AUTH' && auth) {
        // NIP-42: a kind 22242 event naming this connection's challenge, fresh, properly signed
        const event = rest[0];
        const tag = (k) => event?.tags?.find((t) => t[0] === k)?.[1];
        const fresh = Math.abs(Math.floor(Date.now() / 1000) - Number(event?.created_at)) < 600;
        const relayTag = auth.serviceUrl ? tag('relay') === auth.serviceUrl : Boolean(tag('relay'));
        if (!event || event.kind !== 22242 || !verifyEvent(event) || tag('challenge') !== client.challenge || !relayTag || !fresh)
          return send(ws, ['OK', event?.id || '', false, 'invalid: not an answer to this challenge']);
        client.authed = event.pubkey;
        authed.add(event.pubkey);
        send(ws, ['OK', event.id, true, '']);
      } else if (type === 'CLOSE') {
        client.subs.delete(rest[0]);
      } else {
        send(ws, ['NOTICE', `error: unknown message type ${String(type).slice(0, 20)}`]);
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const { port: p } = server.address();
      resolve({
        port: p,
        url: `ws://localhost:${p}`,
        store,
        /** Has a connection proved this key (NIP-42)? */
        authedAs: (pk) => authed.has(pk),
        close: () =>
          new Promise((done) => {
            for (const c of clients) c.ws.terminate();
            wss.close(() => server.close(() => done()));
          }),
      });
    });
  });
}

if (process.argv[1] && import.meta.url === new URL(`file://${fs.realpathSync(path.resolve(process.argv[1]))}`).href) {
  const port = Number(process.argv[2] || process.env.PORT || 7777);
  const dir = process.argv[3] || process.env.RELAY_DIR || null;
  startRelay({ port, host: process.env.HOST || '127.0.0.1', dir, name: process.env.RELAY_NAME || 'dev relay', country: process.env.RELAY_COUNTRY || 'DE' }).then((r) => {
    console.log(`nostr relay on ${r.url}${dir ? ` (data in ${dir})` : ' (in memory)'}`);
  });
}
