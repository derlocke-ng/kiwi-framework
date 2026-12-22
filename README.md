# kiwi-framework

The engine and the parts of a federated community hub on nostr. It ships nothing a user opens by itself: a **distribution** adds a name, relays and apps and gets a hub. [Armory](https://github.com/derlocke-ng/armory) is the first distribution and the template to fork. Part of the [Kiwi Network](https://kiwi-network.eu).

> [!NOTE]
> Made with the help of AI (Anthropic's Claude, GitHub Copilot) and tested before every release.
> Mistakes can still happen: please [tell us](https://github.com/derlocke-ng/kiwi-framework/issues).

## What is in it

| Folder | What |
|---|---|
| `shared/` | the library every page imports: identity and accounts (`account.js`), relays and sync (`relays.js`, `sync.js`, `store.js`), settings that follow the account (`settings.js`), people (friends, circles, sharing: `people.js`), the private-message inbox (`chat.js`) and what happens to a message after it is sent (`chatlog.js`), moderation (`moderation.js`), proof of work (`pow.js`), i18n and theme (light, dark, the system's, and an accent palette, all per device), the design library (`ui.css`, `widgets.css`, `topbar.css`, `switcher.css`), the registries (`apps.js`), media on Blossom servers (`blossom.js`), CalDAV and iCalendar for the calendar (`caldav.js`), two-factor codes and the vault sealed with a passphrase of its own (`totp.js`, `vault.js`, `vaultstore.js`), SSH keys and certificates and an X.509 CA (`ssh.js`, `x509.js`), "How it works" topics (`how.js`) and the nostr and calendar bundles. Plain JavaScript with JSDoc types and no UI: everything visible is React, in `ui/` |
| `ui/` | the React layer: the runtime (`bootKiwi`, `mountPage`, `mountApp`), hooks over the data layer (`useIdentity`, `useT`, `useAppSettings`, `usePeople`, `useBlocks`, `useHash`, `useUnsynced`, …), the shell (`AppShell`, `AppSettings`), the shared components (`TopBar`, `StatusPill`, `AccountLink`, `Toasts`, `RelayList`), what any handler can open (`confirmDialog`, `pickPeople`, `openMenu`, `toast`), what is new for the person (`useUnread` for badges, notices as toasts and opt-in browser notifications) and `sendAsMessage` to put a link into the chat from any app. Apps use this, never `shared/` below it; a distribution's apps import it as `kiwi-framework/ui` |
| `ui/widgets/` | the widgets apps build screens from: `Markdown` and `MarkdownEditor` (with `useDraft` for saving and conflicts between devices), `ItemList` (checklists and inventories), `Collection` (cards with pinning and search), `Feed` (with `useEvents`, which reads events from the device and the relays), `Modal`, `ImageUpload` and `MediaImage` (photos on the person's Blossom servers: scaled down, stripped of camera metadata, encrypted unless the app says public, checked against their hash when shown). `HowItWorks` shows an app's "How it works" from the topics in `shared/how.js` (one text per piece of technology, a starting list per kind of app) and the app's own lines. Styles in `shared/widgets.css`; every widget is on the gallery page `widgets.html` in `npm run dev` |
| `apps/` | the framework's own apps, React on the widgets, built with Vite for every route a distribution mounts them at: `boards` (shared checklists, inventories and markdown notes; Armory mounts it as Loadout), `notices` (a noticeboard of signed notes with proof of work, votes and reports; DevBoard), `payload` (the file share: a link that waits on the media servers, files to friends and groups in the chat, or straight from browser to browser; Payload) and `pong` (two-player Pong between browsers, found through the relays; pongjs) and `chat` (NIP-17 private messages between accounts, groups with keys handed out by their host, and live rooms that vanish; replies, reactions, edits, pinned messages and conversations, a search on the device, disappearing messages, voice and video calls; Uplink), `feed` (entries with photos for a space, friends, a circle or only me, and diaries: series of entries such as a grow from seed to harvest; Outpost), `market` (Trading Post) `calendar` (a person's CalDAV calendars, Nextcloud first: the coming days, a month, repeating events, reminders) `authenticator` (two-factor codes for accounts elsewhere) and `vault` (a password manager: logins, notes, cards and 2FA codes with a generator, a health report, imports and exports; SSH keys, an SSH CA, an X.509 CA and TLS certificates like kiwi-server's ksslgen), both on one vault per person, on every device of the account, sealed with a passphrase of its own (`ui/vault/`). `AppShell` and `AppSettings` in `ui/` give an app its top bar, language question, footer and settings page. A distribution's own apps are React too: an `apps/<id>/` with a `main.tsx` (what `new-app.mjs` makes) is built the same way |
| `hub/` | the hub pages every distribution gets, in React and TypeScript: start page, settings, account; the service worker template, icon sprite, strings |
| `container/` | a hub as a container: the Dockerfile a distribution copies, nginx's config, the entrypoint that writes `hub.local.json` from `HUB_*` (the relays and policy a deployment decides; the page reads it before it connects). kiwi-modules' `hub` and `nostr-relay` modules run it on a kiwi-node |
| `scripts/` | `build-site.mjs` assembles a distribution's site; `new-app.mjs` scaffolds a React app in a distribution; `app-icons.mjs` draws favicons from the sprite; `vendor.mjs` rebuilds the third-party files; `nostr-relay.mjs` and `relay.cjs` are the local relays for development and tests (the first also as a members' relay that asks for NIP-42), `blossom-server.mjs` the local media server, `caldav-server.mjs` a local CalDAV server laid out like Nextcloud; `blossom-probe.mjs` checks public media servers from a terminal |
| `test/` | unit tests for the library, the browser test harness (`test/e2e/env.mjs`) distributions use for their suites, and the smoke test that builds a distribution from nothing |

## Use it in a distribution

```sh
npm install git+https://github.com/derlocke-ng/kiwi-framework.git#<tag or commit>
```

Pin a release tag (or a commit between releases); `v0.1.0` is the last plain-JavaScript hub, the React hub comes after it. A release is a version bump: when a push to `main` changes `version` in `package.json` and the checks pass, CI tags it `v<version>` and publishes the GitHub release with the commit message as its notes. To run the browser harness (`test/e2e/env.mjs`) a distribution also needs `playwright-core` as a dev dependency; Armory's `package.json` has it.

A distribution is a repository with `distribution.js` (name, relays, the apps it ships and the mounts it shows; an app entry with `framework: 'boards'` is one of the framework's own apps under the distribution's name; `publicRelays` and a mount's `network: 'public'` make a public area beside the hub's own network, `policy.relays: 'locked'` and `policy.requireHub` make a private hub whose relays sit inside its VPN, see `docs/architecture.md`, *Hubs*; `directoryRelays` are where relay lists are published and found, so people on hubs that share no relay reach each other; `spaces` are the communities its boards, feeds and markets serve, each mount naming one with `space`, see `docs/architecture.md`, *Spaces*, and `docs/protocol.md` §12; `standing: { space, days, posts }` says whose likes and reports count there: people a moderator first saw posting in that feed space so many days ago, so a handful of new accounts decides nothing; a mount with `requireAccount: true`, or `policy.requireAccount` for all, is for people with an account and tells anyone else why), `locales/` (its own strings), `apps/<id>/` for each app (a React app on `kiwi-framework/ui` when it has a `main.tsx`, which `new-app.mjs` scaffolds; for a framework app only what is laid over it), and optionally `public/` (files copied over the site root) and `icons.svg` (symbols added to the sprite). Then:

```sh
node node_modules/kiwi-framework/scripts/dev.mjs               # the hub with hot reload, apps under /<id>/
node node_modules/kiwi-framework/scripts/build-site.mjs        # the site in _site/
node node_modules/kiwi-framework/scripts/new-app.mjs outpost "Outpost" sprout
node node_modules/kiwi-framework/scripts/app-icons.mjs         # favicons from the sprite
```

Armory's `package.json` wires these up as `npm run build`, `npm run new-app` and `npm run icons`; copy it.

Framework apps have plain ids and names (`market`, `feed`, `chat`, `blog`); a distribution shows them under its own names through its mounts (Armory: Trading Post, Outpost, Uplink). Every repository and app folder carries a `kiwi.manifest`, the entry format of [kiwi-web-catalog](https://github.com/derlocke-ng/kiwi-web-catalog).

## Working on the framework

```sh
npm install
npm run dev              # the framework's own hub with hot reload at http://localhost:5173
npm test                 # unit tests
npm run typecheck        # TypeScript over ui/ and hub/
npm run lint             # Biome: lint and format (lint:fix writes the fixes)
npm run test:smoke       # a distribution from scratch, with one scaffolded React app, builds
npm run test:e2e         # every widget on the gallery page, then the boards, notices, payload, pong and chat apps on a test hub, a private hub with a public area and an outsider, two hubs that share no relay finding each other through relay lists and link hints, one app mounted twice on two spaces (one with a relay of its own) with a second hub serving the same space, the second secret and the post-quantum envelope (a device key and an account from before get their second secret, settings and the boards' wallet move and leave tombstones, another device is asked for the password, messages travel in an envelope the nostr key alone does not open and are signed with ML-DSA, an unsigned one is marked, friends pin each other's signing key and a key event the pinned key did not sign waits to be accepted, an audience gets its one new epoch, an old client is read and written to as before), the feed (entries for the space, friends and only me with photos, keys handed out and rotated, comments, likes, moderation, 18+ labels, panels over the feed, diaries read in order by friends and by no one else, pins, a mount that asks for an account), the market (listings with photos, searched by keyed labels without a plain word on the relay, the chat with a drafted message, reserved, folded, deleted, the account gate), the calendar against a CalDAV server laid out like Nextcloud, the authenticator (codes as RFC 6238 gives them, a QR code read from a picture, a Google export, two devices and a new passphrase, a backup brought back, 0.26's codes moving into the vault), the password manager (a login with a generated password and a 2FA secret, notes and cards, filters and search, the health report and a stand-in breach service, an import from a browser's CSV, a plain export, two devices, an SSH key ssh-keygen reads and its CA's certificate, an X.509 CA whose certificate openssl verifies and a TLS client trusts, a CSR signed; TLS certificates for host and *.host renewed, self-signed and from another CA, a CA limited to its domains, an old kiwiCA brought in, the health report's expiring certificates), then a scaffolded app, in Chromium against local nostr relays, media servers and a CalDAV server
npm run probe -- nostr.download   # what public media servers do with an upload (needs open network access)
npm run vendor           # after bumping nostr-tools, tsdav, ical.js, qrcode-generator, marked, DOMPurify or lucide-static
npm run build && npm run serve   # the production build at http://localhost:8080
```

The stack is Vite, TypeScript and React 19 for everything visible: the hub pages, the framework's apps and the apps a distribution scaffolds. `shared/` is plain JavaScript with JSDoc types and stays framework-agnostic, so the protocol code never depends on the UI library. The rules (one seam, a short dependency list, the protocol as the product) are in `docs/architecture.md`, *Decided for the long run*. The build still serves `shared/` as plain files at `/shared/`, for apps a distribution builds with tools of their own.

To work on the framework and a distribution together, link it: `npm install ../kiwi-framework` in the distribution, then `npm run dev` there.

Releases are git tags (`v0.1.0`); distributions pin one.

## Documentation

| Page | What it covers |
|---|---|
| [Architecture](docs/architecture.md) | the decisions: nostr, accounts, spaces and mounts, federation, people, moderation, the app kit, the long-run rules and the port to Vite, TypeScript and React; and the roadmap |
| [Protocol](docs/protocol.md) | the wire protocol: every event kind, tag, content format, key derivation and file format, versioned; a new client could be written from it |

If you use a hub or want to run one, kiwi-network.eu explains
[the framework's apps](https://kiwi-network.eu/docs/people/apps/) and
[running your own hub](https://kiwi-network.eu/docs/people/hubs/).

## License

GPL-3.0-or-later. Third-party code is listed in `shared/LICENSES.md`.
