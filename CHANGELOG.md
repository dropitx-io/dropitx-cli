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

### Security

- A wrong passphrase, a wrong key or changed bytes fails with a fixed message that never
  includes key material, a passphrase or plaintext.
- The account key lives in memory only. In the MCP server it is wiped on `SIGINT`, on
  `SIGTERM`, on `SIGHUP` and when the client disconnects.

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
