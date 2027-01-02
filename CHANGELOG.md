# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Encrypted vaults: notes sealed on your machine with your account key and synced with the
  server's vault routes. The server stores ciphertext only: it never sees a path, a title,
  a tag, the text or a vault's name. Every note is sealed with the id of its item, and a
  version from the server that does not name that id is not taken (format document, section 9,
  "A container of another note").
- `dropitx vault list|create|pull|push|status|put|get|search|backlinks|trash|trash remove|restore`. `put`
  saves a note from a file (or stdin) and `get` prints it as it is stored; `search` finds
  text in the title, the path, the tags and the body; `backlinks` lists the notes that link
  to one; `trash` lists the copies in the trash (the last version of a deleted note, and
  the text a note had before another device changed it), each kept for 30 days from the
  day it came, at most 1,000 copies and 1 GiB across all trash copies (including deletes)
  and no container over 10 MiB; `trash remove [vault] <id> [--copy <cameAt>]` removes
  trash copies for good; a full trash or failed trash write stops deletes from the server
  as well as replacements, marks the note `trash-full`, and queues the item to be re-read
  from the server in subsequent runs (at most 100 items per run, oldest waiting first);
  `restore
  <vault> <id>` brings a copy back: a deleted note as a new version of the same note, any
  other copy as a conflict copy; of several copies of an item it brings back one (the copy
  of the delete, else the last that came), and an earlier copy can be brought back by no
  command. `<vault>` is a
  vault's id or its exact name, and is left out when the account has one.
- Vault write rate limits (`429` with `Retry-After`): `vault push`, `vault put` and
  `vault restore` stop immediately without sleeping or retrying, record the `Retry-After`
  hold in `state.json` across runs, mark unpushed notes (`rate-limited`), and send no
  writes until the `Retry-After` time passes. Every API error that leaves a note unpushed
  (`400`, `401`, `403`, `404 vault_not_found`, `413 storage_limit`, `413 item_too_large`,
  `403 item_limit_reached`) marks the note with its own reason and stops further blocked
  requests in the run.
- `vault pull`, `vault status` and `vault trash` never ask for the passphrase: a `<vault>`
  named by its name needs the passphrase given with `--key-stdin` or `DROPITX_PASSPHRASE`,
  and without it the command exits 2 and says how to name a vault.
- Conflict copies. A save is sealed and staged on the machine first, then sent with the
  revision it is based on. A write based on an old revision never overwrites the server's
  note: when the note changed there, the server's note stays and the local text becomes a
  conflict copy, `plan (conflict copy 2026-12-17 143005 UTC).md`, whether the two changed
  the same line or different ones. A conflict always makes a copy, and no line merge is
  made, until the format can prove which text a save started from. A save count cannot:
  a version from another line of saves can carry a higher count without ever having seen
  the text a save started from, and merged with it, every line it never saw would be lost.
  When the two texts are the same, nothing is copied. A save that replaces a write still
  waiting continues that edit: it is a conflict when the note moved on since, so it never
  writes over a change that edit never saw. When a newer version from another device takes
  the note, the text this machine had goes to the trash for 30 days and the note is marked.
  When the trash is full, that change is not taken: the note keeps its text and is marked,
  and `vault pull`, `vault push`, `vault put` and `vault restore` exit 1 and name the notes
  that are behind, whenever any note of the vault is behind; the read commands keep their
  warning and exit 0.
- An edit of a note that was deleted on another device puts the note back under its own id,
  instead of becoming a conflict copy. When another live note on this machine has the
  edit's path, the note comes back at the next free path (` 2`, ` 3` before `.md`) with a
  key at hand; a push without a passphrase cannot see a path and sends the edit as it was
  sealed.
- The save count, and what a version from the server is (format document, section 9,
  "Versions that did not see each other"). Every version carries `dx-save-count`, one over
  the highest of any count the machine has seen for the note, the count of a version it
  holds and has not pushed, and the count of the version from the server that made the
  save. What the server answers is opened
  and checked before it is shown or searched, and the count is no reason to refuse it. A
  version is refused when it does not open, its meta is not a note's, its text cannot be
  read as a note, or its count is missing or has another form. With a version of its own
  for the note, the CLI saves that one again over it and says so; with none, it keeps the
  refused version aside under `Unsorted/<item id>.md` and sends nothing. The version that
  goes back is the note the machine holds, or an edit of it that continues the note: an
  edit waiting in conflict with the note becomes a conflict copy first, and the note goes
  back. A container the
  machine already synced, handed back at another revision, is a replay: it gets nothing,
  and the next push for the note names that revision. A valid version in a container never
  synced, with a count over the highest or for an item never seen, is the note. A valid
  version with a lower count, or the same count in another container, is a concurrent
  edit, since each device counts what it has seen: it is never refused and never dropped.
  After a delete it brings the note back. On a note this machine holds, its own text stays
  (saved once more and pushed on the revision the server reports) and the other text
  becomes a conflict copy, with an edit of its own waiting too. When the version from the
  server has the text a waiting edit started from, nothing changed for the edit: it is
  saved once more and pushed over that version, and no copy is made. On
  a live note the highest count this machine has seen never goes down: it stays the higher
  of that one and the concurrent version's count. The
  state keeps the SHA-256 of the last 128 containers of each item (when the list is full,
  the oldest goes) and the marks of section 9: `refused-version`,
  `no-revision-to-replace`, `refused-version-ignored`, `left-for-next-run`,
  `replayed-version`, `earlier-text-in-trash`, `trash-full`, `back-after-delete`,
  `concurrent-edit`, `your-edit-is-a-conflict-copy` and
  `edited-here-after-delete-elsewhere`; the two that tell of a wait end with it. A client
  sends at most three requests to push one item in one sync run. A replace the server
  answers 404 `item_not_found` is sent as a create by the next run. The check saves its state once per 100
  accepted versions and once at the end of a pass, so a first pull of a large vault is not
  held back by it; a run that stops between two saves loses nothing.
- The item format follows the web app's format document `docs/vault-item-format.md` (web
  main `0c4f041`), with the web
  app's own format library and test vectors of `b7c41de`, which are the same files there.
  The web app's
  own format library is copied as is into `src/vault/web/` and finds the links, the body
  tags, link resolution, the case folding of paths and tags, tag validity and the form of
  the save count, so the CLI reads the same links and tags as the web app. The web app's own
  test vectors and its corpus (44 notes) are part of the tests.
- MCP server: `vault_search`, `vault_read`, `vault_write` and `vault_backlinks`.
  `vault_write` always sends an `expected_revision` and names the conflict copy it made,
  also one the server did not take, which stays on this machine and is never pushed (then
  with `kept: true`). It
  answers `restored_after_delete: true` when it put a deleted note back (with `restored_path`
  when another note has the path and it came back at the next free one). There is no tool
  for the trash. `vault_read` answers `conflict_copy_of` and `marks`, `vault_search`
  answers `marked`, and every result of the four carries `pushed_back`: the versions the
  call pushed back over a refused one on the server, each with the conflict copy made of
  the server's text (`copy: {id, path}`) when that version was a concurrent edit, so a
  change to the vault is never only on the terminal.
- Marks. A note that breaks a rule of the format; a note that met a refused, a replayed or
  a concurrent version on the server, came back after a delete, was edited here after a
  delete on another device, has an earlier text in the trash, or whose edit became a
  conflict copy (`refused-version`, `replayed-version`, `back-after-delete`,
  `concurrent-edit`, `edited-here-after-delete-elsewhere`, `earlier-text-in-trash`,
  `your-edit-is-a-conflict-copy`, with the marks of a replace not sent, of a refused
  version ignored after a delete, of a 409 body left for the next run and of a full
  trash); and a conflict copy kept on
  this machine are marked, in the names of the format.
  `vault search` shows a marked note's marks in words on its first line and `vault status`
  counts each one. A note is a conflict copy by `dx-conflict-copy-of` alone, never by its
  name.
- A conflict copy the server would not take is kept as a note on this machine: `search`
  lists it with the mark `kept on this machine, not pushed`, `get` prints it, and saving
  its path again makes a new note on the server.
- `src/vault/format.ts`, the web app's vault item format in one module, built on the copy
  in `src/vault/web/`: the `yaml` package for the front matter.

### Security

- The vault cache in `~/.dropitx/vaults/` holds ciphertext only: `items/` (what the server
  answered last), `accepted/` (the versions that passed the check), `refused/` and `trash/`,
  one file per item named by its item id (`trash/` keeps one file per container of an
  item, under `trash/<item id>/<sha256>.json`), and `state.json`; new files are 0600 and new
  folders 0700, and every write goes through a temp file and a rename. Two tests search every byte of it, and every part of every
  request the API receives, for note text, the vault name and the passphrase.
- The account passphrase is asked for only when a step needs it. `vault pull`, `vault
  status` and `vault trash` never ask; `vault list`, `vault status` and `vault trash` read
  vault names and note paths only when the passphrase is given with `--key-stdin` or
  `DROPITX_PASSPHRASE`.
- A version the server answers is not shown or searched until the key has checked
  its save count, so a server that repeats an old version, or loses one, cannot pass it for
  the note. A refused version of a deleted note is ignored: nothing is ever sent over it.
- One process syncs a vault at a time. A process that wants the vault writes a lock file
  of its own into the vault's folder, complete when it appears, and is inside only when a
  second look shows no other live one; the file of a process that is gone is ignored and
  removed. A lock file that is there and cannot be read refuses the others too, whatever
  its age, and is never removed: it may be a running process's own. Of two processes that
  meet on a free folder, the one whose file is named before the other's gives way, and the
  other waits up to a second for its file to go: the one that gives way may lose the
  processor on its way out, and if the other gave up on it, nobody would be inside. A lock
  file already a second old is a holder's, and is refused at once. Nothing is moved and
  no live process's file is removed, so two processes are
  never both inside, whatever the timing: each holds a file that nobody alive takes away.
  A process releases only its own file, and the lock is released after a failure too. A
  run that made the vault's folder for the lock alone removes it again, so an unknown
  vault id leaves nothing behind.
- A `state.json` that is there but cannot be read is never taken for an empty one: the
  commands stop and say so, and nothing is written over the staged writes in it.
- A pull is bounded: it stops when a page says there is more but the cursor does not move,
  and after 10,000 pages.
- The size of every sealed text is computed before it is sealed: a save, a conflict copy,
  a push-back and a restore over the limit for one item are never sent. A conflict
  copy over the limit is kept on this machine and is not pushed.
- `vault_write` refuses a title the format refuses (over 255 characters, on more than one
  line, with whitespace at an end, or with a control or invisible character) and a property
  key over 200 characters, before any request; nothing is written and nothing is replaced
  in silence. The `tag` of `vault_search` and the `--tag` of `vault search` must be a valid
  tag of at most 100 characters, so a long one is refused at once and never echoed.
- A path, title, tag or line that `vault search`, `backlinks`, `list`, `pull`, `push`,
  `trash` and `restore` print goes through `terminalSafe`, and a zero-width or bidirectional character in it is
  shown as a visible escape. So is the sentence of a network error in the warning that the
  server could not be reached. A key that can read but not write is refused in words, and
  the server's detail is never shown as raw JSON.
- `vault put` writes the path of the command line into the note when the file's own `path`
  is missing, is not valid, or is spelled in another case or Unicode form, so the note is
  never filed under `Unsorted/` for that.
- A front matter with a key twice, a `%YAML` or `%TAG` directive, a tag outside the YAML
  core schema, an anchor, an alias, a value more than 32 levels deep, or a block over 64
  KiB is not read, and none of it reaches a parser's values. The save count is read as the
  web app's own reader reads it (the raw scalar of the library's `readFrontMatter` through
  its `parseSaveCount`): `"4"` and `'4'` are the count 4, and `04`, `1_000`, `1.0`, `1e3`
  and a missing count are refused. A test reads every spelling with both readers and
  compares them, so a version one client accepted is never refused by the other. The YAML library is silenced, so it cannot print a tag (which
  is the user's text).
- A vault id or an item id is accepted only in the shape of a UUID, so nothing else becomes
  a file name in the cache or a path on the server.

## [2.2.0] - 2026-12-17

### Added

- End-to-end encryption with the web app's own format (DXE1). `dropitx upload <file> --encrypt`,
  `dropitx text "…" --encrypt` and the bare pipe seal the content on your machine before
  anything is sent, with your account key; the server stores ciphertext only.
- `dropitx key init` creates the account key (a passphrase, typed twice and hidden) and prints
  its recovery code once. `dropitx key status` says whether a key exists.
- `dropitx get <url|slug>` fetches a page and decrypts it on your machine, with the `#key=` of
  the link, with `--key`, or with your own copy through `--unlock`. It asks before reading a
  page that deletes itself once read, unless `--yes` is given.
- `--key-stdin` and the `DROPITX_PASSPHRASE` environment variable as passphrase sources for
  scripts. The passphrase is never a command-line argument and is never stored.
- MCP server: `encrypt` on `publish_page` and `update_page`; `get_page` accepts a link with
  `#key=` and takes `confirm_consume`; `list_pages` reports `encrypted`.
- `src/crypto`, the web app's DXE1 module and passphrase policy, with the same test vectors,
  and an interop test that runs the web app's own code against this package.
- This changelog.

### Changed

- With `--encrypt`, `--expires` takes `1h`, `6h`, `24h`, `7d`, `30d` or a number of seconds.
  Anything else prints a warning and is not sent: the server then keeps the page for 30 days.
- From the QA review of this release: an encrypted `update_page` keeps the page's name when
  `title` is omitted and its type when `filename` is omitted, and `get_page`'s hint for a
  binary item carries no key.
- From the security review of this release, where behaviour changed:
  - `get` saves a file under the page's slug when its name starts with a dot or a dash,
    so a shared link cannot create a hidden file such as `.zshenv`, nor a name a shell
    takes as an option such as `-rf`.
  - `--key-stdin` is refused in a terminal, where it would show the passphrase as it is
    typed. It is for pipes.
  - A page counts as self-deleting unless the API says `false`, `0` or `null` for
    `burn_after_reading` or `one_time_download`, so `get` and `get_page` ask first.
  - At the passphrase prompt only typed text is taken: Ctrl-U clears the line, and any
    other control character is ignored.

### Security

- A wrong passphrase, a wrong key or changed bytes fails with a fixed message that never
  includes key material, a passphrase or plaintext.
- The account key lives in memory only. In the MCP server it is wiped on `SIGINT`, on
  `SIGTERM`, on `SIGHUP` and when the client disconnects; a passphrase prompt that is
  waiting ends then as well, and the terminal is put back.
- From the security review of this release:
  - Text the API answers, such as an error's detail, an upload's address, a key record's
    dates or a comment's author and text, is shown without control characters, so it
    cannot steer the terminal. A page's own content is written as it is.
  - The MCP server's `get_page` builds the address in its hint from the caller's slug,
    never from a slug the API answers.
  - An answer from the API is refused as it arrives when it is over its limit (64 KiB for
    the account key record, 1 MiB for an item's details, 80 MiB for a page), before it is
    read whole. An answer that is not JSON is refused with a fixed sentence.
  - A hang-up (`SIGHUP`) while a passphrase is typed puts the terminal back before the
    process ends.

## [2.1.0] - 2026-12-01

### Added

- MCP: `list_comments` and `add_comment`, signed by the API key.
- MCP: `expected_revision` on `update_page`, so a write based on a stale read fails instead of
  overwriting; `get_page` returns the revision, the author and the comment activity;
  `list_revisions` takes `since`.
- MCP: every tool that returns page text or comments says that the text is untrusted data.
- `dropitx comments list` and `dropitx comments add`.

### Changed

- The README no longer mentions PyPI.

## [2.0.1] - 2026-11-01

### Changed

- Package author email set for npm.

## [2.0.0] - 2026-11-01

### Changed

- **Breaking:** the CLI and the MCP server ship on npm as `dropitx`, a TypeScript port, in
  place of the Python package. Requires Node.js 20 or newer.

### Fixed

- Launch blockers for the CLI and the MCP server.

[Unreleased]: https://github.com/dropitx-io/dropitx-cli/compare/v2.1.0...HEAD
[2.2.0]: https://github.com/dropitx-io/dropitx-cli/compare/v2.1.0...HEAD
[2.1.0]: https://github.com/dropitx-io/dropitx-cli/compare/v2.0.1...v2.1.0
[2.0.1]: https://github.com/dropitx-io/dropitx-cli/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/dropitx-io/dropitx-cli/releases/tag/v2.0.0
