# kiwi-modules: limits and short-lived logins for the hub's TURN server

For the session that works on derlocke-ng/kiwi-modules. Ask the owner before you push; the owner merges.

## What and why

A security scan of kiwi-framework (December 2026) flagged the TURN login a hub hands its pages. kiwi-framework's
container writes it into `hub.local.json`, which every visitor of the hub can read (`HUB_ICE_USERNAME`,
`HUB_ICE_CREDENTIAL`, from kiwi-modules' `hub` module, which copies `turn.password`). That is deliberate and written down:
the page needs the login to call. What the scan found, and a check of kiwi-modules at 0.209.0 confirmed:

- The login is static and never expires. `turnserver.conf.j2` uses coturn's long-term credentials with one fixed
  user and a password from the network seed; there is no `use-auth-secret`.
- There is no bandwidth limit. `user-quota` and `total-quota` are both 40, so one person with the login can take all
  40 sessions and stop the hub's calls.
- A login that leaked once (from any visitor's browser) works for good, from anywhere, since coturn listens on the
  master's public address, also for a VPN-only hub.

What already holds: coturn refuses to relay into private ranges and the stack's own network (`denied-peer-ip`) and
refuses multicast. kiwi-framework 0.34.3 keeps the password out of the container's log; nothing else in
kiwi-framework changes for the first step below.

## The change

**Now (small):** in `modules/turn/`, add coturn's bandwidth limits: `max-bps` (per session, e.g. 3 Mbit/s, enough for
a video call) and `bps-capacity` (all sessions, a share of the master's uplink), and set `user-quota` below
`total-quota` (e.g. 12 of 40), so one login cannot take every session. A render test in `tests/test_render.py`.

**Later (medium, both repositories):** short-lived logins (coturn's REST credentials):

- kiwi-modules: `use-auth-secret` and `static-auth-secret` (from the seed) instead of the fixed user; the `hub` module
  passes `HUB_ICE_SECRET` and a lifetime (`HUB_ICE_TTL`) instead of the password.
- kiwi-framework: the container answers `/ice.json` with `username = <expiry>:hub`, `credential =
  base64(HMAC-SHA1(secret, username))`, computed by nginx (its njs module; whether the `nginx:1-alpine` image ships it
  is not checked) or a tiny script; `kiwi.iceServers()` asks for it when a call starts.
- What it buys: a login expires; quotas count per login; the outer proxy's rate limit can slow the endpoint. On a
  public hub anyone can still ask for a login, so the bandwidth limits above stay the main protection.

## Where it stands (22 December 2026)

- **Now:** done in kiwi-modules, as its session reported (PR 370, going out with kiwi-modules 0.217.0): `max-bps` per session (`session_kbps`, 3 Mbit/s each way) and
  `bps-capacity` (`total_mbps`, off by default). `user-quota` stays equal to `total-quota` while there is one shared
  login, since a lower one would cap the whole hub.
- **Later, kiwi-framework's side:** done in 0.35.1. With `HUB_ICE_SECRET` (and `HUB_ICE_TTL`, seconds, 60 to 86400,
  default 3600) the container answers `GET /ice.json` with `{ "iceServers": [{ "urls": <HUB_ICE>, "username":
  "<unix expiry>:hub-<8 hex>", "credential": base64(HMAC-SHA1(secret, username)) }], "ttl": <seconds> }`, made by njs for
  each request; the part after the colon differs per login, so a lower `user-quota` now counts per call.
  `hub.local.json` carries the servers without a login and `"iceLogin": "ice.json"`; the page asks for a login when a
  call starts. The secret is in a root-only file nginx reads when it loads its configuration, not in the page, the log
  or the workers' environment. `HUB_ICE_USERNAME` and `HUB_ICE_CREDENTIAL` are ignored while the secret is set.
  Checked with nginx 1.24 and njs 0.8.2 (the image has njs 1.0) and a coturn 4.6.1 with `use-auth-secret`: a login
  from `/ice.json` relays, a wrong one and an expired one are refused.
- **Later, kiwi-modules' side:** the `turn` module on `use-auth-secret` and `static-auth-secret`, `user-quota` below
  `total-quota`; the `hub` module passes `HUB_ICE_SECRET` and `HUB_ICE_TTL` instead of the login, and pins an image with
  kiwi-framework 0.35.1 or later in the same release. A call through TURN may drop once its login has run out, so the
  default lifetime should be longer than the calls people make (an hour is short for a long video call).

## Check first

Whether `max-bps` and `bps-capacity` behave as documented in the coturn version the module runs, and what uplink the
masters have (the owner knows).

## Done means

A render test shows the limits; a call between two phones through a hub still connects with video (the owner has a
test hub). Then this file is deleted in kiwi-framework, with a line in the commit message saying where it landed.
