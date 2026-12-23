# The December 2026 security scans: where each finding stands

For the kiwi-server session (kiwi-modules), which forwarded both scan lists again on 22 December, and for anyone who
asks later. The owner gave this session both scan bundles on 20 December (kiwi-framework at 36570bf, Armory at
cbcb78a). Every finding was checked against the code first, by hand or with a failing test, before anything was
changed. Every version named below is a published kiwi-framework release, and Armory serves the newest one
(`https://derlocke-ng.github.io/armory/hub.json` says which; the image `ghcr.io/derlocke-ng/armory:latest` is built
from the same commit). Nothing open is described here beyond what the released docs already say.

## kiwi-framework

| # | finding | verdict | where |
|---|---|---|---|
| 1 | offline password guessing on account entries | confirmed (the docs said the entry could not be found; it can, by the author's npub) | 0.35.0: a password needs 50 bits by `shared/strength.js` and must not contain the username, a sign-in with a weaker one is told so, and the docs say how the entry is found. 0.38.2: the estimate knows words, so a word with a year and a sign no longer passes. A server-assisted login (augmented PAKE) is not built: it needs a server, which a community hub does not have; noted for a company hub's own option (`docs/architecture.md`, account recovery) |
| 2 | a pinned contact accepted in a classical wrap | confirmed | 0.34.3: such a message is read and marked; an unsigned change, friend removal or share from a pinned friend is refused. 0.34.4: that refusal waits until the friend has sealed and signed to this account once (pinning is one-sided). 0.36.0: a hub may refuse all of it, `HUB_REQUIRE_SIGNED`. 0.38.1: a device that has just signed in, without its pins or the friend's key yet, marks such a message and judges it again when they come |
| 3 | group events moved between groups | confirmed | 0.35.0: every inner event names its group (`h`); once a host's tagged info or kick is seen, untagged ones are refused |
| 4 | removed members keep write authority | confirmed | 0.35.0: a kick names the next key (`after`); what a removed member writes after the kick is dropped. 0.38.0: the group moves to a new address with every new key, so a removed member can no longer post messages dated before the removal, or flood the group. 0.38.2: the same where a relay hides part of the group (many events, a flood, deleted joinings) or two devices of the host's act at once |
| 5 | a future-dated join survives a kick | confirmed | 0.35.0: a join after a kick counts only when sealed with the key made after it; inner events dated more than ten minutes ahead wait |
| 6 | a decoy entry blocks a login | confirmed | 0.34.3: the lookup stops only on an entry that opens and is its author's. 0.38.2: a signpost signed with the password's own lookup key says which entry is the account's, so hundreds of fake entries at that address do not hide it |
| 7 | removed moderators keep authority | confirmed | 0.35.0: moderators read live from the space at every decision; a seller's approvals kept per moderator |
| 8 | media from others loaded by themselves, unbounded | confirmed | 0.35.0: by itself only from the reader's servers, the hub's and a friend's; elsewhere on a tap; every answer read to a cap before the hash check; 64 MB per page |
| 9 | compressed content expands without limit | confirmed, and worse than stated (one public post froze every reader) | 0.34.3: unzipped with a ceiling |
| 10 | unbounded peer connections in a room | confirmed | 0.35.0: caps on peers, incoming connections, per-peer connections, unfinished frames |
| 11 | direct-transfer manifests | confirmed | 0.35.0: `cleanManifest` before anything is asked for |
| 12 | CalDAV fan-out and parsing | confirmed | 0.35.0: answers to 16 MiB and 30 s, 50 calendars four at a time, per-series and per-range caps. 0.38.1: repeating dates are counted, so a crafted rule ends |
| 13 | static TURN login in every page | confirmed | 0.35.1: `HUB_ICE_SECRET`, `HUB_ICE_TTL`, `GET /ice.json` (below); the turn module's side is kiwi-modules' |
| 14 | HUB_CALDAV open to everyone | confirmed | 0.34.3: `HUB_CALDAV_ALLOW`, and a warning at start while it is unset |
| 15 | development Blossom server | confirmed | 0.34.3: listens on 127.0.0.1; a blob kept per owner. It holds uploads in memory by design (a test server), up to 20 MB each |
| 16 | development relay | confirmed | 0.34.3: listens on 127.0.0.1 (a test server) |
| 17 | a future ring keeps ringing | confirmed | 0.34.3: call steps dated more than five minutes ahead are dropped |
| 18 | imported backups ask for unsafe key stretching | confirmed | 0.34.3: scrypt and PBKDF2 bounded together |
| 19 | OpenSSH import's bcrypt rounds | confirmed | 0.34.3: 1 to 1000 rounds |
| 20, 21 | serve.mjs path check and crash | confirmed | 0.34.3 |
| 22 | Blossom dev server owners | confirmed | 0.34.3 |
| 23 | a malformed `%` blanks an app | confirmed | 0.34.3: `safeDecode`, and an error screen instead of a blank page |
| 24 | future-dated notices | confirmed | 0.34.3: notes dated more than 15 minutes ahead are not shown |

## Armory

| # | finding | verdict | where |
|---|---|---|---|
| 1 | deploy from any branch | confirmed | Armory main since the 0.34.4 pin: upload and deploy only for `refs/heads/main`. The owner says the github-pages environment allows main only (22 December; a setting this session cannot read) |
| 2 | images from tags and dispatches | confirmed | the image is built and pushed from main pushes only; the tag trigger is gone; `packages: write` only on the job. No signed-tag check: Armory publishes no tags |
| 3 | space owner keys derived from public ids | confirmed, and worse than stated: kiwi-framework counted that derived key as a moderator | 0.34.3: the derived key moderates nothing, and a definition under it changes neither name nor moderators (the hub's configuration decides). Forks name Armory's spaces by `{ id, hub: 'armory' }` |
| 4 | blossom.band as an unencrypted fallback | refuted | nothing uploads unencrypted without the person agreeing to it after no server took the encrypted file; the misleading comment is corrected |
| 5 | sellers by likes from any key | the owner's rule | 0.38.0, the owner's rule: only likes by accounts that a moderator first saw 60 days ago and that have posted count, and the seller's own account has to be that old; or a moderator approves. Moderators can ban |
| 6 | two reports mark a post | the owner's rule | 0.38.0, the owner's rule: only reports by such accounts mark or fold; the others go to the moderators |

## Short-lived TURN logins (kiwi-framework 0.35.1)

With `HUB_ICE` and `HUB_ICE_SECRET` (coturn's `static-auth-secret`) set, the hub container answers `GET /ice.json`:

```json
{ "iceServers": [{ "urls": ["<each of HUB_ICE>"], "username": "<unix expiry>:hub-<8 hex>", "credential": "<base64 HMAC-SHA1(secret, username)>" }], "ttl": 3600 }
```

`HUB_ICE_TTL` sets the lifetime in seconds, 60 to 86400 (default 3600). The random part of the username makes every
login its own, so a `user-quota` below `total-quota` counts per call. The page asks for a login whenever a call starts.
`hub.local.json` carries the servers without a login and `"iceLogin": "ice.json"`. The secret is only in a root-only
file nginx reads when it loads its configuration. `HUB_ICE_USERNAME` and `HUB_ICE_CREDENTIAL` are ignored while the
secret is set. It needs nginx's njs module, which the official `nginx:1-alpine` image has.

It was checked with nginx 1.24 and njs 0.8.2, and a coturn 4.6.1 with `use-auth-secret`. A login from `/ice.json`
relays; a wrong one and an expired one are refused. Chromium, set to use only relayed paths, gets a relay candidate.

A call through TURN may drop once its login has run out, so the module's default lifetime should be longer than the
calls people make. An hour is short for a long video call.

## For the hub module: `HUB_REQUIRE_SIGNED` (kiwi-framework 0.36.0)

`HUB_REQUIRE_SIGNED=true` writes `"requireSigned": true` into the policy of `hub.local.json`. On such a hub a note from
someone who signs with a post-quantum key is read only when it comes signed; an unsigned one is dropped instead of
marked. It is meant for a hub whose people have all updated to 0.34 or later on every device, so it should be off by
default and named as such in the module. A first note from someone who has not found the reader's key yet is still read.
