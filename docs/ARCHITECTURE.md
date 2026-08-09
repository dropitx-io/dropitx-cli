<!-- generated-by: gsd-doc-writer -->
# Architecture

## System overview

DropItX CLI (`dropitx` on PyPI, v1.1.0) is a **thin Python HTTP client** that
runs entirely on the user's machine and talks to the DropItX FastAPI backend
(the separate `dropitx-api/` repository). It has two independent surfaces over
one shared config layer:

1. **A human-facing Click CLI** (`dropitx/`) that uploads files, text, and
   stdin pipes to the backend's legacy `/api/cli/upload` endpoints and renders
   results with Rich.
2. **An agent-facing MCP stdio server** (`dropitx mcp`, requires the
   `[mcp]` extra) that exposes 8 tools over the newer `/api/v1/documents`
   JSON API for AI agents to publish, fetch, list, delete, and version pages.

The client itself is **stateless**: every invocation reads credentials from
config/env, makes HTTP calls via `httpx`, and exits. There is no local
database, cache, or long-running daemon (the MCP server is stdio-only and dies
when the agent disconnects). Architecture style is **client-server**, split
into two parallel client paths (CLI vs. MCP) that target two different backend
API versions.

- **Inputs:** CLI args/stdin, or MCP JSON-RPC over stdio.
- **Outputs:** Rich-rendered terminal output (CLI), or JSON tool results
  returned over the MCP stdio protocol.
- **Downstream dependency:** the DropItX API server (Supabase-backed Postgres +
  Storage behind it). <!-- VERIFY: production API base URL is configured by the user; source default in config.py is http://localhost:8000 -->

## Component diagram

```mermaid
graph TD
    subgraph Clients
        H[Human terminal]
        A[AI agent: Claude, Cursor, etc.]
    end

    H --> CLI[Click CLI<br/>dropitx/cli.py]
    A -- "MCP JSON-RPC over stdio" --> MCP[FastMCP server<br/>dropitx/mcp_server.py]

    CLI --> UP[Uploader<br/>dropitx/uploader.py]
    CLI --> CFG[Config<br/>dropitx/config.py]
    CLI --> QR[QR module<br/>dropitx/qr.py]
    MCP --> V1[V1 client<br/>dropitx/v1_client.py]
    V1 --> CFG
    UP --> CFG

    UP -- "POST /api/cli/upload<br/>X-API-Key (optional)" --> API[(DropItX API)]
    V1 -- "CRUD /api/v1/documents<br/>Bearer auth (required)" --> API
```

The two client paths are deliberately separate:

| Path | Module | Backend surface | Auth | Transport |
|------|--------|-----------------|------|-----------|
| CLI upload (`upload`, `text`, bare pipe) | `uploader.py` | `/api/cli/upload`, `/api/cli/upload/text` | `X-API-Key` header, **optional** | multipart / form-data |
| MCP server (`dropitx mcp`) | `mcp_server.py` → `v1_client.py` | `/api/v1/documents/*` | `Authorization: Bearer <key>`, **required** | JSON |

## Data flow

### CLI upload path (file / text / stdin)

1. **Entry:** `[project.scripts]` in `pyproject.toml` maps `dropitx` →
   `dropitx.cli:cli`. `cli` is a Click group with
   `invoke_without_command=True`.
2. **Bare invocation trick:** if no subcommand is given, `cli.py` checks
   `sys.stdin.isatty()`. Piped stdin (`echo hi | dropitx`) routes to
   `upload_stdin`; an interactive TTY prints help.
3. **Subcommand dispatch:** `upload` / `text` read their options and call into
   `uploader.py`. `upload` accepts multiple files and loops `upload_file`;
   the `--slug` option is intentionally applied **only for a single file**
   (set to `None` when `len(files) > 1`, see `cli.py`).
4. **HTTP:** `uploader.py` resolves `api_url`/`api_key` via `config.py`,
   attaches `X-API-Key` only when a key exists, and POSTs. `upload_file` uses
   a 300s timeout for large files; `upload_text` uses 60s. `upload_stdin`
   reads all of `sys.stdin` and delegates to `upload_text` with
   `filename="stdin.txt"`.
5. **Response:** the JSON body is wrapped in `UploadResult`. Note the
   **naming mismatch**: the server returns `deleteToken` (camelCase) which
   maps to `UploadResult.delete_token`; all other fields are already
   snake_case.
6. **Render:** `print_upload_result` draws a Rich `Panel` + `Table`. For
   multiple files it draws a summary `Table` instead; `--qr` renders only for
   the first result.

### MCP path (agent-driven page management)

1. **Entry:** the `dropitx mcp` command (`cli.py`) **lazy-imports**
   `mcp_server.run_server` so the base install stays free of the `mcp`
   dependency. If the `[mcp]` extra is not installed it prints an install hint
   and exits 1.
2. **Transport:** `run_server()` starts the FastMCP stdio transport
   (`mcp.run()`). Stdout is reserved for the MCP protocol.
3. **Tool call → v1 client:** each `@mcp.tool()` function delegates to a
   `v1_client.py` function (e.g. `publish_page` → `create_document`).
4. **HTTP:** `v1_client._request` builds `{api_url}/api/v1{path}`, attaches a
   **required** `Authorization: Bearer <key>` header (raises `V1ClientError`
   401 if no key), and uses a 60s timeout.
5. **Response:** `DocumentResult` wraps the JSON; the `url` field is **not**
   from the API — the client constructs it as `{frontend_url}/s/{slug}`.
6. **Error containment:** every tool catches `V1ClientError` and returns
   `{"error": message}` instead of raising, to keep the agent's context
   window clean.
7. **Context-window safety:** `list_pages` and `list_revisions` truncate
   content to 200 chars (`_PREVIEW_CHARS`); full content is only returned by
   `get_page` / `get_revision`.

## Key abstractions

| Abstraction | Location | Role |
|-------------|----------|------|
| `cli` (Click group) | `dropitx/cli.py` | Entry point; `invoke_without_command=True` enables the bare-pipe upload (`echo x \| dropitx`). Subcommands: `upload`, `text`, `config` (func `config_cmd`), `qr`, `mcp`, `skill install`. |
| `UploadResult` | `dropitx/uploader.py` | Wraps the legacy `/api/cli/upload` JSON response. Carries the `deleteToken`→`delete_token` mapping that must be preserved. |
| `upload_file` / `upload_text` / `upload_stdin` | `dropitx/uploader.py` | The three legacy upload entrypoints; `upload_stdin` delegates to `upload_text`. |
| `DocumentResult` | `dropitx/v1_client.py` | Wraps a `/api/v1/documents` response; builds the share `url` client-side from `frontend_url` + `slug`. `to_dict()` feeds MCP tool responses. |
| `V1ClientError` | `dropitx/v1_client.py` | Typed error carrying `status_code` + `message`; `_raise_for_status` maps 401/404/410 to actionable hints. Every public v1 function raises it on failure. |
| `FastMCP` server + 8 tools | `dropitx/mcp_server.py` | `publish_page`, `update_page`, `get_page`, `list_pages`, `delete_page`, `list_revisions`, `get_revision`, `restore_revision`. |
| Config resolution | `dropitx/config.py` | Precedence for key/url/frontend: env var → `~/.dropitx/config.json` → module defaults. `DEFAULT_API_URL="http://localhost:8000"`, `DEFAULT_FRONTEND_URL="https://dropitx.com"`. |
| `print_upload_result` | `dropitx/cli.py` | Shared Rich renderer (Panel + Table + optional QR) used by all CLI upload paths. |
| Optional QR layer | `dropitx/qr.py` | `HAS_QRCODE` probe gates graceful degradation: ASCII fallback when `qrcode` is absent; `generate_qr_image` returns `False` instead of raising. |
| `drop-plan` skill | `dropitx/skills/drop-plan/` | Bundled Claude Code skill (shipped as package data); `dropitx skill install` copies it to `~/.claude/skills/drop-plan/`. |

## Directory structure rationale

```
dropitx-cli/
├── dropitx/                  # the installed Python package (import name = dropitx)
│   ├── __init__.py           # __version__ only
│   ├── cli.py                # Click CLI surface, entry point, output rendering
│   ├── config.py             # env + JSON-file config resolution
│   ├── uploader.py           # legacy /api/cli/upload client (file/text/stdin)
│   ├── v1_client.py          # v1 /api/v1/documents client (CRUD + revisions)
│   ├── mcp_server.py         # FastMCP stdio server wrapping v1_client
│   ├── qr.py                 # optional QR generation (ascii + image)
│   └── skills/drop-plan/     # bundled Claude Code skill (SKILL.md + finder script)
├── tests/                    # pytest suite (network-free except slow wheel test)
├── docs/                     # hand-written project docs
├── pyproject.toml            # metadata, extras [qr]/[mcp]/[dev]/[all], entry point
└── .github/workflows/ci.yml  # CI: install + pytest + CLI smoke, Py 3.9 & 3.12
```

Design notes:

- **Flat package, no `src/` layout.** The package dir is `dropitx/` at the repo
  root; `[tool.setuptools.packages.find]` includes `dropitx*`. Every module is
  a peer — there is no deep nesting because the surface is small (7 modules).
- **One module per responsibility.** `cli.py` owns the Click surface and
  rendering; `uploader.py` and `v1_client.py` each own exactly one backend API
  generation; `config.py` is the single source of truth for credentials and
  URLs. Nothing reads env vars or the config file outside `config.py`.
- **Two API clients, kept separate.** `uploader.py` (legacy, multipart,
  optional `X-API-Key`) and `v1_client.py` (v1, JSON, required Bearer) do not
  share request code on purpose — they target different backend contracts with
  different auth semantics. The only shared dependency is `config.py`.
- **Lazy MCP import.** `mcp_server` is imported only inside the `mcp` command
  so `pip install dropitx` (no extras) never pulls the `mcp` SDK, which
  requires Python ≥3.10. This keeps the base install light and 3.9-compatible.
- **Skill shipped as package data.** `[tool.setuptools.package-data]`
  (`dropitx = ["skills/**/*"]`) is required because `packages.find` only ships
  `.py` files; without it the `drop-plan` `SKILL.md` and finder script would
  be missing from wheels, breaking `dropitx skill install`.
- **Tests mirror the package.** `tests/test_v1_client.py`,
  `tests/test_mcp_server.py`, `tests/test_skill_install.py`,
  `tests/test_find_latest_plan.py`, `tests/test_wheel_install.py`,
  `tests/test_dropitx.py` — one suite per module/feature, runnable with plain
  `pytest`.
