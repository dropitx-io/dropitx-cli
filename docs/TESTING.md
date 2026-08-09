<!-- generated-by: gsd-doc-writer -->
# Testing

DropItX CLI's test suite is **entirely network-free**. No test makes a real
HTTP call or touches the developer's `~/.dropitx` or `~/.claude` directories.
Backend calls are mocked with stdlib `unittest.mock`, and config/filesystem
state is redirected to per-test temp directories.

## Test framework and setup

The suite runs on **pytest** (`pytest>=7.0`), with **pytest-cov** (`>=4.0`)
available for optional coverage reporting. Both are declared in the `dev`
extra in `pyproject.toml`:

```toml
[project.optional-dependencies]
dev = ["pytest>=7.0", "pytest-cov>=4.0"]
```

Setup requires the dev extra (plus `qr` if you want the qrcode-dependent QR
tests to actually run instead of skip):

```bash
pip install -e '.[dev,qr]'
```

Python **3.9+** is the practical minimum (the source uses PEP 585 generics
evaluated at runtime even though `pyproject.toml` declares `>=3.8`). The MCP
server tests additionally require Python 3.10+ and the `mcp` extra; they skip
cleanly otherwise.

pytest configuration lives in `pyproject.toml`:

```toml
[tool.pytest.ini_options]
markers = ["slow: builds a real wheel + venv, slower than the rest of the suite"]
```

There is **no `conftest.py`**. Shared setup is provided by small per-file
fixtures (e.g. the `autouse=True` `_isolate_config` fixture in
`tests/test_v1_client.py`) rather than a central conftest.

## Running tests

```bash
# Full suite
pytest
pytest -q                       # quiet (matches CI)

# Skip the slow wheel-build test
pytest -m 'not slow'

# A single file
pytest tests/test_v1_client.py

# A single test
pytest tests/test_v1_client.py::test_create_sends_bearer_header

# Verbose, one test, captured output shown on failure
pytest tests/test_dropitx.py -v -s
```

Only one test is marked `slow`: `test_skill_install_from_built_wheel` in
`tests/test_wheel_install.py`, which builds a real wheel via `pip wheel` and
installs it with `pip install --target` into a temp directory. It is still
network-free; it is marked slow because the wheel build takes noticeably longer
than the rest of the suite.

## Test layout

Tests live in `tests/`, one file per module under test:

| File | Covers |
|------|--------|
| `tests/test_dropitx.py` | Package version, module imports, Click CLI surface (`CliRunner`), `UploadResult` field mapping (incl. the server's camelCase `deleteToken`), config/env resolution precedence, QR generation |
| `tests/test_v1_client.py` | `v1_client` HTTP CRUD — bearer header, error mapping (401/404/410), content-length guard, happy paths, revisions |
| `tests/test_mcp_server.py` | MCP server tool return shapes, content truncation in `list_pages`, error-to-dict mapping, stdio stdout safety (skips when the `mcp` extra is absent) |
| `tests/test_skill_install.py` | `dropitx skill install` — fresh install, overwrite guards, `__pycache__` leak prevention, Python <3.9 rejection |
| `tests/test_find_latest_plan.py` | The bundled drop-plan skill's `find_latest_plan.py` script (loaded via `importlib` from skill-data path, not as an importable module) |
| `tests/test_wheel_install.py` | End-to-end proof that `skill install` works from a real (non-editable) wheel build — `@pytest.mark.slow` |

## Mocking strategy (how tests stay network-free)

The suite uses **only stdlib `unittest.mock`** plus pytest's built-in
`monkeypatch` and `tmp_path` fixtures. There is no `responses`, `respx`, or
`httpx.MockTransport` dependency.

**HTTP calls** are mocked at the module boundary by patching
`dropitx.v1_client.httpx.request`. A local `_mock_response()` helper builds a
fake `httpx.Response` (a `MagicMock` with `.status_code`, `.json()`, `.text`):

```python
from unittest.mock import MagicMock, patch

def _mock_response(status_code: int = 200, json_data=None):
    resp = MagicMock()
    resp.status_code = status_code
    resp.json.return_value = json_data or {}
    resp.text = ""
    return resp

@patch("dropitx.v1_client.httpx.request")
def test_get_sends_bearer_header(mock_req):
    mock_req.return_value = _mock_response(200, SAMPLE_DOC)
    v1_client.get_document("abc123")
    assert mock_req.call_args.kwargs["headers"]["Authorization"] == "Bearer shk_test123"
```

**MCP server tests** patch one level up — the private wrapper functions in
`mcp_server` (`_create_document`, `_get_document`, `_list_documents`, …) — so
they never reach `v1_client`'s HTTP layer at all, and assert on the response
dicts the tools return to agents.

**Config and filesystem isolation** uses pytest's `monkeypatch` to redirect
module-level paths to `tmp_path`, so the real `~/.dropitx/config.json` and
`~/.claude/skills/` are never read or written:

```python
@pytest.fixture(autouse=True)
def _isolate_config(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "CONFIG_DIR", tmp_path)
    monkeypatch.setattr(config, "CONFIG_FILE", tmp_path / "config.json")
```

Skill-install tests take the same approach for the home directory:

```python
monkeypatch.setattr(Path, "home", lambda: fake_home)
```

**Optional extras** are guarded with `pytest.importorskip`, so a base install
runs the suite without failures:

```python
pytest.importorskip("mcp")        # tests/test_mcp_server.py — needs the mcp extra
pytest.importorskip("setuptools") # tests/test_wheel_install.py
pytest.importorskip("wheel")
```

QR tests that need the `qrcode[pil]` library instead use
`@pytest.mark.skipif(not qr.HAS_QRCODE, reason=...)` against the module-level
probe flag, so they skip gracefully on a base install.

## Writing new tests

Conventions to follow, all drawn from the existing files:

- **File and function names:** `tests/test_*.py` files with `test_*`
  functions (pytest defaults). One file per module under test.
- **Stay network-free.** Patch `dropitx.v1_client.httpx.request` (or the
  relevant `mcp_server._*` wrapper) — never let a test hit the real backend.
  State this in the module docstring, as the other files do.
- **Isolate config.** Use a `monkeypatch` + `tmp_path` fixture to point
  `config.CONFIG_DIR` / `config.CONFIG_FILE` at a temp dir, and to stub
  `get_api_key` / `get_api_url` / `get_frontend_url` where needed. Do not read
  or write `~/.dropitx`.
- **For CLI commands** use `click.testing.CliRunner` and assert on
  `result.exit_code` and `result.output`.
- **For HTTP assertions** reuse the `_mock_response()` helper pattern and
  inspect `mock_req.call_args` for method, URL, headers, params, and body.
- **Guard optional-dependency tests** with `pytest.importorskip(...)` so the
  suite still passes on a base `pip install -e .` install.
- There is intentionally no `conftest.py`; if a fixture is genuinely shared
  across files, add one at `tests/conftest.py` rather than copying it again.

## Coverage requirements

No coverage threshold is configured. `pytest-cov` is listed as a dev
dependency, but CI does not invoke it (`pytest -q`, not `pytest --cov`) and
there is no `[tool.coverage]` section or `--cov-fail-under` flag. A stale
`.coverage` data file exists at the repo root from local runs only.

To collect coverage locally:

```bash
pytest --cov=dropitx --cov-report=term-missing
```

## CI integration

Tests run in GitHub Actions via `.github/workflows/ci.yml`.

- **Workflow:** `CI`, job `test`
- **Triggers:** push to `main`, and all pull requests
- **Runner:** `ubuntu-latest`
- **Matrix:** Python `3.9` and `3.12` (`fail-fast: false`)
- **Install:** `pip install -e '.[dev,qr]'` — note CI installs the `dev` and
  `qr` extras but **not** `mcp`, so `tests/test_mcp_server.py` is skipped
  there via `pytest.importorskip("mcp")`.
- **Test command:** `pytest -q`
- **Smoke test:** after tests, CI runs `dropitx --version` and
  `dropitx --help` to confirm the installed entry point works.

There is no lint or typecheck step in CI; `pytest -q` is the single quality
gate.
