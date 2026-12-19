# kiwi-network: leave kiwi-framework's protocol page out of the site

For the session that works on derlocke-ng/kiwi-network. Ask the owner before you push.

## What and why

kiwi-framework's `docs/` now has the layout the site pulls (`docs/README.md`, `docs/kiwi-docs.yml`). It has two pages, and
both are for developers:

- `architecture.md`, the decisions and the roadmap. It is in `leave` in `docs-sources.yml` already, so the site leaves it
  out.
- `protocol.md`, the wire format: every event kind, tag, content format and key derivation (12,743 words in December
  2026). It is not in `leave`, so from kiwi-framework's next release on the site would put it into the menu under *The
  framework's apps* (`docs/people/apps.md`), as a page for users. The kiwi-docs guide's checker warns about it for that
  reason ("a page for users has one task and under about 1,200" words).

The site already links to it on GitHub, from `docs/people/index.md` (its links to the framework's architecture and wire
protocol), as it does for pages in `leave`. kiwi-framework does not rename or move it to `docs/design/` because that
link, and others in kiwi-framework's and Armory's notes and code comments, point at `docs/protocol.md`.

## The change

In `docs-sources.yml`, add one line to `leave`:

```yaml
leave:
  - design/
  - ROADMAP.md
  - TODO.md
  - architecture.md
  - decisions.md
  - protocol.md
  …
```

Perhaps also add `protocol.md` to the `DEVELOPERS` pattern of the kiwi-docs checker
(`plugins/kiwi-docs/skills/kiwi-docs/scripts/check-docs.py`), so it stops warning about the page's length, and to the
list of developer pages in `reference/docs-folder.md`, with a new guide `VERSION`.

## Check first

`leave` applies to every source. Look whether another repository in `sources` has a `docs/protocol.md` that is meant for
users. Of kiwi-framework, Armory, kiwi-modules and kiwi-server, only kiwi-framework had one in December 2026; the others were
not looked at.

## Done means

After kiwi-framework's next release tag and a site build, the menu under *The framework's apps* has no protocol page, and
the link in `docs/people/index.md` still leads to the page on GitHub. Then this file is deleted in kiwi-framework, with a
line in the commit message saying where the change landed.
