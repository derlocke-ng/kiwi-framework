# feed

A feed on nostr: entries with photos, hashtags, likes and comments, for the community a mount serves, for friends, for one circle of them, or for yourself alone. Nothing leaves the browser in clear: every entry is sealed, and photos are encrypted with keys that travel inside it. Since 0.37 every entry and diary is signed with the writer's post-quantum key, and a small shield beside the name says the signature held for a reader who knows that key. A post whose signature does not hold is not shown. A photo loads by itself from your media servers, the hub's, and a friend's; one from anyone else on a server you do not use waits for a tap, since that server would learn who looked (0.35). One of the framework's own apps; [Armory](https://github.com/derlocke-ng/armory) mounts it as **Outpost**, its grow reports (`framework: 'feed'`).

## Who reads an entry

| audience | sealed with | who reads it |
|---|---|---|
| the space | a key derived from the space's address (`shared/spaces.js`) | everyone using a hub that serves the space; relays, crawlers and other nostr clients see ciphertext |
| friends | the writer's friends key in its current epoch (`shared/audiences.js`) | the writer's friends, including friends added later; someone unfriended reads nothing posted after |
| a circle | that circle's key | the circle's members, the same way |
| only me | a key no one else is ever given | the writer's own devices |

The audience keys are derived, so every device of the writer has them: until 0.34 from the writer's nostr key, since then from their second secret (each audience gets one new epoch for that; what was posted before stays readable). The current key goes to each member once, as a gift-wrapped rumor (kind 7805), in a post-quantum envelope to members who have a key for one; a new epoch starts when someone leaves, and once more the day the last member who got the key in a plain wrap has such a key. A friend added later is given the keys of every epoch since someone last left, so they read what was posted before they came, as the composer promises. The composer says how many readers still get the key the old way. A reader keeps the keys they were given in their encrypted account settings, so every device of theirs reads the same entries. The space key is not a secret: anyone can derive it from the address in a hub's `hub.json`. It keeps a community's entries off plain view, not from a determined reader.

## What is on the wire

- An **entry** is a kind 30820 addressable event: `d` a random id, `a` the space (on a mount on a space), `key` the id of the key it is sealed with (16 hex characters of its SHA-256); content sealed (`docs/protocol.md` §1) to `{ v: 1, text, media: [<media object>…], tags: [<hashtag>…], name, at }`. Editing republishes under the same `d`; deleting publishes `{ del: 1 }` under the same key.
- A **diary** (0.32) is a kind 30821 addressable event sealed like an entry: `{ v: 1, title, about, cover?, name, at, last, label?, done?, pinned? }`. An entry in it carries `diary` (the diary's `d`) and `step` inside its own seal and is sealed with the diary's key; relays see no link between them. A new entry republishes the diary with a later `last`; deleting a diary leaves its entries.
- **Pins**: `pinned` inside an entry or a diary puts it at the top of its writer's page; the diaries a reader pins in the Diaries tab are in their settings (`feed`, `pinnedDiaries`).
- A **comment** is a kind 30822 addressable event with the entry's address in an `a` tag and the entry's `key`, sealed with the entry's key: `{ text, name, at }`.
- **Likes** are NIP-25 reactions (`+`, an empty content takes one back) with the entry's `a` and `["k", "30820"]`; **reports** NIP-56 with the entry's `a`, `e` and `k`. A report by one of the space's moderators folds an entry away on its own, three by others do. On a hub that says whose likes and reports count (`standing`, `docs/protocol.md` §12), new accounts' reports go to the moderators and fold or mark nothing.

## Files

| File | What |
|---|---|
| `data/feed.js` | opening, posting, editing, deleting entries, diaries and comments; pins; likes and reports; routes |
| `shared/social.js` (the framework's) | the likes, comments and reports of the entries a page shows |
| `state.ts` | the context and the hooks the pages share |
| `pages/` | the feed (tabs: the space, diaries, friends, mine), an entry with its comments, a diary (`Diaries.tsx`: the index every screen asks for a diary's title, the tab, the form, the page), a person with what they pinned, the composer, the settings |
