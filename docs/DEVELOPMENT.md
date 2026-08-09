<!-- generated-by: gsd-doc-writer -->
# Development

How to set up, build, test, and extend the `dropitx` CLI + MCP server
locally. For coding-style rules (naming, error handling, Rich output,
type annotations), see [`code-standards.md`](./code-standards.md); this
document covers the development **workflow** and links out for style. For
how the pieces fit together, see [`ARCHITECTURE.md`](./ARCHITECTURE.md);
for runtime settings, see [`CONFIGURATION.md`](./CONFIGURATION.md).

All paths cited below are relative to the repository root
(`/Users/ddphuong/Projects/next-labs/dropitx/dropitx-cli/`).

## Local setup

### Prerequisites

- **Python 3.9+** is the practical minimum. `pyproject.toml` declares
  `requires-python = ">=3.8"`, but the source uses PEP 585 generics
  (`tuple[str, ...]`, `list[UploadResult]` in `dropitx/cli.py`) that are
  evaluated at runtime, so 3.8 will fail. CI runs the matrix on 3.9 and
  3.12 (`.github/workflows/ci.yml`).
- **Python 3.10+** if you want to develop or test the MCP server — the
  `mcp` (FastMCP) extra requires it.
- A virtual environment (any tool — `venv`, `uv`, etc.). The suite is
  network-free, so no live backend is required.

### Clone and install (editable, with dev extras)

```bash
git clone https://github.com/phuongddx/dropitx-cli.git
cd dropitx-cli
python -m venv .venv && source .venv/bin/activate
pip install -e '.[dev,qr]'      # matches CI: tests + QR image support
# Optional, for MCP work (Python 3.10+ only):
pip install -e '.[mcp]'
```

The three extras are defined in `pyproject.toml`:

| Extra  | Pulls in                 | When you need it                              |
| ------ | ------------------------ | --------------------------------------------- |
| `[dev]`| `pytest>=7.0`, `pytest-cov>=4.0` | Always (to run the suite).              |
| `[qr]` | `qrcode[pil]>=7.0`       | Testing the QR image path; CLI `--qr-file`.   |
| `[mcp]`| `mcp>=1.0` (Python 3.10+) | Working on `mcp_server.py` / `dropitx mcp`.   |

> **Note:** there is no `[all]` aggregate extra — install the ones you
> need explicitly (e.g. `pip install -e '.[dev,qr,mcp]'`). `pip install -e .`
> with no extras gives only the base install (`click`, `httpx`, `rich`).

After install, confirm the entry point works:

```bash
dropitx --version    # 1.1.0
dropitx --help
```

The entry point (`[project.scripts]` in `pyproject.toml`) maps `dropitx`
→ `dropitx.cli:cli`. You can also run without the console-script install:

```bash
python -m dropitx.cli
```

## Build commands

There is no `Makefile` or task runner; everything is a `pip`/`pytest`
invocation. The commands a contributor will use:

| Command                                   | Description                                                                            |
| ----------------------------------------- | -------------------------------------------------------------------------------------- |
| `pip install -e '.[dev,qr]'`              | Editable install with dev + QR extras (the dev setup; CI uses this).                   |
| `pytest`                                  | Run the full test suite (network-free; the one `slow` test builds a real wheel).       |
| `pytest -m 'not slow'`                    | Run the suite but skip the slow wheel-build test (`test_wheel_install.py`).            |
| `pytest tests/test_v1_client.py`          | Run a single module's tests.                                                           |
| `pytest tests/test_v1_client.py::test_401_maps_to_key_hint` | Run a single test.                                                       |
| `python -m build`                         | Build an sdist + wheel into `dist/` (requires `build`; uses the setuptools backend).   |
| `python -m dropitx.cli`                   | Run the CLI without relying on the installed console script.                           |
| `dropitx mcp`                             | Start the MCP stdio server (needs `[mcp]` extra; Python 3.10+).                        |

There is **no lint, format, or typecheck step configured**. There is no
`ruff`, `black`, `mypy`, `flake8`, `.prettierrc`, `.editorconfig`, or
similar tool in the repository, and no `lint`/`format`/`typecheck`
script. `pip install -e .` is the build, and `pytest` is the only gate.

## Code style

Because no automated style tool is wired up, style is enforced by
**convention and review**, codified in
[`code-standards.md`](./code-standards.md). Read it before extending the
codebase; the load-bearing conventions are:

- **One module per responsibility.** `cli.py` owns the Click surface and
  Rich rendering; `uploader.py` and `v1_client.py` each own exactly one
  backend API generation; `config.py` is the single source of truth for
  credentials/URLs — nothing reads env vars or the config file outside
  `config.py` (see `code-standards.md` → "Config Resolution").
- **Generic catch-all in CLI commands** prints `[red]Error: {e}[/red]`
  via the shared `console` and `sys.exit(1)` (see "Error Handling").
- **API response mapping**: preserve the server's `deleteToken` →
  `delete_token` mapping in `uploader.py`; `DocumentResult.url` is built
  **client-side**, not from the API (see "API Response Mapping").
- **Optional deps** use the `HAS_QRCODE` probe / lazy-import pattern, not
  eager imports (see "Optional Dependency Handling").
- **Type annotations** target Python 3.9+ — PEP 585 built-in generics
  (`dict[str, Any]`, `list[UploadResult]`) are used directly.

When in doubt, match the nearest existing module.

## Test workflow

### Framework and setup

- **Framework:** `pytest` (declared in the `[dev]` extra). `pytest-cov`
  is also pulled in but there is **no coverage threshold configured** —
  `[tool.pytest.ini_options]` registers only a custom marker:
  ```toml
  [tool.pytest.ini_options]
  markers = ["slow: builds a real wheel + venv, slower than the rest of the suite"]
  ```
- **Network-free.** Every test mocks `httpx` at the module level
  (`@patch("dropitx.v1_client.httpx.request")`) so no real backend is
  hit. The suite passes offline.
- **One suite per module/feature**, mirroring the package layout (see
  [`ARCHITECTURE.md`](./ARCHITECTURE.md) → "Directory structure
  rationale").

### Running tests

```bash
pytest                              # full suite
pytest -q                           # CI mode (quiet)
pytest -m 'not slow'                # skip the slow wheel-build test
pytest tests/test_mcp_server.py     # one module
pytest -k 'truncat'                 # by keyword
```

The `slow` marker is used by exactly one test,
`tests/test_wheel_install.py::test_skill_install_from_built_wheel`, which
builds a real wheel with `pip wheel --no-build-isolation` to prove
`dropitx skill install` works from a non-editable install. Skip it for a
fast feedback loop.

### File naming and test patterns

Tests live in `tests/` and follow `test_*.py`:

| File                       | Covers                                                         |
| -------------------------- | -------------------------------------------------------------- |
| `tests/test_dropitx.py`    | Version, imports, CLI surface (`CliRunner`), `UploadResult` mapping, config/env precedence, QR. |
| `tests/test_v1_client.py`  | `DocumentResult`, bearer header, missing-key raise, 401/404/410 mapping, content-length guard, CRUD, revisions. |
| `tests/test_mcp_server.py` | Tool return shapes, content truncation, error-dict mapping, no-stdout-contamination. |
| `tests/test_skill_install.py` | `dropitx skill install` overwrite/force/abort/pycache-guard/Python-3.9-guard behavior. |
| `tests/test_find_latest_plan.py` | The bundled `skills/drop-plan/scripts/find_latest_plan.py` finder. |
| `tests/test_wheel_install.py`  | `@pytest.mark.slow` — real wheel build + non-editable skill install. |

Reuse these established patterns for new tests (full detail in
`code-standards.md` → "Testing Conventions"):

- **CLI testing** — `click.testing.CliRunner().invoke(cli_mod.cli, [...])`
  and assert on `result.exit_code` / `result.output`.
- **Config isolation** — every test that touches config monkeypatches
  `config.CONFIG_DIR` / `config.CONFIG_FILE` to a `tmp_path` so the real
  `~/.dropitx/config.json` is never read or written. Use the
  `_isolate_config` / `_isolate_config` autouse fixture pattern from
  `tests/test_dropitx.py` and `tests/test_v1_client.py`.
- **HTTP** — patch `dropitx.v1_client.httpx.request` (or the uploader's
  `httpx.post`) and return a `MagicMock` response; never hit the network.
- **Optional dependencies** — guard whole modules with
  `pytest.importorskip("mcp")` (see `tests/test_mcp_server.py`) and guard
  individual cases with `@pytest.mark.skipif(not qr.HAS_QRCODE, ...)`.

## Package layout conventions

The installed package is a single flat directory, `dropitx/` (no `src/`
layout). `[tool.setuptools.packages.find]` includes `dropitx*`. Each
module is a peer with one responsibility:

```
dropitx/
├── __init__.py        # __version__ only
├── cli.py             # Click CLI surface, entry point, Rich rendering
├── config.py          # env + JSON-file config resolution (only place env is read)
├── uploader.py        # legacy /api/cli/upload client (file/text/stdin)
├── v1_client.py       # v1 /api/v1/documents client (CRUD + revisions)
├── mcp_server.py      # FastMCP stdio server wrapping v1_client
├── qr.py              # optional QR generation (ascii + image, degrades gracefully)
└── skills/drop-plan/  # bundled Claude Code skill (SKILL.md + scripts/)
```

When adding a module, keep it flat under `dropitx/` and give it a single
job. Do not introduce subpackages unless there is a real boundary.

## The two-API-client split

`uploader.py` and `v1_client.py` are **deliberately separate** and share
**no request code** — they target different backend contracts with
different auth semantics. The only shared dependency is `config.py`.
(See [`ARCHITECTURE.md`](./ARCHITECTURE.md) → "Key abstractions" and
"Directory structure rationale" for the full rationale.)

| Concern          | `uploader.py` (legacy)                    | `v1_client.py` (v1)                              |
| ---------------- | ----------------------------------------- | ------------------------------------------------ |
| Backend surface  | `/api/cli/upload`, `/api/cli/upload/text` | `/api/v1/documents/*` (CRUD + revisions)         |
| Transport        | multipart / form-data                     | JSON                                             |
| Auth             | `X-API-Key` header, **optional**          | `Authorization: Bearer <key>`, **required** (raises `V1ClientError(401)` if absent) |
| Result type      | `UploadResult` (note `deleteToken` map)   | `DocumentResult` (builds `url` client-side)      |
| Entry points     | `upload_file`, `upload_text`, `upload_stdin` | `create/get/list/update/delete_document`, `list/get/restore_revision` |
| Used by          | `cli.py` (`upload`, `text`, bare pipe)    | `mcp_server.py` (the 8 MCP tools)                |

When adding a backend call, decide which generation it belongs to and add
it to the matching module. Do not mix the two auth headers or invent a
third client.

## Adding a new CLI command

CLI commands are Click functions registered on the `cli` group in
`dropitx/cli.py`. To add one:

1. **Define the command** with `@cli.command()` (or `@cli.command(name="...")`
   if the Python name and the command name should differ — cf. `config_cmd`
   → `config`).
2. **Declare options/arguments** with `@click.option` / `@click.argument`.
   Reuse the existing option idioms: the password flag uses
   `is_flag=False, flag_value=""` so `-p` without a value triggers an
   interactive `click.prompt(..., hide_input=True, confirmation_prompt=True)`.
3. **Do the HTTP in `uploader.py` or `v1_client.py`**, not in the command —
   the command should be a thin layer over a client function.
4. **Render via the shared layer.** For upload-style results, call the
   existing `print_upload_result(result, qr=..., qr_file=...)` so the
   success panel/QR behavior stays consistent. For other output, use the
   module-level `console = Console()`.
5. **Error handling** follows the generic pattern: wrap the call in
   `try/except Exception`, print `[red]Error: {e}[/red]`, and `sys.exit(1)`.
6. **Add a test** in `tests/test_dropitx.py` using `CliRunner`, and assert
   the new command appears in `dropitx --help`.

Example skeleton (mirrors the existing `text` command):

```python
@cli.command()
@click.argument("target")
@click.option("--flag", "-f", help="Some option")
def mycmd(target: str, flag: Optional[str]) -> None:
    """One-line description (shown in --help)."""
    try:
        result = uploader_or_v1_function(target, opt=flag)
        print_upload_result(result)   # or console.print(...)
    except Exception as e:
        console.print(f"[red]Error: {e}[/red]")
        sys.exit(1)
```

## Adding a new MCP tool

MCP tools live in `dropitx/mcp_server.py` and wrap `v1_client.py`
functions. To add one:

1. **Add the underlying v1 call** to `v1_client.py` first (a public
   function that raises `V1ClientError` on failure), if one doesn't exist.
2. **Import it with an alias** at the top of `mcp_server.py`
   (`from .v1_client import my_func as _my_func`), matching how the
   existing functions are aliased.
3. **Decorate with `@mcp.tool()`** and give it a thorough docstring —
   FastMCP uses it as the tool description that agents see.
4. **Wrap the body in `try/except V1ClientError`** and return
   `_error_dict(exc)` on failure. **Never raise** out of a tool; the
   agent's context window must stay clean (see `ARCHITECTURE.md` → "MCP
   path" step 6).
5. **Mind the context window.** For list-style tools, truncate content
   using `_PREVIEW_CHARS` (200) and exclude full bodies — full content is
   only returned by single-item getters (`get_page`, `get_revision`). Use
   the existing `_result_to_preview_dict` / `_result_to_full_dict` /
   `_result_to_publish_dict` helpers rather than inventing new shapes.
6. **Test it** in `tests/test_mcp_server.py`. The whole module is guarded
   by `pytest.importorskip("mcp")`, so it runs only when the `[mcp]` extra
   is installed; mock the aliased `_my_func` and assert the return dict
   and that no stdout is written (`capsys`).

The `mcp` module is **lazy-imported** by the `dropitx mcp` command (in
`cli.py`) so a base `pip install dropitx` never pulls the `mcp` SDK. Do
not add a top-level `import mcp_server` anywhere that the base install
would import.

## The drop-plan skill packaging

The `drop-plan` Claude Code skill is bundled **inside the package** and
installed on demand — this is a non-obvious packaging step:

- **Location:** `dropitx/skills/drop-plan/` contains `SKILL.md` and
  `scripts/find_latest_plan.py` (a stdlib-only newest-plan-artifact
  finder).
- **Shipped as package data.** `[tool.setuptools.packages.find]` only
  ships `.py` files, so the non-Python skill files (`SKILL.md`) must be
  added explicitly via:
  ```toml
  [tool.setuptools.package-data]
  dropitx = ["skills/**/*"]
  ```
  If you add files under `skills/`, this glob already covers them; if you
  add a new top-level data directory, you must extend `package-data`.
- **Installed by `dropitx skill install`** (`dropitx/cli.py`), which
  resolves the bundled copy via `importlib.resources.files("dropitx")`
  (requires Python 3.9+) and `shutil.copytree`s it to
  `~/.claude/skills/drop-plan/`, ignoring `__pycache__`/`*.pyc`. It
  refuses to overwrite an existing install without `--force` and prompts
  for confirmation even then; a hard guard rejects deleting any path not
  ending in `skills/drop-plan`.
- **Editable vs. wheel difference.** `importlib.resources.files()`
  resolves differently between `pip install -e .` (path-based) and a real
  wheel (copied files). The slow test
  `tests/test_wheel_install.py::test_skill_install_from_built_wheel`
  exists specifically to catch regressions in the wheel path — run it
  (`pytest -m slow`, or without `-m 'not slow'`) before releasing if you
  touch either the skill files or `package-data`.

## Building and publishing to PyPI

The build backend is **setuptools**
(`build-backend = "setuptools.build_meta"`, `requires = ["setuptools>=68.0",
"wheel"]` in `pyproject.toml`). There is **no release/publish workflow in
CI** — `.github/workflows/ci.yml` only runs tests on push/PR; publishing
is manual.

### Build

```bash
pip install build           # one-time
python -m build             # produces dist/dropitx-<version>.tar.gz + .whl
```

Sanity-check the wheel contains the skill data (the most common packaging
regression):

```bash
python -m build && unzip -l dist/dropitx-*.whl | grep skills/drop-plan
```

### Publish (maintainer)

> <!-- VERIFY: the exact PyPI credentials / Trusted Publishing setup used by the maintainer — not stored in this repo -->

The repository has no automated publish step, so use the standard manual
flow from a clean checkout on `main` with the version already bumped in
`pyproject.toml` and `dropitx/__init__.py`:

```bash
rm -rf dist build *.egg-info
python -m build
python -m twine check dist/*
python -m twine upload dist/*      # prompts for PyPI credentials / API token
```

Before publishing, run the full suite including the slow test
(`pytest`, no `-m 'not slow'`) to confirm the wheel-install path works.

## Branch conventions

No branch-naming or commit-message convention is documented in this
repository (no `CONTRIBUTING.md`, no PR template, no `.github/ISSUE_TEMPLATE/`).
The default branch is `main`. CI (below) runs on every push to `main` and
on every pull request.

When working in this repo, follow the global rule set: keep commits
focused and use conventional commit format without AI references.

## CI integration and PR process

CI is defined in `.github/workflows/ci.yml`:

- **Triggers:** push to `main`, and pull requests.
- **Matrix:** Python `3.9` and `3.12` on `ubuntu-latest`, `fail-fast: false`.
- **Steps:** checkout → set up Python → `pip install -e '.[dev,qr]'` →
  `pytest -q` → CLI smoke test (`dropitx --version`, `dropitx --help`).

Because there is no lint/type step, `pytest` passing **is** the CI gate.
There is no code-coverage enforcement and no coverage upload.

Before opening a PR:

1. `pip install -e '.[dev,qr]'` (add `[mcp]` on Python 3.10+ if you
   touched `mcp_server.py` or `v1_client.py`).
2. `pytest` (or `pytest -m 'not slow'` for speed, then run the slow one
   once if you changed packaging or the skill).
3. If you added/removed a CLI command, confirm `dropitx --help` still
   lists the expected commands (the CI smoke test checks only `--version`
   and `--help` exit 0).
4. Open the PR against `main`; CI must pass on both Python 3.9 and 3.12.
