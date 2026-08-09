<!-- generated-by: gsd-doc-writer -->

# Configuration

Configuration for the `dropitx` CLI and MCP server is resolved from three
sources, in a single precedence order. There is one config file
(`~/.dropitx/config.json`), three environment variables, and a small set of
hardcoded fallback defaults. This document lists every setting, where it lives,
and how it is consumed.

All paths cited below are relative to the repository root
(`/Users/ddphuong/Projects/next-labs/dropitx/dropitx-cli/`).

## Resolution precedence

For every setting, the CLI checks sources in this order (highest precedence
first). The first non-empty value wins.

1. **Environment variable** — `DROPITX_API_KEY`, `DROPITX_API_URL`,
   `DROPITX_FRONTEND_URL`.
2. **Config file** — `~/.dropitx/config.json` keys `api_key`, `api_url`,
   `frontend_url`.
3. **Hardcoded default** — defined as module constants in `dropitx/config.py`.

This order is implemented in `get_api_key()`, `get_api_url()`, and
`get_frontend_url()` in `dropitx/config.py:48-90`. URL values from any source
are right-trimmed of trailing slashes via `.rstrip("/")`.

## Environment variables

There is no `.env.example` in the repository; environment variables are
consumed directly from `os.environ`. All three are optional — see
[Required vs optional settings](#required-vs-optional-settings) for which
calls fail when they are absent.

| Variable               | Required    | Default (if unset)             | Description                                                                                                          |
| ---------------------- | ----------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `DROPITX_API_KEY`      | Conditional | _(none)_                       | API key. Sent as `X-API-Key` for CLI uploads, `Authorization: Bearer` for v1/MCP calls. Overrides `api_key` in file. |
| `DROPITX_API_URL`      | Optional    | `http://localhost:8000`        | Backend API base URL. Trailing `/` stripped. Overrides `api_url` in file.                                            |
| `DROPITX_FRONTEND_URL` | Optional    | `https://dropitx.com`          | Frontend base URL used to build share links (`{frontend_url}/s/{slug}`). Trailing `/` stripped. Overrides `frontend_url` in file. |

The production backend URL (the value users typically set with
`dropitx config set-url`) is not hardcoded in this repository — the
`DEFAULT_API_URL` constant in `dropitx/config.py:9` points at
`http://localhost:8000` for local development.
<!-- VERIFY: production backend base URL (Render deployment) — set per environment via DROPITX_API_URL or `dropitx config set-url`; not stored in this repo -->

## Config file format

- **Location:** `~/.dropitx/config.json` (i.e. `Path.home() / ".dropitx" / "config.json"`).
- **Format:** JSON, two-space indented, UTF-8.
- **Created on demand:** the directory is created with `parents=True,
  exist_ok=True` by `ensure_config_dir()` (`dropitx/config.py:24-26`) the first
  time a setting is saved.
- **Corrupt/missing file is safe:** `load_config()` (`dropitx/config.py:29-38`)
  returns `{}` on `JSONDecodeError` or `IOError`, so a malformed file degrades
  to defaults rather than crashing the CLI.
- **No XDG support:** the path is hardcoded to `~/.dropitx/`; XDG environment
  variables (`XDG_CONFIG_HOME`, etc.) are not consulted.

### Keys

| Key            | Type   | Set by                                  | Description                                              |
| -------------- | ------ | --------------------------------------- | -------------------------------------------------------- |
| `api_key`      | string | `dropitx config set-key <key>`          | API key. Masked when displayed by `dropitx config show`. |
| `api_url`      | string | `dropitx config set-url <url>`          | Backend API base URL (trailing `/` stripped on save).    |
| `frontend_url` | string | _(manual edit only — no CLI command)_   | Frontend base URL for building share links.              |

### Minimal working example

```json
{
  "api_key": "sk_your_api_key_here",
  "api_url": "https://your-backend-host.example.com",
  "frontend_url": "https://dropitx.com"
}
```

`api_key` and `api_url` can be set through `dropitx config set-key` and
`dropitx config set-url` respectively (`dropitx/cli.py:212-264`). `frontend_url`
has no CLI subcommand — edit the file directly to override the
`https://dropitx.com` default.

## Required vs optional settings

### `DROPITX_API_KEY` / `api_key` — conditional

Whether the API key is required depends on which code path you use:

- **CLI uploads** (`upload_file`, `upload_text`, `upload_stdin` in
  `dropitx/uploader.py:29-172`) — **optional**. If a key exists, it is sent as
  the `X-API-Key` header; if absent, the request is sent without auth and the
  server decides whether to accept it. The client never raises on a missing
  key for CLI uploads.
- **v1 API client / MCP server** (`dropitx/v1_client.py`, `dropitx/mcp_server.py`)
  — **required**. `_get_auth_header()` (`dropitx/v1_client.py:68-77`) raises
  `V1ClientError(401, "No API key configured. Set one with
  \`dropitx config set-key <key>\` or the DROPITX_API_KEY environment
  variable.")` before any HTTP call is made when the key resolves to a falsy
  value. The same error message is shown again on a 401 from the server
  (`dropitx/v1_client.py:106-111`).

### `DROPITX_API_URL` / `api_url` — optional

Never validated at startup. If unset and `~/.dropitx/config.json` has no
`api_url` key, requests go to `DEFAULT_API_URL` (`http://localhost:8000`).
Pointing at a backend that does not implement the `/api/cli/upload*` or
`/api/v1/documents` routes will surface as HTTP errors from the server, not
as a client-side validation error.

### `DROPITX_FRONTEND_URL` / `frontend_url` — optional

Only used to construct the `url` field on `DocumentResult`
(`dropitx/v1_client.py:46`):
`f"{get_frontend_url()}/s/{self.slug}"`. CLI uploads do not consult this
setting — the `url` they return comes from the server response
(`dropitx/uploader.py:17`).

## Defaults

Defined as module-level constants in `dropitx/config.py:8-12`:

| Constant               | Value                       | Used by                                                                                  |
| ---------------------- | --------------------------- | --------------------------------------------------------------------------------------- |
| `DEFAULT_API_URL`      | `http://localhost:8000`     | `get_api_url()` fallback — every HTTP call from `uploader.py` and `v1_client.py`.       |
| `DEFAULT_FRONTEND_URL` | `https://dropitx.com`       | `get_frontend_url()` fallback — share-link construction in `DocumentResult.__init__`.    |

> **Note:** The README's "Configuration File" section shows
> `"api_url": "https://dropitx-api.onrender.com"` as an example value. That
> string is illustrative only — the actual constant in `dropitx/config.py:9`
> is `http://localhost:8000`. Users are expected to override it via
> `dropitx config set-url` or `DROPITX_API_URL` to reach a deployed backend.

### Other runtime constants (not user-configurable)

These are hardcoded and cannot be overridden via env or config file. They are
listed here so operators know the client's limits and behavior.

| Constant               | Value          | Location                    | Purpose                                                                 |
| ---------------------- | -------------- | --------------------------- | ----------------------------------------------------------------------- |
| `_TIMEOUT`             | `60` seconds   | `dropitx/v1_client.py:19`   | Per-request timeout for all v1/MCP calls (Render free-tier cold starts). |
| _(inline)_             | `300` seconds  | `dropitx/uploader.py:83`    | File-upload timeout (`upload_file` only).                               |
| _(inline)_             | `60` seconds   | `dropitx/uploader.py:136`   | Text-upload timeout (`upload_text`).                                    |
| `MAX_CONTENT_LENGTH`   | `5_000_000`    | `dropitx/v1_client.py:16`   | Max characters per v1 document; matches server-side limit.              |
| `_PREVIEW_CHARS`       | `200`          | `dropitx/mcp_server.py:28`  | Content truncation in `list_pages` / `list_revisions` MCP tools.        |

### API key display masking

`dropitx config show` (`dropitx/cli.py:236-252`) never prints the raw key. For
keys longer than 12 characters it shows `api_key[:8] + "..." + api_key[-4:]`;
shorter keys render as `***`.

## API key format and auth headers

The CLI does **not** validate the format of the API key. The prefixes below are
server-side conventions documented in `README.md:218-223`; the client will send
any string you configure.

- `sk_` — standard API key (used in CLI examples)
- `shk_` — personal API key
- `sht_` — team API key

<!-- VERIFY: which key prefixes the production backend actually issues and accepts — confirm against the DropItX dashboard, not this repo -->

The same key is sent under two different headers depending on the code path:

- CLI uploads (`dropitx/uploader.py:61-62, 114-115`) — `X-API-Key: <key>`
  (only added when a key is present).
- v1 API client / MCP server (`dropitx/v1_client.py:77`) —
  `Authorization: Bearer <key>` (always present, since the call raises if the
  key is missing).

## MCP server configuration

The MCP stdio server (`dropitx/mcp_server.py`, entry point `dropitx mcp`) reads
the same three settings through the same `config.py` resolution chain. There are
no MCP-specific environment variables or config keys — configure the API key as
you would for the CLI, and the server will pick it up.

- **Transport:** stdio only. The server reserves stdout for the MCP protocol;
  do not attach a TTY-style logger.
- **Python requirement:** 3.10+ (FastMCP SDK). The `dropitx mcp` command
  lazy-imports `mcp_server` and prints an install hint with exit code 1 if the
  `mcp` extra is not installed (`dropitx/cli.py:334-355`).
- **Auth requirement:** a key is **required** for every MCP tool, because each
  tool delegates to `v1_client`, which raises `V1ClientError(401)` on a missing
  key.

### Claude Code registration

From the `dropitx mcp --help` docstring (`dropitx/cli.py:343`):

```bash
claude mcp add dropitx \
  --env DROPITX_API_KEY=shk_... \
  -- uvx --from 'dropitx[mcp]' dropitx mcp
```

Passing `DROPITX_API_KEY` via `--env` is the recommended pattern for Claude
Code — it keeps the key out of `~/.dropitx/config.json` if you prefer.

### Generic MCP client JSON (Cursor, etc.)

From `docs/mcp-server-guide.md:40-69`:

```json
{
  "mcpServers": {
    "dropitx": {
      "command": "uvx",
      "args": ["--from", "dropitx[mcp]", "dropitx", "mcp"],
      "env": {
        "DROPITX_API_KEY": "shk_your_key_here"
      }
    }
  }
}
```

For a plain `pip install 'dropitx[mcp]'` install (no `uvx`), the same file uses
`"command": "dropitx"` with `"args": ["mcp"]`.

## Per-environment overrides

There are no per-environment files (no `.env.development`, `.env.production`,
etc.). To run against different backends, set the appropriate environment
variable in each context:

- **Local development** — leave `DROPITX_API_URL` unset; the CLI targets
  `http://localhost:8000` (the FastAPI dev server started from `dropitx-api/`).
- **CI / GitHub Actions** — `.github/workflows/ci.yml` runs the test suite
  (network-free), so no `DROPITX_*` variables are required there. Tests that
  touch `config.py` use `monkeypatch.setenv`/`delenv` to pin values per test
  (`tests/test_dropitx.py:97-115`); they do not read from a committed env file.
- **Production / personal use** — set `DROPITX_API_URL` (or run
  `dropitx config set-url`) to the deployed backend, and provide
  `DROPITX_API_KEY`. The actual production backend host is not stored in this
  repository.
  <!-- VERIFY: production backend host for DropItX — confirm against your deployment target (e.g. Render service URL), not this repo -->

## Related settings outside `~/.dropitx/`

These are not part of the CLI's own configuration, but they affect where the
CLI writes files and how it is consumed by other tools:

- **`drop-plan` Claude Code skill** — `dropitx skill install`
  (`dropitx/cli.py:363-410`) copies the bundled skill from package data to
  `~/.claude/skills/drop-plan/`. Requires Python 3.9+ (uses
  `importlib.resources.files`). Refuses to overwrite an existing install
  without `--force`; even with `--force` it prompts for confirmation before
  `shutil.rmtree`. The destination path is hard-validated
  (`dropitx/cli.py:394-395`) — the installer refuses to delete anything that
  does not end in `skills/drop-plan`.
- **`pyproject.toml` settings** — package metadata, optional extras
  (`qr`, `mcp`, `dev`), and `[tool.pytest.ini_options]` markers. There are no
  user-tunable runtime knobs here; it is build/test configuration only.
