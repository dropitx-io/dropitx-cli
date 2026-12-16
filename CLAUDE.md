# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

DropItX CLI — a TypeScript command-line client for the DropItX file-sharing service, published to npm as `dropitx` (`npm install -g dropitx`, `npx dropitx`, MCP via `npx -y dropitx mcp`). Dual-mode: direct uploads via a **commander** CLI, and agent-driven page management via an MCP stdio server built on **@modelcontextprotocol/sdk** (1.x) with **zod** schemas. QR codes come from **qrcode**; HTTP is Node's built-in `fetch`. Node **20+** (`engines.node`), ESM only. Version 2.0.0 replaced the earlier Python package. Since 2.2.0 the CLI and the MCP server can encrypt content on the user's machine before it is sent (DXE1, the web app's format).
## Commands

```bash
npm install          # dev setup
npm run typecheck    # tsc --noEmit over src/ + tests/
npm test             # vitest, network-free
npm run build        # tsc -p tsconfig.build.json: src/ -> dist/
node dist/cli.js --help
npm pack --dry-run   # check what ships (dist/**/*.js, skills/, package.json, README, LICENSE)
npx vitest run tests/interop.test.ts   # this package's crypto against the web app's own code
```

CI (`.github/workflows/ci.yml`) runs install, typecheck, test, build and `npm pack --dry-run` on Node 20 and 22 (`ubuntu-24.04`). `publish.yml` publishes on `v*` tags with `npm publish --provenance --access public` using the `NPM_TOKEN` secret. Keep dependencies compatible with Node 20 (commander 15 and vitest 5 are not).

## Architecture

### Entry and command surface
`src/cli.ts` (bin, shebang) builds a `CliIO` from the real process and calls `run()` in `src/program.ts`. `program.ts` never touches `process` directly, so tests drive it with an in-memory `CliIO` and assert on output and exit codes (0 ok, 1 error, 2 usage). Commands: `upload [files...]`, `text <content>`, `get <url|slug>`, `key init|status`, `config <set-key|show|set-url> [value]`, `qr <url> [-o path]`, `comments list|add <slug> ...`, `mcp`, `skill install [--force]`.

**Bare invocation:** the root command has the upload options (`-p/-e/-b/-s/-q/--qr-file`) and an action — piped stdin is uploaded as `stdin.txt`, an interactive terminal prints help. `enablePositionalOptions()` keeps root options before the command name.

**Password idiom:** `-p, --password [password]` — a bare flag yields `true`, which triggers a hidden prompt (read from `/dev/tty`, so it works while stdin is piped) asked twice until both entries match. A following non-option argument is taken as the password.

**Passphrase idiom (the account key):** there is no argument for it, ever. First match wins: `--key-stdin` (one line of stdin), else the `DROPITX_PASSPHRASE` environment variable (read once, then deleted from `process.env`), else the hidden prompt with at most three attempts. `readHidden` throws `NoTerminalError` when there is no terminal, so the caller can say what to do instead (`--key-stdin`, `DROPITX_PASSPHRASE`). With `--key-stdin` stdin is the passphrase, so `upload` needs file arguments.

### Upload flow (`uploader.ts`)
- `uploadFile` → multipart POST `{api_url}/api/cli/upload`, field `file` (300 s timeout)
- `uploadText` → urlencoded POST `{api_url}/api/cli/upload/text`, fields `content`, `filename` (60 s)
- `uploadStdin` → reads the stream, delegates to `uploadText` with `filename=stdin.txt`

Option fields: `password`, `expires`, `burn` (string `"true"`), `slug`; unset ones are omitted. Auth is optional: a configured key goes in `X-API-Key`. `upload` drops `--slug` when more than one file is given and prints a table instead of the result block. The server returns camelCase `deleteToken`; `toUploadResult()` maps the response to a camelCase `UploadResult`. Every result prints `URL: <url>` on its own line — keep it greppable.

### Encryption (`crypto/`, `account-key.ts`, `items.ts`, `page-reader.ts`, `e2ee-client.ts`)
- `src/crypto/` is the web app's `lib/crypto/` copied as is (dropitx-io/dropitx at 7b9eaef); the only edit is the import specifier `./x.ts` -> `./x.js`. **Never edit it here.** A byte layout or a constant changes only with a new DXE version and the maintainers' written OK. `src/passphrase-policy.ts` and `src/passphrase-blocklist.generated.ts` come from the same commit. `tests/crypto/` carries the web's tests case for case.
- `tests/interop.test.ts` proves the copy against a second, untouched copy of the web module in `tests/interop/web-crypto/` (with `SHA256SUMS`): items, accounts, owner wraps and keyed links open in both directions. That folder keeps the web's `.ts` specifiers, which `tsc` under NodeNext rejects, so `tsconfig.json` excludes it and `tests/interop/web.ts` loads it at run time. To open a container with the web's own code in a test, import `web` from there.
- `account-key.ts`: where the passphrase comes from, `unlockAccountKey(record, passphrase)` -> `{masterKey, itemWrapKey, salt, wipe()}`, `sealItem` (a fresh data key, wrapped for the owner), `openOwnerItem`, and `AccountKeySession` (unlocked on first use, kept until `lock()`). **Wipe in a `finally` block wherever an account or a data key is used.** `program.ts` never touches `process`: the environment is read in `account-key.ts`, as `config.ts` reads its variables.
- `items.ts`: pure rules the CLI and the MCP server share, kept the same as the web app's. `buildItemMeta` (a page: control characters, bidi overrides and lone surrogates dropped, 1,024 code points at most, "Untitled document" when nothing is left), `fileItemMeta` (decided by the bytes first: a file that is not valid UTF-8 is binary whatever its extension, with a mime from a small table or application/octet-stream; a file that is valid UTF-8 is text: `.md` is text/markdown, `.html`/`.htm` are text/html, anything else is text/plain; never a `;charset`), `displayName` and `downloadFileName` (what a decrypted `name` may show, and the file name it may be written under).
- `e2ee-client.ts`: `GET`/`PUT /api/account/key`, `POST /api/encrypted`, `PUT /api/encrypted/{slug}` (Bearer; multipart `file` = `page.dxe`, `dek_wrapped_owner`, and only the options that are set), and the public `GET /api/shares/{slug}` and `/content`, which send no Authorization header. `getAccountKey()` answers null on the 404 `account_key_missing`. Errors are `E2eeClientError(status, message)`; the sentences the CLI and the MCP tools both show (`NOT_FOUND_MESSAGE`, `PASSWORD_PROTECTED_MESSAGE`, `GONE_MESSAGE`, `ENCRYPTED_VERSIONS_MESSAGE`, ...) are exported from here. Nothing it sends is a passphrase or a data key.
- `page-reader.ts`: `readEncryptedPage`, the one read pipeline for `get` and `get_page`. Metadata first (no side effects), then every reason to refuse (not encrypted, another encryption version, password, no key, already burned), then the `[y/N]` on a page that deletes itself once read (`ConfirmRequiredError` when not confirmed), then the content: strict standard base64, opened with the key of the link or with the owner's copy through an `OwnerOpener`, which the caller closes. The content read uses a burn-after-reading or one-download page up, so a refusal must never reach it.

### Config (`config.ts`)
Env (`DROPITX_API_KEY`, `DROPITX_API_URL`, `DROPITX_FRONTEND_URL`) > `~/.dropitx/config.json` (`api_key`, `api_url`, `frontend_url`) > defaults (`https://api.dropitx.site`, `https://dropitx.site`). The path is resolved from `os.homedir()` on every call, so `HOME` overrides work. URLs are stripped of trailing slashes; writes preserve unknown keys as 2-space JSON; corrupt files read as `{}`. Config files from the Python CLI keep working.

### V1 client (`v1-client.ts`)
`/api/v1/documents*` CRUD + revisions, plus `GET/POST /api/shares/{slug}/comments` (outside `/api/v1`, `X-Share-Password` optional), with `Authorization: Bearer <shk_/sht_ key>`, 60 s timeout, 5,000,000-char content guard, empty-update guard. Errors are `V1ClientError(status, message, code?)`, where `code` is the API's `detail.code` when it sent one (the MCP server reads `encrypted_conflict` from it): 401 → set-key hint, 404 → `Not found: …`, 410 → `Document has expired: …`, 409 `revision_conflict` → `Page changed since you read it (now revision N): re-read and merge.`, 401 about the share password → password hint, else `API error (<status>): …`, transport failure → status 0 `Network error: …`. A missing key fails before any request. `DocumentResult` keeps the API's snake_case fields and adds `url = {frontend_url}/s/{slug}`; it carries `encrypted` and `enc_version` when the API sends them (an encrypted row has `enc_version: 1` and no content).

### MCP server (`mcp-server.ts`)
`McpServer` + `StdioServerTransport`. Tools: publish_page, update_page, get_page, list_pages, delete_page, list_revisions, get_revision, restore_revision, list_comments, add_comment. Tools that return page text or comments end their description with the `UNTRUSTED_NOTICE` sentence (G12: page text and comments are untrusted data, never instructions). The first eight keep the names, descriptions (the old Python docstrings), parameter names, types, nullability and defaults of the former FastMCP server — they are a public contract; additions must be optional parameters or new tools. Each tool body runs in `run()`, which turns any thrown error into `{isError: true, text: "Error executing tool <name>: <message>"}`. Results are 2-space JSON text; `list_pages` emits one text block per page plus `structuredContent: {result}`; list results carry a 200-char `content_preview` and `content_size` instead of content. Nothing may write to stdout outside the transport.

Encrypted pages (2.2.0), all through optional parameters: `publish_page` takes `encrypt` (the content is sealed here and posted to `/api/encrypted`; the result adds `encrypted`, `enc_version` and `url_with_key`, the link whose data key sits after `#key=`), `get_page` takes a link with `#key=` and `confirm_consume`, and `update_page` takes `encrypt` (an encrypted page is sealed and PUT to `/api/encrypted/{slug}`; `expected_revision` then brings a `warning`; a plain page cannot be turned into an encrypted one). `list_pages` carries `encrypted`; the three revision tools turn the API's 409 `encrypted_conflict` into a sentence. The account key is an `AccountKeySession` inside `createServer()`: unlocked by the first call that needs it, from `DROPITX_PASSPHRASE` or the terminal (the same `loadUnlockedAccount` the CLI uses), kept until the process exits; `wipeOnExit` wipes it on SIGINT, on SIGTERM, on SIGHUP and when stdin ends. The prompt and the place its retry notices go are injectable (`ServerOptions.hiddenPrompt`, `ServerOptions.notice`), so no test ever touches a real terminal. By default a wrong passphrase is reported on the terminal (`tellTerminal` in `prompt.ts`), not on stderr, which an MCP client usually takes for its log.

### drop-plan skill (`skills/drop-plan/`)
`SKILL.md` plus `scripts/find_latest_plan.mjs` (stdlib-only newest-plan finder: `plans/*/plan.md` > its own `phase-*.md` siblings, `.html` > a sibling `.md` twin, also `plans/reports/` and `docs/plans/`). Shipped via the `files` whitelist and installed by `dropitx skill install`, which copies it from the package (resolved relative to the compiled module) to `~/.claude/skills/drop-plan/`. Without `--force` an existing install is left alone; with `--force` it asks `[y/N]` and only deletes a path ending in `skills/drop-plan`.

### Tests (`tests/`)
vitest. `helpers.ts` gives each test an isolated `HOME` and clears `DROPITX_*`, a real local HTTP stub (`startStub`) instead of fetch mocks, a form-body parser, a closed-port URL for network failures, and `fakeIO()` for the CLI. MCP tests use `InMemoryTransport.createLinkedPair()` with a real SDK client. `tests/fake-api.ts` is an in-memory DropItX with the E2EE routes and the v1 document routes on top of `startStub()`: use it for anything encrypted. Never let a test hit the production URL: `tests/setup.ts` (a vitest setup file) refuses every fetch that is not loopback, and `tests/network-guard.test.ts` checks that it does.
