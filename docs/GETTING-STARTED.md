<!-- generated-by: gsd-doc-writer -->

# Getting Started

This guide takes you from zero to your first DropItX upload (or running the MCP
server) in a few commands. It covers installing the `dropitx` CLI from PyPI,
installing from source for development, pointing it at a backend, and the most
common first-run pitfalls.

DropItX CLI is a thin Python client. It does not store your files locally —
every command makes an HTTP call to a DropItX API backend. Getting it working
therefore means: install the package, give it an API key, and make sure it can
reach a backend.

## Prerequisites

| Requirement | Version | Notes |
| --- | --- | --- |
| Python | **3.9+** for the CLI; **3.10+** for the MCP server | `pyproject.toml` declares `>=3.8`, but the source uses PEP 585 generics (`tuple[str, ...]`, `list[UploadResult]`) evaluated at runtime, making 3.9 the effective minimum. The MCP server uses the FastMCP SDK, which requires 3.10+. |
| `pip` | any recent version | Used for all install commands below. |
| `uv` / `uvx` | optional | Recommended only if you plan to run the MCP server — the Claude Code registration command uses `uvx`. |
| DropItX API backend | reachable URL | The client defaults to `http://localhost:8000` (see [Point the CLI at a backend](#point-the-cli-at-a-backend)). Either run the FastAPI backend from the sibling `dropitx-api/` repo locally, or point at a deployed URL. |
| API key | optional for CLI uploads, **required** for MCP | Get one from the DropItX dashboard. CLI uploads send it as `X-API-Key` and work without it (the server decides); every MCP tool requires it (sent as `Authorization: Bearer`). |

The project has no compiled extensions and no system-level dependencies beyond
Python itself.

## Installation

### From PyPI (recommended)

Base CLI — Click, httpx, rich:

```bash
pip install dropitx
```

With QR code image output (`qrcode[pil]`):

```bash
pip install 'dropitx[qr]'
```

With the MCP stdio server for AI agents (requires Python 3.10+):

```bash
pip install 'dropitx[mcp]'
```

The extras are independent — combine them as needed, e.g.
`pip install 'dropitx[qr,mcp]'`.

Verify the install:

```bash
dropitx --version
dropitx --help
```

### From source (for development)

```bash
# 1. Clone
git clone https://github.com/phuongddx/dropitx-cli.git
cd dropitx-cli

# 2. Install in editable mode (minimal: Click, httpx, rich)
pip install -e .

# 3. Add extras as needed
pip install -e '.[qr]'      # QR image support
pip install -e '.[mcp]'     # MCP server (Python 3.10+)
pip install -e '.[dev]'     # pytest + pytest-cov for running tests
```

Run the tests to confirm the dev install is healthy (network-free except one
marked-slow wheel test):

```bash
pytest              # full suite
pytest -m 'not slow'  # skip the slow wheel test
```

You can also run the CLI without installing the entry point:

```bash
python -m dropitx.cli --help
```

## Configure the CLI

The CLI resolves the API key and backend URL from three sources, in this
precedence (first non-empty value wins): **environment variable** >
**`~/.dropitx/config.json`** > **hardcoded default**. Full detail is in
[CONFIGURATION.md](CONFIGURATION.md); the essentials follow.

### Set your API key

There is no `login` subcommand. Set the key with:

```bash
dropitx config set-key sk_your_api_key_here
```

This writes `api_key` into `~/.dropitx/config.json`. Get a key from the DropItX
dashboard. The client accepts any string — the documented prefixes (`sk_`,
`shk_`, `sht_`) are server-side conventions, not client-validated.

Alternatively, export it in your shell (overrides the config file):

```bash
export DROPITX_API_KEY=sk_your_api_key_here
```

Check what is configured (the key is masked for display):

```bash
dropitx config show
```

### Point the CLI at a backend

The default backend URL baked into `config.py` is `http://localhost:8000` — it
expects the FastAPI dev server from the sibling `dropitx-api/` repository
running locally. If you are not running that, point the CLI at a reachable
backend:

```bash
# Via config file (persists to ~/.dropitx/config.json)
dropitx config set-url https://your-backend.example.com

# Or via environment variable (overrides the config file)
export DROPITX_API_URL=https://your-backend.example.com
```

<!-- VERIFY: production backend base URL — set this to your own deployed DropItX API host (e.g. the Render service URL). The default in this repo is http://localhost:8000 and no production host is stored in the repository. -->

A resulting `~/.dropitx/config.json` looks like:

```json
{
  "api_key": "sk_your_api_key_here",
  "api_url": "https://your-backend.example.com"
}
```

## First run

### Upload a file

```bash
echo "Hello from DropItX" > hello.txt
dropitx upload hello.txt
```

The CLI POSTs the file to `{api_url}/api/cli/upload` and prints a Rich panel
with the share URL, slug, filename, and delete token.

Other quick shapes:

```bash
# Pipe stdin directly (no subcommand needed)
echo "Hello, world!" | dropitx

# Upload text without a local file
dropitx text "Meeting at 3pm"

# Upload with expiration + password + burn-after-reading
dropitx upload --expires 7d --password --burn secret.txt

# Generate a QR code in the terminal for the share link (needs [qr] extra)
dropitx upload --qr photo.png
```

See `dropitx --help` and `dropitx upload --help` for the full option list; the
hand-written `README.md` has many more examples.

## Run the MCP server (optional)

The MCP stdio server exposes DropItX page-management tools to AI agents over
the `/api/v1/documents` JSON API. It requires the `[mcp]` extra and Python 3.10+.

Install and start it directly (stdio transport):

```bash
pip install 'dropitx[mcp]'
dropitx mcp
```

The server reads the API key from the same config/env sources as the CLI. A key
is **required** — every MCP tool delegates to the v1 API client, which raises a
401 before any HTTP call if no key is configured.

Register it with Claude Code (recommended — uses `uvx` so the key stays out of
the config file):

```bash
claude mcp add dropitx \
  --env DROPITX_API_KEY=shk_... \
  -- uvx --from 'dropitx[mcp]' dropitx mcp
```

For a full walkthrough of transports, the generic MCP-client JSON config
(Cursor, etc.), and the published tools, see
[docs/mcp-server-guide.md](mcp-server-guide.md) and the MCP section of
[CONFIGURATION.md](CONFIGURATION.md#mcp-server-configuration).

## Common setup issues

- **`Connection error` / `httpx.ConnectError` on first upload.** The default
  backend URL is `http://localhost:8000`. If nothing is listening there,
  uploads cannot succeed. Either start the local backend from `dropitx-api/`,
  or run `dropitx config set-url <url>` / `export DROPITX_API_URL=<url>` to
  point at a deployed backend. Run `dropitx config show` to confirm the
  resolved URL.
- **MCP error: `No API key configured. Set one with 'dropitx config set-key
  <key>' or the DROPITX_API_KEY environment variable.`** The v1/MCP path
  requires a key (unlike CLI uploads, which are optional). Set it via
  `dropitx config set-key` or `DROPITX_API_KEY`, then retry.
- **`dropitx mcp` prints `MCP server requires the 'dropitx[mcp]' extra (Python
  3.10+)` and exits.** The `mcp` extra is not installed, or you are on Python
  3.9. Install with `pip install 'dropitx[mcp]'` on Python 3.10+. The CLI
  lazy-imports the server so the base install stays usable without it.
- **`ImportError` / PEP 585 generics failures on Python 3.8.** Although
  `pyproject.toml` declares `requires-python = ">=3.8"`, the source uses
  runtime-evaluated `tuple[str, ...]` / `list[UploadResult]`, so 3.8 will not
  work. Use Python 3.9 or newer.
- **`--qr` shows a plain text box instead of a QR image, or
  `qrcode[pil] not installed`.** The QR image path needs the extra:
  `pip install 'dropitx[qr]'`. ASCII QR in the terminal degrades gracefully
  without it.
- **`401` / `403` from the server on upload.** The API key is wrong, expired,
  or not accepted by this backend. CLI uploads send the key as `X-API-Key`
  only when one is configured; re-run `dropitx config set-key` and check
  `dropitx config show` (the key is masked).

## Next steps

- **[CONFIGURATION.md](CONFIGURATION.md)** — every setting, env var, default,
  and the full resolution precedence.
- **[ARCHITECTURE.md](ARCHITECTURE.md)** — system overview, component diagram,
  and how the CLI and MCP paths relate.
- **[mcp-server-guide.md](mcp-server-guide.md)** — deep dive on the MCP server,
  its tools, and client configuration.
- **`README.md`** — the hand-written quick reference with the full command
  catalog and many usage examples.
- **For contributors:** after the editable install above, run `pytest` before
  opening a PR (CI runs the same suite on Python 3.9 and 3.12).
