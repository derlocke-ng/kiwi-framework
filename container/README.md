# A hub as a container

What a kiwi master (or any machine with podman or docker) runs to host a hub: the distribution's site, built in the image, served by nginx, configured for its network by environment variables at start.

| file | what |
|---|---|
| `Dockerfile` | copy it to a distribution's repository root (Armory has it): a multi-stage build, `npm run build` in `node:22-alpine`, the site served by `nginx:1-alpine` |
| `nginx.conf` | the server block: hashed assets immutable, pages, worker and JSON revalidated on every load |
| `entrypoint.sh` | runs before nginx serves; writes `hub.local.json` from `HUB_*` |

## Configuration at start

The site is built once, with the relays and policy its `distribution.js` names. The page reads `hub.local.json` beside it before it connects (`shared/hubconfig.js`), and the entrypoint writes that file from the environment, so one image serves many networks:

| variable | meaning |
|---|---|
| `HUB_RELAYS` | the hub's own relays, comma- or space-separated: `wss://relay.sh3.home` inside a VPN |
| `HUB_PUBLIC_RELAYS` | the public area's relays; set and empty: no public area |
| `HUB_DIRECTORY_RELAYS` | where relay lists are published and asked for, so people on hubs that share no relay find each other; never used on a locked hub's own network |
| `HUB_RELAYS_LOCKED` | `true`: a person cannot replace the hub's relays (a private hub) |
| `HUB_REQUIRE_HUB` | `true`: the hub's pages wait while none of its relays is reachable (inside a VPN) |
| `HUB_PUBLIC_MOUNTS` | the mounts on the public network, by id: `uplink` |
| `HUB_USER_MOUNTS` | `true`: a person may follow a space the hub does not ship |
| `HUB_ACCOUNT_MOUNTS` | the mounts that ask for an account (username and password), by id: `tradingpost`; someone on a key alone is told why and sent to sign in or register |
| `HUB_REQUIRE_ACCOUNT` | `true`: every mount asks for an account |
| `HUB_REQUIRE_SIGNED` | `true`: a note from someone who signs with their post-quantum key is read only when it comes signed. An unsigned one is dropped instead of shown with a mark, so a stolen nostr key alone can write nothing in a friend's name. Turn it on once the people of the hub have all updated (kiwi-framework 0.34 or later on every device) |
| `HUB_SPACE_RELAYS` | a space's own relays, per space id, spaces separated by `;`: `jobs=wss://relay.sh3.home;gems=wss://a,wss://b`; an id with an empty list puts that space on its mount's network |
| `HUB_MODERATORS` | npubs (or hex keys) who moderate every space the hub defines, besides those it ships with: a company hub's managers |
| `HUB_REGISTER_POW` | bits of proof of work on a new account entry: what the hub's members relay (kiwi-modules' `nostr-relay` with `members`) asks of a sign-up, its `register_pow`; kiwi-modules' `hub` module passes it on |
| `HUB_CALDAV` | a Nextcloud for the calendar app, e.g. `https://cloud.sh3.home`: nginx forwards `/remote.php/dav/` there (and `/.well-known/caldav` to it), and the calendar offers this hub's own address, so nothing needs CORS (kiwi-modules' `hub.caldav` sets it, and its reverse proxy lets that path answer the mesh only, on a public hub too: it is a private Nextcloud's login). The Nextcloud must be at the root of its address; it sees the hub as the client (its brute-force protection counts per address: add the hub to its `trusted_proxies` to have it count people) |
| `HUB_CALDAV_ALLOW` | who may use that forwarding: addresses or ranges, e.g. `10.0.0.0/8 fd00::/8`, or `all`. Unset, everyone who reaches the container may, and it says so at start; behind kiwi-modules' proxy (which lets the mesh alone through) that is the proxy. A hub on a public address without such a proxy names its own: otherwise anyone can try passwords on the Nextcloud through it |
| `HUB_ICE` | the STUN and TURN servers calls in the chat use, e.g. `stun:turn.sh3.home:3478 turn:turn.sh3.home:3478`; only these then, none of the public defaults |
| `HUB_ICE_USERNAME`, `HUB_ICE_CREDENTIAL` | a TURN server's login, written into the page: anyone who opens the hub can read it, and it does not expire. Give the TURN server a login for this hub alone, or use `HUB_ICE_SECRET` |
| `HUB_ICE_SECRET` | instead of a fixed login: the TURN server's shared secret (coturn's `use-auth-secret` and `static-auth-secret`). nginx then answers `/ice.json` with a login for each call that expires, and the secret stays out of the page and the log. It needs the njs module, which the official `nginx:1-alpine` image has |
| `HUB_ICE_TTL` | how long such a login holds, in seconds, from 60 to 86400 (default 3600). A call through the TURN server may drop once its login has run out, so set it longer than the calls people make |

Nothing set: no `hub.local.json`, the site runs as built. `hub.json` next to it is the hub as built (name, versions, relays, policy, spaces with their addresses, mounts), for catalogs and tools; it never changes at start.

```sh
docker build -t ghcr.io/you/your-hub .
docker run --rm -p 8080:80 \
  -e HUB_RELAYS=wss://relay.sh3.home -e HUB_RELAYS_LOCKED=true -e HUB_REQUIRE_HUB=true \
  -e HUB_PUBLIC_RELAYS=wss://nos.lol -e HUB_PUBLIC_MOUNTS=uplink \
  ghcr.io/you/your-hub
```

## On a kiwi master

[kiwi-modules](https://github.com/derlocke-ng/kiwi-modules) has the two modules a hub needs, for a master since 0.6.0 (the machine made to face the internet; a node's role is its LAN): `nostr-relay` (strfry behind the master's reverse proxy, at `relay.<host>`) and `hub` (this image behind the proxy at `hub.<host>`, its `HUB_*` set from the module's settings, the master's own relay as the default). A master lists them in its `modules:` (`examples/hub.yaml` there). As it comes the hub is private: its relay reachable through the mesh only, TLS from the fleet CA. A semi-public one adds `public_relays` and `public_mounts`; a public one sets `reverse-proxy.public` (below).

## Inside a network, or on the internet

The same image serves both; only `HUB_*` and the address differ. Two things hold everywhere:

- **HTTPS.** The page seals and opens everything with the browser's WebCrypto, which exists in a secure context only: a hub opened over plain `http://` (other than `localhost`) says so and stops (`ui/SecureGate.tsx`). Its relays are `wss://` for the same reason: an `https` page cannot open a plain `ws://` socket.
- **Relays people can reach.** The relays a hub names are the ones every visitor's browser connects to.

**Inside a VPN** (a private hub for a household, a team): `hub` and `nostr-relay` on a master as they come. nginx (kiwi-modules' `reverse-proxy`, in the WireGuard server's namespace) serves `hub.<host>` and `relay.<host>` to the mesh with certificates from the fleet CA, which the fleet's machines trust; a phone in the VPN needs the CA installed once. `HUB_RELAYS_LOCKED=true` and `HUB_REQUIRE_HUB=true` make it private.

**On the internet:** a static hub needs no machine of its own (Armory is GitHub Pages and public relays). What a machine of your own adds is a **relay**: a space names it (`spaces[].relays` in `distribution.js`, `HUB_SPACE_RELAYS` in a container), its posts then live there, and its moderators' decisions can be carried out where the posts are. kiwi-modules 0.7 publishes a hub and its relay from a master: `reverse-proxy.public` publishes 80 and 443 from the WireGuard server's namespace, a site whose name is outside the fleet's domain (`hub_domain`, `relay_domain`) answers the internet and every other site, the admin pages among them, the mesh only; Let's Encrypt gives the public names their certificates and renews them (`acme_email`, `acme_staging` to try). Which names a hub uses is its owner's call. A public relay is not an open one (kiwi-modules 0.8.0): anyone reads, the mesh writes, and from the internet only the keys listed in `write_pubkeys` (64 hex characters; Settings, People, "copy as hex") write. That suits a company hub, whose people are known; an open community where strangers sign up and post (Armory) stays on public relays.
