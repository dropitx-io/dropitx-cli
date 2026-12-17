# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
