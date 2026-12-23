# The kiwi protocol, version 1

What a kiwi hub reads and writes: every event kind, tag, content format, key derivation and file format the framework and its apps use, as of October 2026. This is the document a new client would be written from if every line of UI code were lost. It is versioned: anything that changes the meaning of an event on a relay bumps the version and gets a migration note at the end. The decision record is in [`architecture.md`](architecture.md); this file states only what is on the wire.

Everything here is a nostr event ([NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md)): `{ id, pubkey, created_at, kind, tags, content, sig }`, Schnorr-signed, published to the user's relay list. Keys are 32 bytes, written as 64 hex characters; `npub`/`nsec` ([NIP-19](https://github.com/nostr-protocol/nips/blob/master/19.md)) only in the UI. Where a NIP exists for a thing, we use the NIP and say so; our own kinds live in ranges nobody else uses.

## 1. Conventions

- **Addressable events** (kinds 30000–39999) are identified by `kind:pubkey:d`; a relay keeps the newest per address. Newest means greater `created_at`, and on a tie the lower `id` wins (NIP-01). Because `created_at` has one-second resolution, a device never signs two events for the same address with the same timestamp: it uses `max(now, last + 1)` per address (`stamp()`), where `last` is the newest `created_at` it has signed **or seen** for that address. Seen counts every version the device has read from its store or received from a relay, so an edit always supersedes what the person was looking at, even when another device's clock runs ahead of this one's; stamping by the local clock alone would let relays and stores drop the edit as older. Clients apply the same rule when merging.
- **Ephemeral events** (20000–29999) are passed on by relays and not stored.
- **Deletion** is a new version of the addressable event whose content is `{ "del": 1, "u": <ms> }` (sealed where the kind is sealed). Tombstones are kept by clients so a deleted thing cannot come back from a relay that missed the deletion. NIP-09 deletion events (kind 5) are not relied on.
- **Sealed content** means the content string is `seal(key, value)`: the JSON of `value` as UTF-8, gzip-compressed when longer than 1024 bytes and smaller compressed (then version 2, else version 1), encrypted with AES-256-GCM under a 32-byte key with a random 12-byte IV and the one-byte version as additional data; the result is base64url of `version (1 byte) | iv (12) | ciphertext+tag`. Nothing but the version byte is readable without the key. A reader unzips no further than a ceiling and drops what goes past it (0.34.3): 1 MiB for what other people seal (space and audience posts, envelopes, groups, rooms), 8 MiB otherwise. Whoever holds a key can seal, and some keys are public (a space's), so a few hundred kilobytes that unzip to hundreds of megabytes would otherwise stop every reader.
- **Derived keys** are HKDF-SHA-256 over a secret with an ASCII label as `info`, no salt, 32 bytes out: `deriveKey(secret, label)`.
- **The self key** is `deriveKey(sk, "wjs/self")`: what a user seals things to themselves with (settings, wallets).
- **Timestamps** in content (`c`, `u`, `created`, `at`) are milliseconds since the epoch unless the field is a nostr `created_at`, which is seconds. The `wjs` prefix in labels and storage keys is historical and part of the protocol; it does not change.

## 2. Identity

A user is a nostr key pair. Every browser starts with a key of its own (the **device key**). An **account** makes one key available on every device without a server:

```
name      = trim(NFKC(username)).toLowerCase(), matching ^[\p{L}\p{N}][\p{L}\p{N}._-]{2,39}$
password  = NFKC(password), at least 10 characters, without the username, and at least 50 bits by shared/strength.js (0.35)
salt      = sha256("wjs/account/v1|" + name)
dk        = scrypt(password, salt, N=2^16, r=8, p=1, dkLen=64)
lookupSk  = dk[0..32)        lookupPk = pubkey(lookupSk)
wrapKey   = dk[32..64)
```

| | |
|---|---|
| kind | **30790** (addressable) |
| author | the user's key (`sk`'s pubkey) |
| tags | `["d", lookupPk]`, `["v","2"]` |
| content | `seal(wrapKey, { "v": 2, "sk": <user secret key hex>, "alias": <name>, "root"?: <the second secret, 64 hex> })` |

Login is one request for two addresses: `{ kinds: [30790], "#d": [lookupPk] }` and what the lookup key itself has written, `{ kinds: [30790], authors: [lookupPk] }` (the signpost, and the first form at `d` = `account`, v1: authored by the lookup key, content `{ "v": 1, … }`), newest first; the first event that opens with `wrapKey` wins, and in today's form it must be authored by the key it holds. Nobody who lacks both username and password can compute `lookupPk`, so nobody can squat or overwrite an entry, and names need not be unique, since a different password is a different lookup key. Anyone who has seen the entry can put events of their own under the same `d`, though, and a relay hands over its newest few hundred; the signpost (below) says which one is meant. The entry can be found all the same: in today's form it is authored by the user's key, so whoever knows the npub fetches `{ kinds: [30790], authors: [<pubkey>] }`, and the username is often the name people see. Whoever has the entry can try passwords on it offline, each guess costing one scrypt at N = 2^16. That cost and the password are the whole defence: since 0.35 a client refuses a password for an account (a new one and a change) that contains the username or that `shared/strength.js` puts under 50 bits (four random words from its list, or about ten random characters of mixed kinds, pass), and a sign-in with a weaker one says so once. Until 0.35 any ten characters were taken, and this page said the entry could not be found. Creating an account first fetches both addresses and refuses if an event opens to a different key.

**The signpost** (0.38.3). Beside the entry lies a second event of kind 30790, authored by `lookupSk` with `["d","who"]` and `["v","2"]`, whose content is `seal(wrapKey, { "v": 2, "pk": <the user's pubkey> })`. Only the password gives the key that signs it, so nobody can put anything in its place. A sign-in asks for everything the lookup key has written along with the entry; when no entry among the answers opens, it asks for the one by the author the signpost names, and for an account without a signpost it reads the address further back on each relay (up to twenty pages of 500). An account from before 0.38.3 gets its signpost with the next sign-in. A relay that does not take it is no failure.

**Retiring a password.** The user's key authors today's entry, so it can replace it: an empty event at the same address with `["retired","1"]` (newest wins on every relay), followed by a kind **5** deletion with `["a", "30790:<user pubkey>:<lookupPk>"]`. A password change publishes the new password's entry and retires the old; a sign-in with a first-form entry republishes it in today's form and retires the first form (an empty event and a kind 5 signed by the lookup key, which only that sign-in holds). An empty entry opens nothing.

**Proof of work on a sign-up.** A hub whose relay lets only its members write (kiwi-modules' `nostr-relay` with `members`) takes a new account entry from anyone as the sign-up when it carries [NIP-13](https://github.com/nostr-protocol/nips/blob/master/13.md) proof of work: `["nonce", <n>, <bits>]` and an id with that many leading zero bits. The hub names the bits in `policy.registerPow` (`hub.local.json`, `HUB_REGISTER_POW`, the relay's `register_pow`); a new account's entry and a password change's carry it, nothing else changes.

Keys travel in other forms: `nsec`, 64 hex characters, or an `ncryptsec` ([NIP-49](https://github.com/nostr-protocol/nips/blob/master/49.md), log n = 16) for an encrypted export.

**The second secret** (0.33, §17). 32 random bytes that belong to the key and that nothing public is computed from; what a person seals to themselves and their post-quantum key come from it (`HKDF-SHA-256(root, info = "wjs/root/<label>")`). A device key is made with one. An account keeps it in its entry (`root` above), so it is written when the password is in hand: with a new account, at a sign-in or a password change of an account that has none, or when the person enters the password for it. An entry without `root` is an account from before 0.33; a client must not make a new one for a key that shows it has one already (a key event of §17, or settings in the second form of §3): it asks for the password instead, and when the entry has lost it (an old client wrote the entry), a device that holds it puts it back with the next password change. With a key it travels as a second token: `<nsec | hex> <64 hex>`, or a file's two lines, each an `ncryptsec` under one password.

## 3. Settings that follow the account

| | |
|---|---|
| kind | **30791** (addressable) |
| author | the user |
| tags | `["d", <namespace>]` |
| content | `seal(selfKey, <object>)` |

One event per namespace. Namespaces and their keys today:

| `d` | keys |
|---|---|
| `suite` | `theme` (`"light"` \| `"dark"` \| unset), `lang` (a language code the hub ships), `hiddenApps` (mount ids), `appOrder` (mount ids in the person's order; empty or unset: the hub's), `mediaServers` (media server base URLs, first choice first; unset: the hub's, §9) |
| `people` | see §5 |
| `loadout` | the boards app's own preferences |
| `devboard` | `saved` (addresses), `type` (`"hiring"` \| `"available"`), `contact` |
| `feed` | `audience` (the usual choice for a new entry), `pinnedDiaries` (the addresses of the diaries the person follows, pinned to the top of the Diaries tab, the newest pin first, at most 100; §13) |
| `vault` | `keys`: the vault's key, wrapped under its passphrase (§16); `earlier`: records another one took the place of, `[{ "record", "at" }]`, at most 3; `removed`: the ids of vaults the person removed, at most 10; `breachCheck` (the password manager's breach check, off unless true) |
| `authenticator` | `vault`: 0.26's codes in the vault's first form, until they move (§16) |
| `audiences` | the epochs of the person's audiences, whom each key went to, and the keys others gave them (§13) |
| `pq` | `pin:<pubkey>`: `{ "s": <SHA-256 of the signing key pinned for that person, hex>, "at": <when> }`; `seals:<pubkey>`: the same shape, the signing key a friend first sealed and signed a note to this account with (§17, 0.34.4) |
| `calendar` | `server` (the CalDAV address: a path on the hub such as `/remote.php/dav/`, or an http(s) address), `username`, `password` (an app password), `hidden` (calendar URLs not shown), `calendar` (the one new events go to), `reminder` (minutes before, the usual choice); §15 |

A client merges by the addressable rule and caches the last object locally so screens draw before relays answer. Unknown keys are preserved on write.

**What counts as a relay's answer** (0.34.2). A device that has just signed in holds none of the account's settings for a moment. Whatever a client does by itself with a namespace (reading an old sealed note against it, §5; handing a group a new key, §7b) waits until the relays the device is connected to have answered the subscription for that namespace with `EOSE`, and what they sent is stored and applied. A wait that ran out is not an answer: a library that reports "end of stored events" by itself after a few seconds (nostr-tools does after 4.4 s) must not be taken for the relay. A value that must never replace another, the vault's `keys` (§16), is written only after that answer, only if the namespace holds no such value at the moment of writing, and is not kept for a later attempt when it could not be written.

**The second form** (0.33). With the second secret (§2) a namespace lives at `["d", "<namespace>/2"]`, content `seal(HKDF(root, "wjs/root/self/v1"), <object>)`; a namespace's name never ends in `/2`. A device that holds the secret reads and writes the second form only. Once its relays have answered, what it finds in the first form and not in the second it publishes in the second, and then replaces the first with a tombstone, `seal(selfKey, { "moved": 2, "u": <ms> })`; it does the same for every namespace of the key, also those no page has open, and again whenever something other than a tombstone turns up in the first form. A device without the secret that sees a tombstone, or any event in the second form, knows the key has a second secret: it writes nothing to either form and asks for the secret (§2). The second form has an address of its own because a client that cannot open the newest event of an address publishes its cached copy over it. A device whose second secret gives way to the account's (two were made at once) keeps the old one, reads what is sealed with it and publishes it again under the one that counts; a device that cannot open the newest event of the second form writes nothing there until that has happened, or the person tells it to publish its own copy.

## 4. Blocking and reporting

**Block list**: a [NIP-51](https://github.com/nostr-protocol/nips/blob/master/51.md) mute list, kind **10000** (replaceable), with no public tags. The private part is the content: NIP-44 v2 encryption, with the conversation key of the user's own key pair (`getConversationKey(sk, pk)`), of the JSON array of tags `["p", <pubkey>]` or `["p", <pubkey>, <reason>]`. Other NIP-51 clients read the same list; relays and other people learn nothing. Apps check it before showing a post, accepting a message, a friend request or a share.

**Report**: [NIP-56](https://github.com/nostr-protocol/nips/blob/master/56.md), kind **1984**. Tags `["p", <pubkey>, <type>]` and, when about one event, `["e", <id>, <type>]`; apps that report addressable events add `["a", <address>]` and `["k", <kind>]`. Types: `spam`, `illegal`, `impersonation`, `nudity`, `malware`, `profanity`, `other`. Content is an optional note, at most 500 characters. A report may carry NIP-32 tags asking for a mark instead (§13, *Marks*). Reports are public and signed; relay operators act on them, and clients may hide what many trusted people reported. Whose reports count on a hub's spaces, and a moderator's ban, are in §12.

## 5. People: friends, circles, sharing

Everything private between two people travels as a [NIP-59](https://github.com/nostr-protocol/nips/blob/master/59.md) gift wrap: a **rumor** (unsigned event) inside a **seal** (kind 13, signed by the sender) inside a **gift wrap** (kind **1059**, signed by a throwaway key, `["p", <recipient>]`, `created_at` randomised up to two days back). Relays see only that some key received a wrapped note. An inbox asks for `{ kinds: [1059], "#p": [me], since: now − 30 days }`.

Rumors carry `["p", <recipient>]` and JSON content:

| rumor kind | content | meaning |
|---|---|---|
| **7801** friend request | `{ "name": <sender's alias> }` | asks to be friends |
| **7802** friend accept | `{ "name": <alias> }` | friends now, both ways |
| **7803** friend remove | `{}` | not friends any more |
| **7804** share | `{ "app": <app id, ≤ 32 chars>, "payload": <object> }` | something for one of the recipient's apps; `payload.url` is what a notice opens |
| **14** private message ([NIP-17](https://github.com/nostr-protocol/nips/blob/master/17.md)) | the text, plain (≤ 4000 characters) | the chat: wrapped once for the reader and once for the writer's own key, so the writer's other devices hold the conversation too; a device unwraps each wrap once and keeps the message in its store's `chat` table |
| **15** file message ([NIP-17](https://github.com/nostr-protocol/nips/blob/master/17.md)) | the file's URL | a file in the chat, wrapped like a message: the file is encrypted on the sender's media servers (§9, *Files in messages*), the rumor carries `file-type`, `encryption-algorithm` (`aes-gcm`), `decryption-key`, `decryption-nonce`, `x`, `ox`, `size`, `dim`, and `file-name` (ours) |

Friendship is mutual and symmetric: a request answered by an accept makes both sides friends; two crossing requests are an acceptance; a request from someone already a friend is answered with an accept again; a remove drops the friend on both sides. Each wrap is processed once (`seen`, the last 500 ids), and only once the relays have answered about the recipient's settings: a device that has just signed in holds old wraps before it holds the lists below, and must not read the one against an empty copy of the other (0.34.1). A friend note (7801 to 7803) older than the last one applied from that person, by its own `created_at`, or that same note again, is dropped; so is a share older than that note (`since`). The recipient's state is the `people` settings namespace (§3):

```
friends   [{ "pk", "name", "since" }]
incoming  [{ "pk", "name", "at" }]      requests waiting for me
outgoing  [{ "pk", "at" }]              requests I sent
circles   [{ "id", "name", "members": [pk] }]   named groups of friends, private
shares    [{ "id", "app", "from", "name", "payload", "at" }]   the last 100, until an app consumes them
seen      [event id]
since     { <pubkey>: "<created_at>:<first 16 hex of the rumor's id>" }   the last friend note applied from each person (0.34.1)
```

Shares go only to friends; a share from a non-friend or a blocked key is dropped. Loadout shares `{ "type": "board", "url", ... }` (a board link with the keys of the chosen role); Payload a transfer link.

## 6. Boards (Loadout): lists, inventory, notes

A **board** is its own key pair. Whoever holds the board's secret key `w` can write; whoever holds the read key `k = deriveKey(w, "wjs/loadout/read")` can read. The board's public key `pub = pubkey(w)` is its identity. A link carries the role: `<app url>#/b/<pub>?w=<w>` to edit, `<app url>#/b/<pub>?k=<k>` to view.

Board events are signed by `w` and sealed with `k`:

| kind | `d` | content (sealed) |
|---|---|---|
| **30701** info | `info` | `{ "v": 1, "type": "list" \| "note", "title", "mode": "check" \| "count", "created" }` |
| **30702** item | item id (random, base64url) | `{ "t": <text>, "d": 0 \| 1 (done), "q": <quantity or null>, "o": <order>, "c": <created ms>, "u": <updated ms> }` |
| **30703** doc | `body` | `{ "md": <markdown>, "u": <updated ms> }` |

A board is `type: "note"` with one doc, or a list whose `mode` is `check` (to-do, groceries) or `count` (inventory). Deleting an item, the doc or the board writes `{ "del": 1, "u" }` to that address.

The **wallet** is the user's own list of boards, one event per board, sealed to the self key:

| | |
|---|---|
| kind | **30700** (addressable) |
| author | the user |
| `d` | `sha256("wjs/loadout/wallet|" + pub)` as hex, first 32 characters |
| content | `seal(selfKey, { "pub", "w" or null, "k", "type", "title", "mode", ... })` |

A device signed in as the user subscribes to `{ kinds: [30700], authors: [me] }` and gets every board on every device; a board someone shared arrives as a share (§5) and is added to the wallet.

With the second secret (0.33, §2) an entry is in the wallet's second form: `d` = the first 32 hex characters of `HKDF(root, "wjs/root/wallet/v1|" + pub)` (so nobody else can tell which board a slot holds), content sealed with `HKDF(root, "wjs/root/self/v1")`. A device that holds the secret writes that form, and once its relays have answered moves each entry it finds in the first form, leaving `seal(selfKey, { "moved": 2, "u": <ms> })` in the old slot. Which form an entry is in is told by the key that opens it.

## 7. Notices (DevBoard): a public noticeboard

Public, signed, rate-limited by proof of work ([NIP-13](https://github.com/nostr-protocol/nips/blob/master/13.md)), expiring ([NIP-40](https://github.com/nostr-protocol/nips/blob/master/40.md)).

| | |
|---|---|
| kind | **30810** (addressable) |
| tags | `["d", <note id>]`, `["expiration", <unix seconds>]`, `["t", <tag>]…`, `["nonce", <n>, <target bits>]` |
| content | `{ "type": "hiring" \| "available", "title" ≤ 80, "text" ≤ 300, "tags" ≤ 10 × 24, "rate" ≤ 60, "contact" ≤ 200 }` |

Rules a client enforces on what it shows, whatever a relay accepts: the id has at least **16** leading zero bits and the nonce tag targets at least that; the expiration lies after `created_at` and at most 31 days after it; at most 3 live notes per key are shown in full (the rest collapsed); a note dated more than 15 minutes after the reader's clock is not shown until its time (0.34.3; its writer chooses the date its lifetime counts from); contact details are shown on request only. Deleting a note writes `{ "del": 1 }` with a one-day expiration to the same address.

**Votes** are [NIP-25](https://github.com/nostr-protocol/nips/blob/master/25.md) reactions, kind **7**, with tags `["e", <note id>]`, `["p", <author>]`, `["a", <address>]`, `["k", "30810"]`, content `+` or `-`, and an empty content to take a vote back; the newest reaction per voter and note counts. **Reports** are §4 reports with the `a` and `k` tags. Votes and reports need **8** bits of proof of work. A client subscribes to `{ kinds: [30810], since }` and `{ kinds: [7, 1984], "#k": ["30810"], since }`.

## 7b. Groups (chat)

A group is a key pair. Its pubkey is where its events live and its secret (`w`) signs them, so relays see one anonymous author; the content of every event is `seal(k, <inner event>)` with the group's current read key `k`, and the inner event is signed by the member who wrote it (`verifyEvent` on open), so members see who. Kinds: **30720** `GROUP_INFO` (addressable, `d` = `info`; inner content `{ "name", "host", "closed", "open" }`, believed only when the inner signature is the host's, who is named in the invite link), **7820** `GROUP_MESSAGE` (inner content the text, ≤ 4000 characters, with an `["ms", <0–999>]` tag for order within a second), **7821** `GROUP_JOIN` (`{ "name" }`), **7822** `GROUP_LEAVE`, **7823** `GROUP_KICK` (`{ "pk" }`, host-signed). Membership is what was announced: joins minus leaves and kicks. **Who counts** (0.35): a member's device holds the group's secret and every read key it was given, so a removed member can still sign, seal and post; what they post no longer counts. Every inner event carries `["h", <group pub>]`; one naming another group is dropped, and once a device has seen a host-signed info or kick with the tag, an untagged info or kick of that group is dropped too (devices before 0.35 do not tag; their messages are still read). A kick's content is `{ "pk", "after": <key id of the read key the host makes next> }`. A join after a kick counts only when it was sealed with that key or a newer one, which only someone let back in has been given, and a removed person's messages, changes and call steps dated after the kick are dropped. A device takes the kick of itself only when it does not hold `after` (a kick without `after`, from before 0.35, only when it is not older than the device's own join by more than ten minutes). Inner events dated more than ten minutes ahead of the device's clock are left unread, and taken by a later read once their time has come. The host's last info (`at`, `open`, `expire`) is kept in the group's entry, so an older info put back on the relays changes nothing. Membership is read first: when a device reads a group's history again, joins, leaves, kicks and info come before messages, and messages wait until the relays have answered about the group. Until 0.35 a removed member could post, send a fresh join and be handed the next key, and a host's "group closed" could be copied from one group into another of the same host.

Neither key is in the invite link: `#/group/<pub>/<host>/<invite token>/<name>`. Opening it **knocks**: a rumor of kind **7824** `GROUP_KNOCK` (`{ "pub", "invite", "name" }`) gift-wrapped to the host (§5). The host admits (or, when the group is `open` and the token is current, their device admits by itself) by sending a rumor of kind **7825** `GROUP_KEYS` (`{ "pub", "w", "k", "host", "name" }`) wrapped to the person; a member who invites friends sends them the same. A device accepts keys from the host, or from a friend. Keys answering the device's own knock put it in the group at once; keys arriving unasked (a friend or the host inviting) wait as an **invitation** the person says yes or no to. Keys for a group it already holds count as a **re-key** when they come from the host and the device does not hold that `k` yet (0.34.2): with `n` in the rumor (which key of the group this is, by the host's count, from 1) the key is the new one when `n` is greater than the count of the key held, and without `n` when the rumor's `created_at` is not before the time the held key was handed over; an earlier key is kept for reading and never written with. A rumor of this kind from the device's own key is ignored, and since 0.34.2 no copy is sent to the sender's other devices: they have the keys from the account's settings. (A device that had just signed in was handed a month of such rumors, newest first, and until 0.34.2 ended up writing under the oldest key.) A **live room** is offered the same way: kind **7826** `ROOM_INVITE` (`{ "secret", "name" }`) wrapped to a friend, who opens the room from the invitation; the secret never has to travel as a link. When someone leaves or is removed, the host makes a new `k`, sends it to everyone still in, and republishes the info under it; members keep every `k` they were given and open with the newest first. Whether a new key is due is read from the state of the group, not from the leave arriving (0.34.2): somebody who had joined or been let in at the present address has said that they leave and is not in again, or the host's entry names somebody still to be put out (`putOut`). A device of the host's looks at it once the account's settings are answered for (§3) and the relays have answered about the group, and does it once; a device that was not there when it happened does it on its return. (From 0.34.2 to 0.38.1 the entry held whose leaving the present key came after, `out` and `outAt`, and compared dates: whoever left with a date in the past or the future kept the group from getting a new key.) A host with the second secret (§2) derives the next key, `HKDF(root, "wjs/root/group/v1/<group pub>/<key id of the present k>")`, so two of its devices make the same key; without the secret it is derived in the same way from the host's own key (`no-second-secret/group/v1/…`; random until 0.38.2). The entry also holds `kn` (the count of the present key) and, on a member's side, `kat` (the `created_at` of the rumor that handed it over). On the host's side, `kq` names the present key (its key id) while only post-quantum envelopes have carried it: a new group starts with it, a plain hand-out clears it. A group whose key went out in a plain wrap (every group's before 0.33, and one handed since to someone without a key) gets a new key from its host once every other member has a post-quantum key, in envelopes, and then `kq` names that one. The host tries at most once a day per group (`kqTry`), so a hand-out that falls back to a plain wrap again does not turn into a key a minute (0.36). Closing is the info with `closed: true`: every member's device drops the group. The groups a person is in and the knocks they wait on are in their account's settings (kind 30791, `d` = `chat`), the knocks waiting for the host (`requests`: `{ "pub", "pk", "name", "at", "old"? }`, `at` the knock rumor's `created_at`, `old: 1` for one with a link that has been reset; on every device of the host's, since a device reads a wrap once; at most 50 a group with the present link and 10 with an older one, first come first kept, so a crowd of made-up people pushes nobody out) and the knocks the host answered (`answered`: `<group pub>:<pubkey>:<at>`, let in or declined, the last 300), so a device reading an old knock for the first time does not bring it back, while a later knock asks again. Knocks are told to the host on every page of the hub, once per knock and device, and the person who knocked is told when the keys answering it arrive (0.32.1).

**A group moves when someone goes** (0.38). Until then the one who had gone still held the group's secret `w`: they could post messages dated before their removal, which every device took as said in time, and fill the address everyone was reading. Now the host makes a new `w` together with every new `k`, so the group has a new address that only those still in know:

- The group's id stays what it was: `pub`, its first address, in links, in `["h", <pub>]`, in the store and in the settings. The entry names the present address (`at`, absent at the first one), the addresses left (`past`, at most 20), whom the present keys are still to reach (`due`; `owe`: how many moves each of them has missed), the address just left until it has been told (`was`), the people let in who have not come yet (`let`) and the people put out (`barred`: `{ <first 16 hex of a pubkey>: <when> }`). A host with the second secret derives the secret, `HKDF(root, "wjs/root/group-at/v1/<pub>/<key id of the present k>")`, as it does the read key.
- The first word at the new address is the host's: kind **7827** `GROUP_MOVE`, `{ "from": <address left>, "key": <key id of the read key used there last>, "b": <batch>, "i", "n": <this part of n>, "ids": <the ids of the old address's events the host vouches for, 64 hex characters each, joined>, "members": [[<pubkey>, <name>, <since>], …] }`, at most 400 ids and 150 people a part, the newest 8000 ids and in any case the earlier `GROUP_MOVE` events. It says who is in; at a later address membership starts from it, not from joins.
- Of an address the group has left, a device reads what the list names, by id, and nothing else. It does not subscribe to it again, and a new device fetches the history by the ids. What a device had taken from someone gone that is not on the list is dropped when it arrived in the last ten minutes before the move or later.
- `GROUP_KEYS` for a moved group carries `at` and, when a move hands them out, `m: 1`. When everyone has them the host says at the old address that the group moved (an info with `moved: true`) and writes nothing more there. A member's device that sees this, or its own removal, without having been handed keys asks: a `GROUP_KNOCK` with `ask: 1`, answered by the host's device for someone who is in or was let in. What a member wrote that the host had not received yet, their own device says again at the new address.
- A join, a leave, a kick, an info and a move carry `["at", <the address they are said at>]` inside, beside `h`, and count only there (at the first address the tag may be missing), so an old join or an old word of the host's cannot be copied from one address to the next. A message at a later address by someone who has not been seen to be in is held back until they are.
- Someone put out is not let in by a group that is open to anyone with the link; only the host lets them in again. A device whose person left says so again at the new address when it is handed keys by a move.

- Whoever was in a group can ask relays to delete what lies at an address it has left (they hold its secret), and some relays forget by themselves. So a device of the host's looks once a day (0.38.1): it asks each relay for the host's word at the present address together with up to 80 of the old events, and a relay that hands over the first has answered. When one of the old events is on none of them, it says what this device has and the present address does not yet, once more: kind **7828** `GROUP_PAST`, `{ "names": { <pubkey>: <name> }, "events": [<message or change as its writer signed it>, …] }`, signed by the group's present address and, inside, by the host, at most 32,000 characters of messages each and 40 events a day, the newest first. Each is sealed with the read key its messages were sealed with, so someone let in later still reads nothing from before their time. A reader takes only events whose writers' signatures hold and that name this group; calls, disappearing messages and what its writer deleted are not said again.

**A group under strain** (0.38.2). What the rules above did not say, and a busy group, two devices of the host's or a member who bends the rules made of it:

- **The host is proven by the id.** A new group's first secret is made from the host's key and 32 random bytes (`r`, as hex): `sha256("wjs/group/host/v1|<host pub>|<r>")`. Whoever has `r` can check that the group's id belongs to that host. `r` is in the entry, in `GROUP_KEYS` and, as `["r", <r>]`, inside what the host signs apart from messages. Keys that carry an `r` which does not prove the host they name are dropped; a device that was told of another host takes the proven one. Groups from before have no `r`. The count `n` and the older keys in `GROUP_KEYS` are believed only from the host: a member who brings a friend in could name a count no later key reached, and the friend stayed behind.
- **Who is out stays out.** The host's word on a move carries `"barred": [<first 16 hex of a pubkey>, …]` (the newest 100). Whoever it names is not in and is not read at that address, also when a member hands them the present keys. When the host lets one of them in again, a `GROUP_MOVE` without `from` says so: `{ "back": [<16 hex>] }`. A removal also changes the invite token.
- **Who is in is not guessed.** A relay answers with its newest few hundred events. A device asks for who is in (30720, 7821 to 7823, 7827, 7828) apart from what was said (7820), and when a relay hands over many, for the older ones, a page at a time and one relay at a time, up to 20 pages (4 of messages for whoever is not the host). A device of the host's that does not have all parts of the host's word at the present address makes no new key; it says the removal only. When that word is on no relay any more, who is in a group of up to 30 is read from the entry (`in`).
- **Leaving.** Any leave by somebody who was in counts, whatever its date; one by somebody nobody knew counts for nothing. At most five moves an hour are made for people who leave; a removal is not held up by that.
- **What comes in between.** `GROUP_KEYS` may carry `"older": [[<k>, <address>], …]`, the newest first: the keys and addresses of moves the reader was to be told of and may not have been. A knock with `ask: 1` names the key its writer has (`kid`), and is answered with the ones since. Somebody let in who does not come is handed the keys of one more move and not of the next (`letOld`); until then the host sees them listed.
- **Two copies of an entry.** When a device's settings are replaced by another's, the entry further on counts: the higher `kn`, then the lower address, whichever device wrote last; `left` counts for a group unless it was joined after. What is known better is written again.
- **Disappearing messages.** The earlier of the two expirations, outside and inside, counts, and a message wrapped again without the outer one is dropped when the inner has passed. The word that a group has moved (`moved: true`) says nothing else: it does not turn the timer off.
- **A wrap is read when what it brought is kept.** A device marks a gift wrap as read after the knock, the keys or the audience key in it has been stored.
- **Names.** Members whose names look alike (case, spaces and invisible characters aside) are shown with the first four digits of their key; the host keeps the plain name.

What this does not do: someone removed during a call in the group stays in that call until it ends. A member can invite made-up people, and the host's device hands each of them keys. And between a deletion and the host's next look, a device that signs in does not get the old messages; and what no device of the host's has cannot be said again. After somebody leaves by themselves, the group moves when a device of the host's is next online. A device from before 0.38 stays at the old address until it is updated, and then asks for the keys.

## 7c. After a message is sent: replies, reactions, edits, pins, deletions, disappearing messages (chat, 0.30)

What happens to a message after it is sent travels the way the message did: in a conversation, as a rumor in the same two gift wraps (§5, NIP-17; `["p", <the other person>]`, `["ms", <0–999>]`); in a group (§7b), as a **7820** event like a message to the relays, whose inner event, signed by the member, has the kind below. A relay cannot tell a reaction from a message. Every change names its message with `["e", <message id>]` (the rumor's id in a conversation, the inner event's in a group) and is believed only as follows:

| kind (rumor, or inner event) | content | who may | what it does |
|---|---|---|---|
| **14**, **15**, inner **7820** with `["e", <id>]` | the message | anyone in the conversation | a **reply** to that message (NIP-17's tag) |
| **7** (NIP-25) | one emoji (`+` reads as 👍, `-` as 👎), ≤ 32 characters; `["k", "14" \| "15" \| "7820"]` | anyone in the conversation | a **reaction**; one a person, their newest counts; the last `e` tag is the message |
| **7830** | the new text, ≤ 4000 characters | the message's writer | an **edit**; the newest by the writer is shown, marked as edited (not for files) |
| **7831** | `pin` or `unpin` | anyone in the conversation | the message **pinned** above the conversation, or taken down; the newest per message counts |
| **5** (NIP-09) | `""`; `["k", <the kind deleted>]`, one or more `e` | the writer of what it names | a **deletion**: a message (shown as deleted, its text, file and edits erased on every device that knows this), or the writer's own reactions (taking a reaction back) |

Changes arrive in any order, before their message or long after; a device keeps them beside the messages and applies them when it shows a conversation, so the order does not matter. A deletion that comes first leaves the message erased the moment it arrives; an edit of something deleted is not kept. A client that knows none of this still shows the messages; another NIP-17 client may show reactions and replies, and may keep a deleted message.

**Disappearing messages.** In a conversation, kind **7832** (`{ "seconds": <0–2419200> }`, 0 for off) sets the conversation's timer for both sides; the newest setting by either side counts, and each leaves a line in the conversation. In a group, the host's info (§7b) carries `"expire": <seconds>`. While a timer is on, a message carries NIP-40's `["expiration", <now + seconds>]` on the rumor (or the inner event) **and** on both gift wraps (or the outer 7820 event), so relays that keep to NIP-40 drop them, and a change to an expiring message carries the message's expiration. A device does not take an event whose expiration has passed, and forgets expiring events, messages and changes when their time is up (every 30 seconds, and hides them at once). Anyone could still have kept a copy (a screenshot, another app, a relay that ignores NIP-40).

**Calls** (0.31). A call's steps travel like a change: a rumor of kind **7833** in the conversation's wraps, or a member's inner event of kind 7833 in a group's 7820, with the content `{ "id": <32 hex>, "at": <the ring's time>, "ms": <its millisecond, 0–999>, "caller": <hex key>, "video": <bool>, "action": "ring" | "answer" | "decline" | "cancel" | "end", "secret"?: <the room's secret, ring only>, "duration"?: <seconds, end only> }`. A step dated more than five minutes after the reader's clock is dropped, and one dated less far ahead counts from the reader's now (0.34.3: a ring rings for 45 seconds from its time, and one dated a year ahead rang until it was answered). A ring is believed only from its caller; the others from anyone in the conversation. Every device keeps one line per call (id `call:<id>`), the furthest step winning (ringing, answered, missed or declined, ended) whatever the order they arrive in; a ring older than 45 seconds that nobody answered or called off is shown as missed. A device rings for a friend's call, or a call in one of its groups, while the ring is fresh; a stranger's call is only a line. The media find each other in a **room** of §8 named by the call's secret (presence 21700, signals 21701, ephemeral, sealed to the room's key, under a key per visit), where the signals carry `{ "type": "call-offer" | "call-answer", "sdp" }`: of each two in the room, the one with the lower visit key offers, an audio and a video transceiver both ways (the camera can come on later without a new offer), the SDP with its ICE candidates gathered. The media then go straight between the browsers, encrypted by WebRTC (DTLS-SRTP); a group call is a mesh of up to six. ICE servers: the hub's `ice` (RTCIceServer objects in its config or hub.local.json, `HUB_ICE` in the container; a TURN server for networks that allow no direct path), else public STUN servers. With the conversation's timer on, a call's steps carry its expiration like a message.

**Pinned conversations** (which conversations and groups come first in the chat's lists) are the person's own: `pinned` in the account's chat settings (kind 30791, `d` = `chat`), the last pinned first. The **search** runs on the device over what it holds; nothing is sent.

## 8. Live rooms (Payload, pong, chat)

**Chat rooms** are on nostr already: a room is named by its link's `#secret`; its public id is `sha256("wjs|room|chat|" + secret)` as hex, and its key is `HKDF(secret, "wjs/room/chat")` (`shared/events.js` `deriveKey`). A message is an **ephemeral** event of kind **21710** with `["h", <room id>]` and content `seal(key, { "nick": <≤ 24 chars>, "text": <≤ 2000 chars> })`; presence is kind **21700** with the same tag and `seal(key, { "nick" })`, sent on entering, every 30 s, when someone new appears and on returning to the foreground (someone silent for 75 s has left); `{ "nick", "hello": true }` is the first ping of a visit (and the one on returning), which the others answer with a ping of their own so the newcomer's list fills now; `{ "nick", "bye": true }` says the person left, so the others drop them at once. A tab keeps its visit key and name in session storage, so a reload brings the same person back, not a newcomer beside a ghost. Each visit signs with a key made for it, so relays learn no identity; relays pass ephemeral events to the room's subscribers and store nothing, so a room has no history. Anyone with the link is in the room; there is no account.


**Payload's direct transfers and pong's games** (0.25, `shared/p2p.js`) find each other the same way and then talk over a WebRTC data channel. The link's `#secret` (16 random bytes, base64url) names the room: its id is the first 22 characters of `base64url(sha256("wjs-p2p-1|room|" + secret))`, its key AES-256-GCM `sha256("wjs-p2p-1|key|" + secret)`; `seal` is a 12-byte IV followed by the ciphertext and tag, base64url. Every event is ephemeral, carries `["h", <room id>]` and is signed by a key made for the visit, which is the peer's id:

| kind | content (sealed) | tags |
|---|---|---|
| **21700** presence | `{ "role", "name", "meta", "t": <ms> }`, every 5 s and at once when someone new appears; `{ …, "bye": true }` on leaving; a peer silent for 16 s has left | `h` |
| **21701** signal | `{ "type": "offer" \| "answer" \| "relay" \| "bye", "cid", "sdp"?, "to": <peer>, "t" }` (older than 90 s: ignored) | `h`, `["p", <peer>]` |
| **21702** data | one part of a frame: `frame({ "s": <frame no.>, "i": <part>, "n": <parts> }, <≤ 24 KB of the frame>)`, where a frame is a 4-byte header length, a JSON header and the bytes | `h`, `["p", <peer>]`, `["c", <channel id>]` |

A peer offers WebRTC (`offer`/`answer`, the SDP with its ICE candidates gathered); when that fails, or the person chose *through the relays*, it says `relay` and both send frames as 21702 events, put together again by `s`. Payload's frames are its pieces (64 KB, each checked against its SHA-256; a missing or damaged one is asked for again). Since 0.35 a peer keeps account of at most 32 others in a room, answers someone new no more than once a second however many arrive, answers at most 16 connections that others started (2 from one peer) and gives up on one that does not open within twice its connection time (24 seconds), and keeps at most 8 relayed frames of a channel unfinished (the oldest goes); a frame's part count must match its first part's. A direct transfer's manifest is checked before anything is asked for: 1 to 500 files, each named, at most 4 GB, with the piece count its size gives; a manifest that fails is said so, and the page stops reconnecting. Until 0.35 anyone with a room's link could have a page answer connections without end. pong's open-games **lobby** is kind 21700 with `["h", hex(sha256("wjs-pong-lobby-1"))]` and a plain `{ "name", "secret", "t" }` (a listed game is public by its host's choice), every 4 s while listed, `{ "bye": true }` when it is not.

## 9. Files

**Backup** (what the hub's settings page exports and restores): a JSON file

```
{ "kind": "wjs-backup", "v": 1,
  "kdf":    { "name": "PBKDF2", "hash": "SHA-256", "iterations": 600000, "salt": <base64url> },
  "cipher": { "name": "AES-GCM", "iv": <base64url> },
  "data":   <base64url ciphertext> }
```

The key is PBKDF2-SHA-256 of the NFKC passphrase; the plaintext is the JSON payload `{ "app": "kiwi", "v": 3, "created": <ISO 8601>, "identity": { "sk", "pk", "alias", "created" }, "events": [<every event this device holds>] }`. Restoring adopts the identity and republishes every event, so a backup repairs relays as well as devices. Older files with `"kind": "loadout-backup"` are accepted.

**Key export**: an `ncryptsec` (NIP-49) in a text file.

**Media** (photos and attachments) live on [Blossom](https://github.com/hzrd149/blossom) servers: `PUT <server>/upload` (BUD-02), `GET <server>/<sha256>` (BUD-01), `HEAD <server>/upload` before files over 256 KB (BUD-06), `DELETE <server>/<sha256>`. Every request that changes something carries `Authorization: Nostr <base64(event)>`, a kind **24242** event with `["t", "upload" | "delete"]`, `["expiration", <now + 300>]` and `["x", <sha256>]`. A client tries the person's servers in order and takes the first that stores the file.

What an app keeps, inside its own event's content, is the **media object**:

```
{ "url": <where it was stored>, "sha256": <hex, of the stored bytes>, "size": <bytes>,
  "mime": <type of the clear file>, "width"?, "height"?,
  "key"?: <hex, 32 bytes>,
  "thumb"?: { "url", "sha256", "width", "height" } }
```

With `key`, the stored bytes are `iv (12 bytes) || AES-256-GCM ciphertext and tag`, uploaded as `application/octet-stream`; the key is random per file and the thumbnail uses the same key with its own IV. A media object with a key only ever travels inside encrypted content. Without `key` the file is stored as it is, and a client uploads that way only when the app marks the file public or the person agreed to it after no server took the encrypted file. A reader fetches `url`, then `<server>/<sha256>` from its own servers, and must reject bytes whose SHA-256 differs. Since 0.35 a page shows a photo by itself only from a *trusted* server: the reader's own media servers and the hub's (`media` in the distribution). It asks those first, by `url` when its origin is one of them and by hash on every one of them. A `url` on any other host is asked only when the person taps the photo (its place says which host), or when they save a file: a server the reader does not use learns who looked and when, and the writer chooses it. A photo from a friend, or from the reader's own key, is shown by itself from the writer's servers, in a conversation, a group, the feed and the market alike; one from anyone else waits for the tap. In a grid of photos, the tap that opens a photo is the one that asks for it. Every request goes without cookies or a referrer and ends after 30 seconds. An answer is read no further than the media object's `size` (plus 1 KB for the GCM tag and IV), a thumbnail no further than 1 MiB, and nothing further than 16 MiB, before its hash is checked. A page keeps at most 64 MB of decrypted media. Until 0.35 every host a post named was asked as soon as the post was on the screen, and its answer was read whole. Photos are re-encoded before upload (long side at most 2048 px, a 480 px thumbnail; JPEG, or WebP for PNG and WebP input), which drops the metadata cameras write.

**Payload's links** (0.25, `apps/payload/data/shares.js`): each file is encrypted and uploaded as for files in messages (below); a **manifest** `{ "v": 1, "from": <the sender's name or "">, "at": <ms>, "files": [<file objects as below: url, x, ox, key, nonce, type, name, size>] }` is encrypted the same way (its own key and nonce) and uploaded beside them. The link is `<page>#/l/<x of the manifest>.<base64url key>.<base64url nonce>.<base64url of the server's origin>`; the fragment never reaches a server. A reader fetches the manifest from `<server>/<x>`, checks it, decrypts it, then each file. At most 20 files a link; since 0.35 a reader reads a manifest no further than 1 MiB. The sender keeps its links in the app's settings (kind 30791, `d` = `payload`, `shares`); deleting one asks the servers to delete every blob of it (`DELETE`, as above).

**Files in messages** (`shared/files.js`): a file sent in the chat is encrypted on the device with AES-256-GCM, a random 32-byte key and 12-byte nonce of its own, and the ciphertext with its tag, nothing in front, is uploaded to the sender's media servers as `application/octet-stream`. The message describes it as NIP-17's kind 15 does: the URL as content, `["file-type", <mime>]`, `["encryption-algorithm", "aes-gcm"]`, `["decryption-key", <hex>]`, `["decryption-nonce", <hex>]`, `["x", <sha256 of the stored bytes>]`, `["ox", <sha256 of the file>]`, `["size", <bytes>]`, `["dim", "<w>x<h>"]` for a photo, and `["file-name", <name>]` (ours; not `name`, which carries the writer's name in our messages). A reader fetches it from the URL or the sender's servers, checks `x`, decrypts, checks `ox`. No thumbnail: NIP-17 encrypts one with the same key and nonce as the file, which AES-GCM must never do. In a group (§7b) the inner event of a message carries the same tags and the URL as its content. At most 100 MB.

**Hub manifest and catalog**: `kiwi.manifest` (ini: `NAME`, `DESCRIPTION`, `VERSION`, `CATEGORY` = Framework | Hub | App, `COMPONENTS=web`, `FRAMEWORK`, `KINDS`, `TAGS`, `HOMEPAGE`, `LICENSE`) in every repository and app folder; `apps.list` in a catalog, one repository per line with `path=`, `ref=`, `branch=` options. Not events, but part of what a hub reads.

## 10. Relays

**Saying who you are (NIP-42).** A relay that lets only its members write challenges a connection (`["AUTH", <challenge>]`; kiwi's strfry when the connection first writes) and refuses writes with `auth-required:` until the connection has answered, `restricted:` when the key may not write. A hub's page answers with a kind **22242** event signed by the person's key, with `["challenge", …]` and `["relay", <url>]`, the URL as the hub names the relay (no trailing slash: strfry compares it with its `serviceUrl` character for character). It answers at once on the relays of a locked hub's own network and its spaces, elsewhere only after a relay refused something with `auth-required:`, and then sends again what was refused. Once a connection has proved a member's key, everything it sends is taken, whoever signed it (a board's key, a group's, a gift wrap's one-time key).

**A relay's answer is not everything it holds** (0.38.3). It is the newest few hundred events of a kind, and nothing says that there are more, so one key that writes five hundred events hides everything older. A client therefore asks for what decides something apart from what anyone may write (the moderators' labels and reports by `authors`), and reads back page by page, with `until`, where an answer is full: on every relay by itself, from the oldest event it handed over, stepping over a second in which more was written than one answer holds, and taking only the relay's own EOSE for "that is all". What the web client reads this way: a list a person scrolls through (each relay from where it was), the reactions, reports, labels and comments on what is on the screen, the bans and the `seen` labels, the likes of a seller, the notes and votes of a board, an account's entry.

A user's relay list is local today (`wjs.relays`), defaulting to the distribution's. Planned: [NIP-65](https://github.com/nostr-protocol/nips/blob/master/65.md) relay lists (kind 10002) and the NIP-17 inbox list (kind 10050), so two people on different relay sets still reach each other; links then carry relay hints. Devices heal relays: on every (re)connect, a device compares each watched author's events with the relay's and republishes what is missing, at most every ten minutes per relay and author, 150 ms apart.

## 11. Reserved and planned

| kind | for |
|---|---|
| 30023 | long-form articles (NIP-23): the blog app |
| 4550 | NIP-72 approvals by a space's moderators (not read yet; §12) |
| 10002, 10050 | relay lists (§10) |
| 10063 | the person's media servers ([BUD-03](https://github.com/hzrd149/blossom/blob/master/buds/03.md)), so others can find their files; the list is in the suite settings until then |
| 21700–21702, 21710 | in use: live rooms (§8): presence, signals, data frames, chat-room messages |
| 30720, 7820–7828 | chat groups and invitations (§7b) |
| 7, 5, 7830–7833 | in use inside gift wraps and group seals only: reactions, deletions, edits, pins, timers and calls (§7c) |
| 5 | deletion (NIP-09) of a retired account entry (§2) |
| 10002, 10050 | relay list (NIP-65) and inbox list (NIP-17) per network (§9) |
| 30830 | in use: market listings (§14) |
| 30820, 30821, 30822, 7805 | in use: feed entries, diaries and comments, audience keys (§13) |
| 34550 | in use: space definitions (§12) |
| 30792 | in use: vault entries (§16) |
| 10790, 7840 | in use: a person's post-quantum key, and the envelope a rumor travels in inside a gift wrap (§17) |

## 16. The vault: passwords and 2FA secrets under a passphrase of their own

The password manager and the authenticator keep their secrets in one vault (the owner's choice: synced to every device of the person, opened only with a passphrase of its own, so the account's password alone does not give them). `shared/vault.js`, `shared/vaultstore.js`.

**Keys.** The settings namespace `vault` (§3) holds `keys`. Every entry is sealed with the key this record wraps, so another record in its place puts every entry out of reach. A client therefore writes `keys` in three cases only (0.34.2, `shared/vaultkeys.js`): a new vault for an account that has none, by the rule for values that must never replace another (§3), with more patience for relays that answer late (every connected relay, or 15 seconds after the first); the same vault key under a new passphrase (the record keeps its `id`), and only if the record is still the one that was opened; a removal on the person's word, which adds the `id` to `removed`. A record that another one takes the place of all the same (written by a client from before 0.34.2, or held by a relay the device heard from late) is not dropped: a client that sees the change, or receives an older version of the namespace after a newer one, adds the displaced record to `earlier` unless its `id` is in `removed`. The entries of that vault are untouched, so opening an `earlier` record with its passphrase and writing it back as `keys` (the record it replaces goes to `earlier`) brings the vault back. Removing a vault while `earlier` holds one makes that one `keys` again and leaves the entries; without one, the entries are emptied. The record:

| field | value |
|---|---|
| `v` | `2` |
| `id` | 12 random bytes, base64url: the vault (a new passphrase keeps it; a vault made anew has another) |
| `kdf` | `{ "name": "scrypt", "N": 65536, "r": 8, "p": 1, "salt": <16 random bytes, base64url> }` |
| `iv` | 12 random bytes, base64url |
| `key` | base64url of AES-256-GCM(passKey, iv, vaultKey), additional data `wjs-vault-key` |

`passKey` is scrypt of the passphrase (Unicode NFKC, UTF-8) with that salt, 32 bytes, worked out off the main thread; `vaultKey` is 32 random bytes. A wrong passphrase is a failed decryption. A new passphrase is a new salt and a new wrapping of the same vault key (the current passphrase is asked for, as the key in memory is not extractable); entries are not sealed again, and open pages stay open. The passphrase, `passKey` and `vaultKey` stay in the page's memory while the vault is open and nowhere else. A removed vault is `keys: null`, its entries emptied (below).

**Entries.** Each entry is an addressable event:

| field | value |
|---|---|
| kind | **30792** |
| author | the person |
| tags | `["d", <32 random hex characters>]`, nothing else |
| content | base64url of `version(1) ‖ iv(12) ‖ AES-256-GCM(vaultKey, iv, payload)`, additional data `wjs-vault|<d>|<version>`; version 1: UTF-8 JSON, version 2: gzip of it (longer than 1 KiB) |

The additional data binds the ciphertext to its address: a relay cannot pass one entry off as another. The newest event per address wins (§1). A deleted entry is an event whose sealed value is `{ "deleted": true, "updated": <ms> }`, so a relay cannot tell a deletion from an edit; an entry emptied because the vault was removed (its passphrase lost, so nothing can be sealed) has empty content. An entry that does not open with the vault key belongs to a vault removed since and is left alone. A relay sees how many entries a person has and when they change.

The value (unknown fields are kept by every version):

| field | value |
|---|---|
| `type` | `"login"`, `"note"`, `"card"`, `"totp"`, `"ssh"`, `"ca"`, `"cert"` (keys and certificates since 0.28) |
| `name`, `username`, `password`, `notes` | strings |
| `urls` | strings, at most 20 |
| `totp` | `{ "secret" (base32, RFC 4648, at least 10 bytes), "algorithm" ("SHA1" \| "SHA256" \| "SHA512"), "digits" (6–8), "period" (seconds) }` or null; codes are RFC 6238 TOTP made on the device |
| `card` | `{ "holder", "number", "exp" ("MM/YY"), "code", "brand" }` or null |
| `ssh` | an SSH key: `{ "keyType", "publicKey" (an authorized_keys line), "privateKey" (an unencrypted OPENSSH PRIVATE KEY file: the vault seals it), "fingerprint" ("SHA256:…"), "comment", "ca" (it signs certificates), "issued": [{ "serial", "type" ("user" \| "host"), "keyId", "principals", "validBefore" (ms or null: forever), "at", "fingerprint" }] }` or null |
| `pki` | an X.509 CA (`type` `ca`) or certificate (`cert`): `{ "kind" ("root" \| "intermediate" \| "server" \| "client" \| "both"), "origin" ("ca": from a CA in the vault \| "self": self-signed \| "external": a request for another CA), "keyType" ("ec-p256" \| "ec-p384" \| "rsa-2048" \| "rsa-3072" \| "rsa-4096" \| "ml-dsa-65", the last since 0.34: an ML-DSA-65 key is kept as PKCS #8 with its 32-byte seed alone, RFC 9881), "certPem" (empty while an external request waits), "keyPem" (PKCS #8; empty when the certificate was made for a CSR from elsewhere), "chainPem" (the certificate and those above it: fullchain.pem), "csrPem" (an external request), "subject": { "cn", "o", "ou", "c", "st", "l" }, "sans": { "dns", "ips", "emails" }, "permitted": { "dns", "ips" } (a CA's name constraints), "days" (the lifetime a renewal keeps), "serial" (hex), "notAfter" (ms), "caId" (the issuing CA's entry), "previous": [{ "serial", "notAfter", "at" }] (renewed away), "issued": [{ "serial", "cn", "kind", "notAfter", "at", "entryId" }] }` or null |
| `fields` | `[{ "name", "value", "hidden" }]` |
| `tags` | strings; `fav`: pinned to the top |
| `history` | earlier passwords, newest first, at most 10: `[{ "password", "at" }]` |
| `created`, `updated`, `changed` | milliseconds: made, last changed, password last changed |

The authenticator shows every entry with a `totp`: `name` and `username` stand for the service and the account. Accounts come in as `otpauth://totp/` links (Key Uri Format: `secret`, `issuer`, `algorithm`, `digits`, `period`; the label `issuer:account`), as a QR code holding one, or as a Google Authenticator export (`otpauth-migration://offline?data=`, its protocol buffer: TOTP entries only). The password manager also reads Bitwarden's plain JSON and CSV, KeePass 2's XML and the CSV files of KeePassXC, the browsers, 1Password, LastPass, Dashlane and Proton Pass, by their column names.

**Keys and certificates** (0.28, `shared/ssh.js`, `shared/x509.js`) are made on the device. SSH keys: Ed25519 (`@noble/curves`), ECDSA P-256 and P-384 and RSA (WebCrypto), in OpenSSH's formats; a key file given out with a passphrase is `openssh-key-v1` with `aes256-ctr` and `bcrypt` (16 rounds), as ssh-keygen writes it, and such files (Ed25519, ECDSA, RSA) are read back. An SSH CA signs certificates per PROTOCOL.certkeys (`<type>-cert-v01@openssh.com`, a 32-byte nonce, the serial the CA counts, user (1) or host (2), key id, principals, validity in seconds, `force-command` and `source-address` critical options, the five `permit-*` extensions for users; Ed25519, ECDSA with SHA-256/384, RSA as `rsa-sha2-512`). X.509 (RFC 5280): ECDSA P-256/P-384 or RSA keys, SHA-256 (SHA-384 for P-384) signatures; a root CA (basicConstraints CA, keyUsage keyCertSign and cRLSign, critical) issues intermediate CAs (pathLen 0), server, client or server-and-client certificates (keyUsage digitalSignature, and keyEncipherment for RSA; extKeyUsage; subjectAltName with DNS names, IP addresses and emails; subject and authority key identifiers; a random 16-byte serial; validity from five minutes back), for a key made here or for a PKCS #10 request whose signature is checked and whose names are kept. Since 0.29: a CA may carry name constraints (critical; permitted DNS subtrees and IP ranges, RFC 5280 §4.2.1.10), so its key cannot sign for other sites; a server certificate names its host and, when asked, `*.host` (as kiwi-server's fleet CA issues them), 825 days by default; self-signed certificates; a key and a PKCS #10 request for another CA (the subject, the names in an extensionRequest), its certificate checked against the key when it comes back; keys brought in as PKCS #8, PKCS #1 or SEC1; a CA's certificate given out as PEM and DER.

**Backups.** `{ "type": "kiwi-vault-backup", "v": 2, "keys": <the keys record>, "entries": [{ "d", "content" }] }`: the entries as the relays hold them, opened with that backup's passphrase. Plain exports (`{ "type": "kiwi-vault-export", "v": 1, "items": […] }`, or a CSV in Bitwarden's columns) hold every secret readable and are offered behind a warning.

**The breach check** is off unless the person turns it on (`breachCheck: true` in the namespace `vault`). Then the health report asks Have I Been Pwned's range API (`GET https://api.pwnedpasswords.com/range/<first 5 hex characters of SHA-1(password), upper case>`, header `Add-Padding: true`, no credentials, no referrer) and finds the rest of the hash in the answer on the device.

**The first form (0.26).** The authenticator kept its codes in the namespace `authenticator`, key `vault`: `{ "v": 1, kdf, iv, "data": AES-256-GCM(passKey, iv, JSON { "v": 1, "items": [{ "id", "issuer", "account", "secret", "algorithm", "digits", "period" }] }) }`, and its backups as `{ "type": "kiwi-authenticator-backup", "v": 1, "vault": <that record> }`. On the first unlock with its passphrase the codes move into a vault of the second form under the same passphrase (the same salt, so no second key derivation) as entries of type `totp`, and the old value becomes `null` with `moved: true`. Such backups are still read.

## 17. Post-quantum: the key event, the envelope, signatures and pins (0.33, 0.34)

A gift wrap's key agreement (§5) is secp256k1. So that someone who keeps the ciphertext and can later compute nostr secret keys does not read it, the rumor is sealed once more, under a key from a hybrid key encapsulation: X25519 with ML-KEM-768 as the X-Wing KEM ([draft-connolly-cfrg-xwing-kem](https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/); public key 1216 bytes, ciphertext 1120, shared secret 32).

**The key.** A person's key pair is `X-Wing.KeyGen(seed = HKDF(root, "wjs/root/kem/v1"))`, `root` their second secret (§2). They publish the public key:

| | |
|---|---|
| kind | **10790** (replaceable) |
| author | the person |
| tags | `["alg", "mlkem768x25519"]`, `["k", <kid>]`, kid = the first 16 hex characters of `sha256(public key)` |
| content | the public key, base64url |

on every network they are reached on and, where hints are allowed, on the directory relays (as their relay lists, §9). A sender looks for it there and where the person said they read; a key once seen is kept and used from then on, also when a relay no longer has it. An event with another `alg` is not a key this version reads.

**The signing key** (0.34). A person's signing key pair is `ML-DSA-65.KeyGen(ξ = HKDF(root, "wjs/root/sig/v1"))` (FIPS 204; public key 1952 bytes, signature 3309; signatures are pure ML-DSA with an empty context). The key event carries it in two more kinds of tag, which a client before 0.34 ignores:

| tag | |
|---|---|
| `["sig", "mldsa65", <signing public key, base64url>, <signature, base64url>]` | the signature is the signing key's over the UTF-8 of `wjs/pq/key/v1\|<person's pubkey>\|<hex sha256(hybrid public key)>\|<hex sha256(signing public key)>`: it vouches for the hybrid key in `content` and for whose it is |
| `["prev", <an earlier signing public key, base64url>, <signature, base64url>]` | at most three: the earlier key's signature over `wjs/pq/next/v1\|<person's pubkey>\|<hex sha256(earlier key)>\|<hex sha256(the key in "sig")>`. Only a device that held the earlier second secret can make it (one whose secret gave way to the account's, §2); a device that publishes the same keys takes the `prev` tags of the event it found along |

A key's **fingerprint** is `hex(sha256(public key))`, all 64 characters.

**Which key event counts.** A device goes by one key event per person and replaces it by a newer one (§1's rule) only when:

1. the newer one's `sig` tag verifies, if it has one (one that does not is no key event);
2. and, when the device has a *reference* for the person, the newer event's signing key has the reference's fingerprint, or one of its `prev` tags names the reference and verifies. The reference is the **pin** (`pin:<pubkey>` in the settings namespace `pq`, §3: the fingerprint of the first signing key any of the person's devices took for a friend) or, without a pin, the fingerprint of the signing key in the event the device goes by.

A newer event with no `sig` tag and the same hybrid key as the event gone by (a device of that person before 0.34) changes nothing. Any other event that fails rule 2 is kept aside: the device goes on sealing to the key it had, shows that the person's key changed, and takes the event only on the user's word, which moves the pin. With a pin and no key event that passes (a new device, when the relays hold only such an event, or none), nothing is sealed to that person: no plain wrap takes the envelope's place. A pin moves by itself along a `prev` that verifies. Pins are written only by a device that holds the second secret (the settings they are in are sealed with it).

**The envelope.** With the reader's key, the sender puts this rumor where the rumor would be, and seals and wraps it as NIP-59 says:

| | |
|---|---|
| kind | **7840** |
| pubkey | the sender (as any rumor's) |
| created_at | a time up to two days back (the rumor's own time is inside) |
| tags | `["p", <reader>]` |
| content | `{ "v": 1, "alg": "mlkem768x25519", "kid": <the reader's kid>, "kem": <the ciphertext, base64url>, "box": seal(k, <the rumor: id, pubkey, created_at, kind, tags, content>), "s": <the fingerprint of the sender's signing key>, "sig": <signature, base64url> }`; `s` and `sig` since 0.34, from a sender who has a second secret |

```
(ciphertext, ss) = X-Wing.Encaps(reader's public key)
k = HKDF-SHA-256(ss, info = "wjs/pq/v1|" + sender pubkey + "|" + reader pubkey + "|" + kid, 32 bytes)
```

The reader unwraps as always (the seal's signature, the rumor's pubkey equal to the seal's), and for a rumor of kind 7840 decapsulates, opens `box`, and takes what is inside as the rumor when its `pubkey` is the envelope's, its `id` is its own hash, and it is not itself an envelope. Anything else is dropped. The signature is the sender's signing key's over the UTF-8 of `wjs/pq/env/v1|<sender pubkey>|<reader pubkey>|<kid>|<hex sha256(the ciphertext's bytes)>|<hex sha256(box as it stands in the JSON)>`: over the ciphertexts, so it says nothing about the rumor. The reader checks it against the signing key in the sender's key event that has the fingerprint `s` (the event's own, or one of its `prev` keys once that `prev` is verified; for the reader's own copies, the keys of its own second secrets). A signature that does not verify under such a key drops the wrap. An envelope without one, or signed with a key the reader does not hold for the sender, is read and marked as unsigned when the reader holds a signing key of the sender, and read as it is when it holds none. The same holds for a plain wrap, with no envelope, from someone whose signing key the reader holds (0.34.3): a message (kind 14 or 15) is read and marked. From a friend whose signing key the reader has pinned and who has sealed and signed a note to the reader before (`seals:<pubkey>` in the settings namespace `pq`, written on the first such note; 0.34.4), a change without the signature (an edit, a deletion, a reaction, a pin, a conversation's timer), a friend removal and a share are dropped: they would let whoever holds the friend's nostr key rewrite what the friend signed, or take the friend away. Such a friend has the reader's key, and a device of theirs with the second secret never writes to the reader in a plain wrap again. Before that note the same kinds are read and act: a friend who looked for the reader's key before it was published (a request answered within the seconds a new key takes to appear), or on relays that do not have it, writes in a plain wrap, and nothing tells that wrap from a forged one; 0.34.3 dropped them on the pin alone, and such a friend's removal was lost. A hub may go further (0.36, `policy.requireSigned` in hub.local.json, `HUB_REQUIRE_SIGNED`): there an envelope without the sender's signature, or signed with a key the reader does not hold for them, from anyone whose signing key the reader holds, and a plain wrap from a pinned friend who has sealed and signed to the reader before, are dropped whatever they carry, messages included; a plain wrap from someone who has not done so yet is still read and marked (a first note, or a new friend's first answer, before they found the reader's key), and so are the reader's own copies from its other devices. Notes that hand something over (a group's keys, an audience's keys, an invitation, a ring) are read as before: in the moment after two people become friends, one of them may not have found the other's key yet and writes in a plain wrap. **Before the verdict** (0.38.1): a device that has just signed in holds neither the pins nor a friend's key event for a moment. Until the account's `pq` settings are there, and while an envelope from a pinned person is signed with a key whose key event is not, a message is shown marked as unsigned and judged again when the key arrives (the mark goes, or the message goes when the signature does not hold); a change, a friend removal or a share waits, unread, until then; and a hub with `policy.requireSigned` shows nothing of it before. An envelope without a signature from someone pinned counts as unsigned even when their key event is nowhere to be found. Until 0.38.1 there was "nothing to check" in all these cases, and what a stranger wrote with a friend's nostr key was read as the friend's. Until 0.34.3 a plain wrap from a signer was read with no mark at all. A writer's own copy (§7) is sealed to the writer's own key the same way. A reader with no published key gets the rumor without an envelope, as before 0.33. A device that has no second secret cannot open an envelope: it leaves the wrap unread and reads it when the secret is there.

**What this does and does not hide.** Reading a wrap's rumor takes nostr's key agreement broken and both halves of the hybrid. The envelope sits inside nostr's layers, so someone who breaks only those learns that the sender wrote to the reader, and how much; not what, of which kind, or exactly when. Authenticity was the seal's secp256k1 signature alone until 0.34, and the key event was bound to the person by one. Since 0.34 the key event and each envelope carry an ML-DSA signature too, and friends' signing keys are pinned, so someone who can later forge secp256k1 signatures cannot put a key of their own in a friend's place. An unsigned envelope from someone who signs is still read (a device of theirs before 0.34 sends such), with a mark; public events (entries, notices, boards, a group's inner events) carry nostr's signature alone. Audience keys (§13) come from the second secret since 0.34; the block list (§4) is NIP-44 to oneself.

## Changes

- **v1, extended** (0.38.3): the signpost beside an account's entry (§2), and how far a client reads relays back (§10). Said more exactly: `password` is measured piece by piece (a word in any language, with a year or a sign behind it, counts as a word); a report, a label or a reaction dated more than ten minutes ahead counts for nothing (twenty for a moderator's); only a post that opens and says something makes an account seen or count towards its posts (§12); a listing is shown under the category and country it names inside its seal, whatever its search labels say (§14); a DevBoard note, vote or report without its proof of work is not kept at all (§7); a name someone gave themselves is shown with the start of their key when it reads like the reader's own name or a friend's. No other format changed.
- **v1, extended** (0.38.2): groups under strain (§7b): a new group's id proves its host (`r`, in the entry, in 7825 and inside the host's events), the host's word on a move names who is out (`barred`) and a 7827 without `from` lets them in again (`back`), 7825 may carry the keys of the moves in between (`older`), a knock with `ask` names the key its writer has (`kid`). The entry gains `putOut`, `owe`, `letOld`, `letAs`, `in`, `moves` and loses `out` and `outAt`. A wrap is marked as read once what it brought is kept (§5). Older devices ignore the new fields; a member on an older version still shows someone the host put out when another member hands that person the keys.
- **v1, extended** (0.38.1): kind 7828 `GROUP_PAST`, the history of a group carried along once more when a former member had it deleted (§7b). What a device does with other people's data, said more exactly: a note in a pinned person's name waits for the verdict on a device that has just signed in (§17); a `relays` tag (§9) in a note from someone who is no friend is used when the reader writes to them, never because a note arrived; a date inside a post, a diary or a listing that is not a finite number, or lies more than ten minutes ahead, counts as absent (§13, §14); of a room's presence (§8) `role` and `name` are read as text only, `meta` up to 2000 characters, and a `bye` counts only from the other end of that channel. No other format changed.
- **v1, extended** (0.38): a group gets a new address with every new read key (kind 7827 `GROUP_MOVE`, `at`, `m`, `ask`, §7b); a hub may say whose likes and reports count (`standing`, §12), and moderators may ban people from its spaces (§12), both in kind 1985 labels. A device before 0.38 ignores the labels, and in a group that has moved it stays at the old address until it is updated.
- **v1, extended** (0.35): in a group every inner event carries `["h", <group pub>]` and a kick names the next key (`after`); a join after a kick counts only when sealed with that key or a newer one, a removed member's events after the kick are dropped, and the host's last info is kept in the group's entry (§7b). A photo or file on a server the reader does not use is fetched on a tap only, and every answer is read up to a cap (§9). An account's password must not contain the username and must count 50 bits, and the account entry is findable by its author, as §2 now says. Rooms, Payload's manifests and CalDAV answers are bounded (§8, §9, §15), and a market's moderators are read when a decision is made (§14). A device before 0.35 reads what 0.35 writes. What it writes is read as before, except an untagged info or kick in a group whose host has tagged one.
- **v1, extended** (0.37): entries, diaries and their deletions carry the writer's post-quantum signature inside the seal (`ps`, §13); a reader that holds the writer's signing key drops one whose signature does not hold. A reader before 0.37 ignores the field.
- **v1, extended** (0.36): `policy.requireSigned` (§17), so a hub drops what comes unsigned from people who sign. A group's entry in the chat settings (§7b) keeps `kq`, the id of the present read key when no plain wrap carried it, and `kqTry`. The host gives a group whose key went out in a plain wrap a new key, in envelopes, once every member has a post-quantum key. Settings, People shows a security code for each pinned person: the first 128 bits of `SHA-256("wjs/pq/pair/v1|" + the two signing keys' fingerprints in sorted order, joined by "|")`, in groups of four, the same on both sides. A pin of someone who is no friend any more can be forgotten (`pin:` and `seals:` removed). No format changed.
- **v1, clarified** (0.34.4): a change, a friend removal or a share without the signature is dropped only from a pinned friend who has sealed and signed to the reader before (`seals:<pubkey>`, §3, §17); from one who has not, it is read as before 0.34.3. No format changed.
- **v1, clarified** (0.34.3): the key of a space nobody owns moderates nothing, and another hub names such a space by `hub` and `id` (§12); a reader unzips sealed content no further than a ceiling (§1); a plain wrap from someone whose signing key the reader holds is marked, and from a pinned friend a change, a friend removal or a share without the signature is dropped (§17); call steps and DevBoard notes dated far ahead (§7, §7c). No format changed.

- **v1, clarified and extended** (0.34.2): what counts as a relay's answer before a client acts on a settings namespace, and the rule for a value that must never replace another (§3); the vault's `keys` written in three cases only, with `earlier` and `removed` (§3, §16); a group's keys: `n` in the rumor of kind 7825, which hand-over counts as a re-key, no copy to the sender's own devices, the host's `out`, `outAt` and `kn` and the key derived from the second secret (§7b). An older client reads all of it as before.

- **v1** (October 2026): this document, written from the code of kiwi-framework 0.1.0 and Armory. No event format changed.
- **v1, clarified**: `created_at` of a new version is after every version the device has seen, not only the ones it signed (fixes edits from a device with a slow clock being dropped). No format changed.
- **v1, extended**: the media object and Blossom authorization (§9); the suite keys `appOrder` and `mediaServers`. No existing format changed.
- **v1, extended** (0.18): spaces (§12): the definition event, the `a` tag a note carries, the `s=` and `h=` of a link. A note in no space is what it was; a board on a space shows only notes that name it.
- **v1, extended** (0.19): audiences and the feed (§13): the audience keys and their rumor (kind 7805), the space key, feed entries (30820) and comments (30822). No existing format changed.
- **v1, extended** (0.20): the market (§14): listings (30830), search labels (NIP-32 `l` tags keyed with the space key); a feed entry's `label`; a chat link's `?text=` draft. No existing format changed.
- **v1, extended** (0.24): proof of work on a new account entry (§2), answering a relay's AUTH (§10), the calendar's settings and what it writes to a CalDAV server (§3, §15). No existing format changed.
- **v1, changed** (0.25): Payload's direct transfers and pong's games moved from gun to the ephemeral kinds 21700–21702 (§8, the formats defined); Payload's links (§9). Rooms of earlier versions on gun do not meet rooms on nostr: both sides need 0.25.
- **v1, extended** (0.26): the authenticator's vault (§3, §16). No existing format changed.
- **v1, extended** (0.27): the vault's second form, one sealed event per entry (kind 30792) under a wrapped vault key, for the password manager and the authenticator (§3, §16); 0.26's codes move into it on the first unlock.
- **v1, extended** (0.28): keys and certificates in the vault (§16: entry types `ssh`, `ca`, `cert`). No existing format changed.
- **v1, extended** (0.29): a certificate's `origin`, `csrPem`, `days` and `previous`, a CA's `permitted`, a subject's `st` and `l` (§16). No existing format changed.
- **v1, extended** (0.30): replies, reactions, edits, pins, deletions and disappearing messages in conversations and groups (§7c: kinds 7, 5, 7830–7832 inside wraps and seals, NIP-40 on the wraps and group events, `expire` in a group's info, `pinned` in the chat settings). No existing format changed; a device before 0.30 shows the messages and leaves the rest unread until it is updated.
- **v1, extended** (0.31): calls (§7c: kind 7833 inside wraps and seals, the room's `call-offer` and `call-answer` signals of §8, `ice` in the hub's config). No existing format changed.
- **v1, extended** (0.33): the second secret (§2: `root` in the account entry, the key's second token), the second form of settings (§3: `<namespace>/2`, the tombstone) and of the boards' wallet (§6), and the post-quantum key and envelope (§17: kinds 10790 and 7840). No existing format changed: a client before 0.33 reads plain wraps and the first form as before; it shows a key whose settings moved as one with no settings, and does not read envelopes, which are only sent to people who published a key.
- **v1, extended** (0.34): audience keys from the second secret (§13: the derivation from the epoch `r` on, `r:<audience>`, `m:<audience>` and the keys a member is given, `kid` and `plain` in `to:<audience>`, `kept`); the signing key, its tags in the key event, pins and the envelope's signature (§17: `sig` and `prev` tags, the settings namespace `pq`, `s` and `sig` in an envelope); `ml-dsa-65` as a key type of the vault's CA and certificates (§16). No existing format changed: a client before 0.34 reads the key event and the envelope as before, ignores what it does not know, and is given an audience's new key like any other.
- **v1, extended** (0.34.1): `since` in the people settings (§5); `left` (`{ <group pubkey>: <when it was left, closed or declined> }`: keys of that group handed out before then are no invitation) and `rooms` (the secrets of room invitations answered) in the chat settings (§7b). Wraps are read once the relays have answered about the reader's settings. No existing format changed.
- **v1, extended** (0.32.1): `requests` and `answered` in the chat settings (§7b). No existing format changed.
- **v1, extended** (0.32): diaries (§13: kind 30821; an entry's `diary`, `step` and `pinned`; `pinnedDiaries` in the feed's settings, §3). No existing format changed; a device before 0.32 shows a diary's entries as entries.


## 9. Relay lists, inboxes and hints

Every person publishes, on each network a hub has (its own relays, and the public area's when it has one), a **relay list**, kind **10002**, with `["r", <relay>]` for each of that network's relays, and an **inbox list**, kind **10050**, with `["relay", <relay>]` for the same. Both go to that network's relays and, outside a locked hub's own network, to the hub's directory relays. They are published when a network's relays connect, at most once a day, at once when the relays change.

Every sealed note (kind 14 messages and every other rumor a gift wrap carries: friend requests, shares, knocks, keys, room invitations) has a tag `["relays", <relay>, …]` inside the seal: the writer's relays on the network the note travels on, so the reader can answer without a lookup. A writer sends a gift wrap to the network's relays (the outbox) and to the reader's inbox relays that are not among them: those the reader named in their last sealed note, else their kind 10050 (or the read relays of their kind 10002) from the network's relays and the directory relays.

A link carries hints to where its events live: `r=<relay without its scheme>`, up to three, in the fragment's query (`#/b/<pub>?w=…&r=relay.example`, `#/group/…/<name>?r=…`, `#/room/<secret>?r=…`); `wss://` is implied, `ws://` for `localhost`. Group keys (kind 7825) and room invitations (7826) carry the same as `"relays": [<relay>, …]` in their content. A hub that opens such a link reads, and writes, those relays besides its own; a hub whose own relays are locked neither puts hints in its links nor follows them.

## 12. Spaces

A **space** is a named, owned community that a hub's boards, feeds and markets serve ([NIP-72](https://github.com/nostr-protocol/nips/blob/master/72.md) community): its definition is an addressable event, its address is what every post in it names, and two hubs that name the same address serve the same space.

| | |
|---|---|
| kind | **34550** (addressable) |
| author | the space's owner |
| tags | `["d", <id>]` (the id: `^[a-z0-9][a-z0-9-]{1,39}$`), `["name", <≤ 80>]`, `["description", <≤ 600>]`, `["relay", <url>]`… (the space's own relays), `["p", <pubkey>, "", "moderator"]`…; ours, which other clients ignore: `["adult", "1"]`, `["lang", <code>]`…, `["region", <≤ 40>]`, `["rules", <≤ 2000>]` |
| content | empty |

The space's address is `34550:<owner>:<id>`. **A space nobody owns** is one a hub ships in its configuration without an owner: its key is `sk = sha256("wjs/space/v1|" + <hub id> + "|" + <space id>)`, so every build of that hub, and any hub that copies the address, finds the same space; the hub's configuration is its definition, and the hub's devices publish that definition under the derived key when the relays lack it or hold another, so other clients see the space too (the key is public knowledge, so a definition under it is a courtesy, not a claim, and the key moderates nothing: until 0.34.3 it counted as a moderator, and anyone who computed it could fold posts, mark them and approve sellers). Another hub serves such a space by naming the hub it comes from, `{ "id": <space id>, "hub": <that hub's id> }` in its configuration (`hub.json` lists `hub` with each space nobody owns); it must not copy the derived key as an `owner`, which would make it an owned space whose definition, signed under a key anyone has, names its moderators. **An owned space** is defined by its owner alone: the hub shows the configuration until the relays answer, then the newest definition's name, texts, moderators and flags. In both forms the relays a hub uses for a space are its configuration's (`relays` in `distribution.js`, or `spaces.<id>.relays` in `hub.local.json`), not the event's.

**Posts in a space** carry `["a", <space address>, <relay>]`, the relay being one where the post lives (NIP-72); a client reads a space with `{ "#a": [<address>] }` and shows nothing in it that does not name it, and nothing on a board in no space that names one. Today the notes of §7 carry it (their deletions too); feed and market posts will. Votes and reports keep their `a` tag to the post. A **report by one of the space's moderators** (the owner of an owned space, or a moderator the hub or the definition names) collapses a note by itself; approvals (kind 4550) are not read yet.

**Whose likes and reports count** (0.38, `shared/standing.js`). A key costs nothing, so a hub may say when an account counts: `standing: { space, days, posts }` in the distribution (and in `hub.json`), `space` being a feed space of the hub. An account counts once a moderator of that space first saw it post there at least `days` days ago and it has `posts` entries there now (sealed to the space, the newest version not a deletion). The dates a post carries are its writer's to choose, so they decide nothing: a moderator's device, on any page of the hub and at most once an hour, looks at who posts in the space and names those no moderator has named yet in a NIP-32 label, kind **1985**: `["L", "wjs/standing"]`, `["l", "seen", "wjs/standing"]`, the space's `a` tag, `["p", <pubkey>]` for up to a hundred people; empty content. The earliest such label by any of the space's present moderators is when the days begin (when a hub replaces its only moderator, they begin again). A relay answers with its newest few hundred events, so where there are many labels a client asks it for the older ones page by page. Moderators always count. What it decides: the likes and the seller in §14, reports that fold (§13, §14, §7) and reports that mark (§13), and downvotes that fold a note (§7). A report by an account that does not count is still shown to the moderators; likes are counted under a post as before. Without a rule everyone counts.

**Bans** (0.38). A moderator bans someone with a NIP-32 label, kind **1985**: `["L", "wjs/ban"]`, `["l", "banned" | "lifted", "wjs/ban"]`, `["p", <pubkey>]`, and the `a` tag of every space of the hub they moderate; empty content. The newest by any of a space's present moderators decides, by `created_at`, then the lower id; a label is dated after the one it answers. What someone banned writes in the space is not shown to others, their likes, comments, votes and reports count for nothing and they do not sell there; they see their own posts and are told. A moderator cannot be banned. Like every rule here it is what a client shows: relays keep the events, and another hub on the same space goes by its own moderators.

**A space's relays** are a network of their own on a hub (shared/relays.js, `space:<id>`): a mount on the space reads and writes them and nothing else, its people's lists, settings and sealed notes stay on the hub's or the public network, and no relay list (§9) is published on them. A space without relays lives on its mount's network.

**A link into a space** carries `s=<space address>` and `h=<the page it was made on, without its hash>` in the fragment's query besides the `r=` hints (§9): `<app url>#/n/<author>/<d>?s=34550%3A…%3Ajobs&h=https%3A%2F%2Fhub.example%2Fjobs%2F&r=relay.example`. A hub that opens it on a mount of the same app that serves another space goes to its mount for that space; a hub with none says whose space it is and offers `h=` as the way back. The link names the app, the space and the item; the host in `h=` is a courtesy, not the address.

## 13. Audiences and the feed

**Audiences.** A person's audiences are `me`, `friends` and each circle (`c:<circle id>`, §5). Each has an epoch, starting at 1 when it is first used; its key is

```
k   = HKDF-SHA-256(sk, info = "wjs/audience/v1/<audience>/<epoch>"), 32 bytes, no salt            epochs before r
k   = HKDF-SHA-256(root, info = "wjs/root/audience/v2/<audience>/<epoch>"), 32 bytes, no salt     epochs from r on (0.34)
kid = hex(sha256(k))[0..16)
```

`root` is the person's second secret (§2) and `r` the first epoch whose key comes from it (`r:<audience>` in the settings; unset: none yet). An audience from before 0.34 gets one new epoch on a device that holds the second secret, which sets `r` to it; a new audience starts with `r` = 1. So every device of the person derives every audience key they ever used, a key of an epoch from `r` on only with the second secret. A device without it writes nothing to an audience that has an `r`.

The epochs, and whom each audience's current key went to, are in the person's account settings (§3, `d` = `audiences`: `ep:<audience>` the epoch, `r:<audience>` as above, `to:<audience>` `{ "e": <epoch>, "kid": <the key's id>, "pks": [<pubkey>…], "plain": [<pubkey>…] }`, `plain` those of `pks` who got the key in a wrap without an envelope, §17). The current key goes to each member once, as a rumor of kind **7805** `AUDIENCE_KEY` in a gift wrap to them alone (§5): `{ "kid": <kid>, "k": <hex of k> }`. A reader checks that `kid` is the key's hash and keeps the key under `got:<author>` in their own `audiences` settings (`{ <kid>: <hex> }`, the last twelve per author). A new epoch starts, and its key goes to the members, when someone who was given the current key is no longer a member (unfriended, blocked, taken out of the circle), and when everyone in `plain` has published a post-quantum key (the key that went out in plain wraps is replaced by one that did not). The key goes to all members again when `kid` is not the id of the key this device derives for the epoch (two devices each made a second secret; `kept`: `{ <kid>: { "k": <hex>, "a": <audience>, "e": <epoch> } }` holds the keys the secret that gave way derived, so every device opens what was posted under them). `m:<audience>` is the first epoch of the present membership: the epoch that began when someone last left (unset: 1; an audience from before 0.34 gets it set to the epoch it was in when `r` was set). Whoever is given a key is given the key of every epoch from `m` to the current one, one rumor each, the oldest first (at most the last twelve): a member added later reads what was posted since someone last left, and a member who has the keys up to the one before a new epoch is given the new one alone. `me` is never given to anyone.

**The space key** (§12): `k = HKDF-SHA-256(sha256(<space address>), info = "wjs/space/read/v1")`, `kid` as above. It is public knowledge to anyone who has the address: a way to keep a community's posts off plain view, not a secret.

**Entries.**

| | |
|---|---|
| kind | **30820** (addressable) |
| tags | `["d", <random id>]`, `["a", <space address>, <relay>]` (on a mount on a space, §12), `["key", <kid>]` |
| content | `seal(k, { "v": 1, "text": <≤ 5000, markdown>, "media": [<media object, §9>…] (≤ 6, each with its own key), "tags": [<hashtag>…] (≤ 10, lowercase), "name": <the writer's alias, ≤ 40>, "at": <ms of the first version>, "label"?: "adult" \| "ad", "diary"?: <the d of one of the writer's diaries>, "step"?: <≤ 40, such as "Week 3">, "pinned"?: true })` |

`k` is the key `kid` names: the space key for an entry to the space, else one of the author's audience keys. A reader without the key does not show the entry. An entry with a `label` (for adults, or an ad) is shown to people with an account on the reading hub only; everyone else sees that it is there. Editing republishes under the same `d` (keeping `at`), possibly under another key; deleting publishes `seal(k, { "del": 1, "u": <ms> })` under the same key.

**Diaries** (0.32). A diary is a series of the writer's entries, such as a grow from seed to harvest:

| | |
|---|---|
| kind | **30821** (addressable) |
| tags | `["d", <random id>]`, the space's `a` tag (as an entry's), `["key", <kid>]` |
| content | `seal(k, { "v": 1, "title": <≤ 80>, "about": <≤ 1000, markdown>, "cover"?: <media object, §9>, "name", "at": <ms it began>, "last": <ms of its newest entry or change>, "label"?: "adult" \| "ad", "done"?: true, "pinned"?: true })` |

It is sealed like an entry, to the space or one of the writer's audiences, and keeps that audience: an entry that names it in `diary` is sealed with the diary's key, whatever the composer chose. Which entries belong to a diary is inside their seals, so relays see a diary and entries, not the link between them; a reader takes the writer's entries that name the diary, oldest `at` first. A new entry in a diary republishes the diary with a later `last` (the Diaries tab lists the diaries written to last first); `done` closes a diary to new entries; deleting a diary publishes `{ "del": 1 }` under its key and leaves its entries as they are. Marks and reports (below) work on a diary as on an entry, with `["k", "30821"]`.

**Signatures** (0.37). A writer whose device has the second secret signs every entry, diary and deletion of theirs with their post-quantum signing key (§17). The signature is the last field inside the seal, so relays see nothing new: `"ps": { "s": <the signing key's fingerprint, hex>, "sig": <base64url ML-DSA-65 signature> }`, over the UTF-8 of `wjs/pq/post/v1|<writer's pubkey>|<kind>|<d>|<hex sha256 of the JSON of the sealed object without ps, as it stands>`. Because the address is in it, a signature does not move to another post. A reader that holds a signing key of the writer with that fingerprint (their key event's own, or an earlier one it vouches for) checks the signature after opening the seal. A signature that does not hold drops the post, as a forged envelope is dropped (§17). One that holds is shown as a small shield beside the name. A reader that holds no such key (a writer it has never looked up) shows the post as before and checks it as soon as the key is there, on a page that is already open too: the post gets its shield then, or goes when the signature does not hold. A post without `ps` (one from before 0.37, or from a device without the second secret) is shown as before, without the shield, so years of earlier posts are not marked as suspect. A signature is 3.3 KB of the sealed object.

**Pins.** `pinned` on an entry or a diary is its writer's: what they pinned shows at the top of their page, for whoever can read it. A pin a reader sets is theirs alone, kept in their settings (`feed`, `pinnedDiaries`, §3).

**Comments**: kind **30822** (addressable), `["d", <random id>]`, `["a", <entry address>]`, the entry's space `a` tag, `["key", <the entry's kid>]`, content `seal(k, { "text": <≤ 1000>, "name", "at" })` with the entry's key; deleted like entries. **Likes**: NIP-25 kind 7, `+` (an empty content takes it back; the newest per person counts), with `["a", <entry address>]`, `["p", <author>]`, `["k", "30820"]`. **Reports**: §4, with `["a", <entry address>]`, `["e", <entry id>, <type>]`, `["k", "30820"]`. A report by one of the space's moderators folds an entry away on its own; otherwise three reports do, by people the reader has not blocked and, on a hub with a rule for it, whose accounts count (§12). Likes, reports and who commented on what are visible to relays; what an entry or a comment says is not.

**Marks.** An entry whose writer did not label it can still be marked for adults or as an ad, which has the same effect as the writer's `label` (`shared/social.js`):

- A person asks for a mark with a §4 report of type `other` carrying [NIP-32](https://github.com/nostr-protocol/nips/blob/master/32.md) tags `["L", "wjs/mark"]`, `["l", "adult" | "ad", "wjs/mark"]`. Such a report does not count towards folding. Two of them for the same mark, by people the reader has not blocked and whose accounts count (§12), mark the entry (18+ before ad).
- A moderator of the space marks with a NIP-32 label event, kind **1985**: `["L", "wjs/mark"]`, `["l", "adult" | "ad" | "none", "wjs/mark"]`, `["a", <entry address>]`, `["p", <author>]`, `["k", "30820"]`, the space's `a` tag; empty content. `none` means "fine as it is". A moderator's report asking for a mark counts as such a label. Only labels by the space's moderators (§12) count; the newest decides, by `created_at`, then the lower id.
- A moderator's label is a review: it is stamped after every report and label the moderator's device has seen on the entry, and from then on it decides the mark (`none` clears any), and only reports made after it count towards folding. So `none` also lifts a fold that reports caused; a moderator's own report still folds.
- The writer's own `label` stands whatever the marks say. A hub shows its moderators the entries with reports made since the last review, whoever made them but for people who are banned; since 0.38 in the market too, where `none` settles the reports on a listing.

## 14. The market

**Listings.**

| | |
|---|---|
| kind | **30830** (addressable) |
| tags | `["d", <random id>]`, `["a", <space address>, <relay>]`, `["key", <kid>]` (§13: the space key, or one of the seller's audience keys for a listing to friends or a circle), `["expiration", <unix seconds>]` (NIP-40, 1 to 90 days after the version), and on a listing to the space `["L", "wjs/label"]` and its search labels |
| content | `seal(k, { "v": 1, "title": <≤ 100>, "text": <≤ 3000, markdown>, "category": "seeds" \| "cuttings" \| "gear" \| "other", "price": <≤ 40, free text>, "from": <ISO 3166-1 alpha-2>, "ships": [<country> \| "EU" \| "WW"…] (≤ 30; empty: pickup only), "pickup": <bool>, "media": [<media object>…] (≤ 8), "contact": <≤ 200>, "status": "open" \| "reserved" \| "sold", "name": <≤ 40>, "at": <ms of the first version> })` |

A listing needs a title, a category and a country; a reader drops one that has expired (its seller still sees it, to renew). Marking it reserved or sold, changing or renewing it republishes it under the same `d`; deleting publishes `seal(k, { "del": 1, "u" })` with a one-day expiration. Reports: §4 with `["a", <listing address>]`, `["e", …]`, `["k", "30830"]`; one by a moderator of the space folds a listing away by itself.

**Who sells** (`shared/sellers.js`). A market mount may have a rule, `sellers: { space, posts, likes }` in the distribution (and in `hub.json`'s mounts): someone sells there when they have `posts` entries in the feed space `space` (§13: sealed to the space, not to an audience; the newest version not a deletion), each with a `+` as the newest reaction of at least `likes` people other than the writer whom the reader has not blocked; or when a moderator of the market's space approved them. An approval is a NIP-32 label, kind **1985**: `["L", "wjs/seller"]`, `["l", "approved" | "revoked", "wjs/seller"]`, `["p", <seller>]`, the market space's `a` tag; empty content. The newest by any of the space's present moderators counts; `revoked` stands over the posts. On a hub that says whose likes count (§12), a like counts here only when its writer's account does, and posts make a seller only of someone whose own account does; an approval needs neither, and nobody banned sells. Since 0.35 a reader keeps each moderator's decisions apart and asks who the moderators are when it decides, so a moderator the owner has removed from an owned space no longer counts, nor do their reports and marks (§13), and one added counts at once; until then a page kept the moderators it had when it opened. A reader does not show a listing whose seller does not sell there (its seller and the space's moderators see it, marked); the form for a new listing tells someone who does not sell yet what it takes. Without a rule anyone sells. `posts: 0`: approval only.

**Search labels** let a relay filter what it cannot read. For each word of a listing (`cat:<category>`, `from:<country>`, `to:<destination>` for each place it ships to, `cat:<category>|to:<destination>`, and with pickup `pickup:<country>` and `cat:<category>|pickup:<country>`) the listing carries `["l", <label>, "wjs/label"]` with

```
label = hex(HKDF-SHA-256(<space key>, info = "wjs/label/v1|" + <word>))[0..16)
```

A buyer asks `{ "kinds": [30830], "#a": [<space>], "#l": [<labels>] }` for the words of their search, any of which matches: a buyer in Austria looking for seeds asks for `cat:seeds|to:AT`, `cat:seeds|to:EU` and `cat:seeds|to:WW`. Anyone who knows the space's address computes the same labels: they keep a listing's category and countries off plain view, as the space key keeps its content, and do not make them secret. A listing to friends or a circle carries no labels.

**Contact.** A buyer writes to a seller in the chat; a chat link may carry a draft, `#/dm/<pubkey>?text=<the message>`, which the chat puts in its composer unsent. The listing's `contact` is shown on request.

## 15. The calendar (CalDAV)

The calendar app keeps nothing on nostr but its settings (§3, namespace `calendar`): the calendar is the person's CalDAV server (Nextcloud first). The page talks to it directly, or through the hub when the hub's container forwards `/remote.php/dav/` to a Nextcloud beside it (`HUB_CALDAV`; `hub.local.json` then says `"caldav": "/remote.php/dav/"`, the address the app offers). A server on another origin must answer CORS for the hub's origin: methods `GET PUT DELETE PROPFIND REPORT OPTIONS`, headers `Authorization Content-Type Depth If-Match If-None-Match Prefer`, exposed `ETag`. Requests carry HTTP Basic authorization (an app password), no cookies.

Reading: RFC 4791 discovery (`/.well-known/caldav`, `current-user-principal`, `calendar-home-set`), the calendars that hold `VEVENT`, then a `calendar-query` with a time range and a `calendar-multiget`. A series is expanded on the device (RRULE, RDATE, EXDATE, overridden occurrences by `RECURRENCE-ID`); a `TZID` without a `VTIMEZONE` in the object is read with the browser's rules for that zone. Since 0.35 what a server answers is bounded: an answer is read no further than 16 MiB and within 30 seconds (`cal.error.tooBig` says so), at most 50 calendars are read, four at a time, an object over 1 MiB is skipped, a series gives at most 1000 occurrences in a range and all calendars together 5000, a series is followed no further than 5000 steps per range, and a rule that repeats every second or minute is shown once. Until 0.35 one calendar could hand the page an endless answer or an event every second.

Writing (`PUT` with `If-None-Match: *` for a new object, `If-Match: <etag>` for a change, `DELETE` with `If-Match`), one `VEVENT` per object, `<uid>.ics`:

| property | written |
|---|---|
| `PRODID` | `-//kiwi-framework//calendar//EN` (a new object) |
| `UID`, `DTSTAMP`, `CREATED`, `LAST-MODIFIED`, `SEQUENCE` | as RFC 5545 has them; `SEQUENCE` goes up on a change |
| `DTSTART`, `DTEND` | a whole-day event as `VALUE=DATE`, the end exclusive; otherwise the wall clock with `TZID=<the device's IANA zone>` and a `VTIMEZONE` for it made from the browser's rules (each offset change of the year as a yearly rule, the n-th or last weekday of its month); UTC where the browser names no zone |
| `RRULE` | `FREQ=DAILY \| WEEKLY \| MONTHLY \| YEARLY` as chosen; a rule set elsewhere is kept as it is |
| `EXDATE` | one occurrence taken out of a series, in `DTSTART`'s form |
| `VALARM` | `ACTION:DISPLAY`, `DESCRIPTION:<title>`, `TRIGGER:-PT<n>M` (`PT0S` at the start); kept as they are when an edit does not touch the reminder |
| `SUMMARY`, `LOCATION`, `DESCRIPTION` | as typed; an empty one is removed |

A change keeps every property it does not set (attendees, categories, a client's own). Moving a series or changing how it repeats drops its `EXDATE`s and overridden occurrences, which would no longer fit. Reminders go off on a device while a page of the calendar is open there, each once (`wjs.calendar.fired` in local storage), a missed one up to fifteen minutes late; other clients of the same calendar show them as they do.

