<!-- generated-by: gsd-doc-writer -->
# Contributing to DropItX CLI

Thanks for your interest in contributing to DropItX CLI — the Python command-line client and optional MCP server for the DropItX file-sharing service (published to PyPI as `dropitx`).

This guide covers bug reports, feature requests, local setup, testing, code style, pull requests, and how maintainers cut a PyPI release.

## Reporting Bugs and Requesting Features

Use [GitHub Issues](https://github.com/phuongddx/dropitx-cli/issues) for both bug reports and feature requests.

For **bugs**, include:
- The `dropitx --version` output and your Python version.
- Your OS and how you installed the package (`pip install dropitx`, `pip install -e .`, extras like `[qr]` or `[mcp]`).
- The exact command you ran and the full output (redact any API keys).
- Expected vs. actual behavior, and the smallest reproduction step.

For **features**, describe the use case first and the proposed CLI or MCP tool surface second.

Security-sensitive reports (leaked keys, server-side auth issues) should not go in public issues — see the contact in the LICENSE or reach out privately.

## Development Setup

The README's [Development](README.md#development) section is the short path. For full architectural context, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); for the patterns this codebase actually follows, see [docs/code-standards.md](docs/code-standards.md).

Prerequisites:
- **Python 3.9+** is the practical minimum (the source uses PEP 585 generics like `list[...]`, `tuple[...]` even though `pyproject.toml` declares `>=3.8`). The **MCP server** (`mcp` extra) requires **Python 3.10+**.
- CI targets Python 3.9 and 3.12, so aim to be compatible with both.

```bash
# Clone
git clone https://github.com/phuongddx/dropitx-cli.git
cd dropitx-cli

# Editable install with the dev + qr extras (matches CI)
pip install -e '.[dev,qr]'

# Only if you will work on the MCP server (Python 3.10+)
pip install -e '.[mcp]'
```

There is no build or compile step — `pip install -e .` makes the `dropitx` entry point and the `dropitx.*` package importable.

## Running Tests Before a PR

The test suite uses **pytest** (provided by the `dev` extra). Tests live in [`tests/`](tests) and are network-free except for one wheel-install test.

```bash
# Full suite, including the slow wheel/venv test
pytest

# Fast loop — skip the slow wheel-install test
pytest -m 'not slow'

# A single file
pytest tests/test_v1_client.py

# With coverage (pytest-cov is in the dev extra)
pytest --cov=dropitx
```

CI (`.github/workflows/ci.yml`) runs `pytest -q` followed by a `dropitx --version` / `dropitx --help` smoke test on Python 3.9 and 3.12, triggered on every push to `main` and on pull requests. Run `pytest` locally before opening a PR so you see the same gate.

No coverage threshold is configured — keep new code exercised by tests and do not let existing coverage regress.

## Coding Standards

**No automated linter or formatter is configured.** `pyproject.toml` defines no `[tool.ruff]`, `[tool.black]`, `[tool.flake8]`, or `[tool.mypy]` sections, and CI does not run a lint job. Code style is enforced by convention and review, documented in [docs/code-standards.md](docs/code-standards.md). Follow it when modifying or extending the codebase.

Highlights that reviewers will check:
- **Naming:** `snake_case` functions/variables; flat single-package layout (no subpackages); use Click's `name=` to avoid shadowing modules (e.g. `config_cmd` registered as `name="config"`).
- **Type annotations:** annotate new functions using modern syntax (`list[X]`, `tuple[X, ...]`, `Optional[X]`).
- **Terminal output:** route all rendering through the shared `rich` `Console` and the existing `print_upload_result` helper — do not create per-call `Console()` instances.
- **Optional dependencies:** never raise on a missing optional. Probe at import time (`try/except ImportError` → module-level flag), degrade to a fallback or `False`, and let the caller print the `pip install 'dropitx[...]'` hint. (QR follows this pattern.)
- **API response mapping:** preserve the existing `deleteToken` → `delete_token` mapping in `uploader.py`; most other fields are already snake_case.

## Branch and Commit Conventions

- **Default branch:** `main`. Open pull requests against `main`.
- **Branch naming:** no convention is enforced. Descriptive, short-lived branches like `feat/multi-file-summary` or `fix/url-trailing-slash` are fine; prefix with the change type if you like.
- **Commit messages:** use **Conventional Commits** — this matches the existing history (`feat:`, `fix:`, `docs:`, `ci:`, `test:`). Keep commits focused and atomic. Do not reference AI tooling in commit messages.

## Pull Request Process

1. Fork the repo and create a branch off `main` for your change.
2. Write code that follows [docs/code-standards.md](docs/code-standards.md) and add or update tests under [`tests/`](tests).
3. Run `pytest` (and `pytest -m 'not slow'` for the fast loop) so the suite is green locally on Python 3.9 and 3.12 if you can.
4. Open a pull request against `main`. Describe the change, the motivation, and how it was tested. Reference any related issue (`Closes #123`).
5. CI must pass (pytest + CLI smoke on both Python versions). Address review feedback with new commits rather than force-pushing history churn unless asked.

Keep PRs scoped — one logical change per PR makes review faster and releases safer.

## Releasing to PyPI (Maintainers)

There is currently **no release automation** and **no CHANGELOG.md**. Releases are cut manually using the standard setuptools + `build` + `twine` flow, with the version sourced from `pyproject.toml`.

Build backend: `setuptools.build_meta` (`requires = ["setuptools>=68.0", "wheel"]`). The package is discovered via `[tool.setuptools.packages.find]` (`include = ["dropitx*"]`) and ships bundled skill data via `[tool.setuptools.package-data]` (`dropitx = ["skills/**/*"]`).

Steps to cut a release:

```bash
# 1. Bump the version in pyproject.toml ([project] version = "x.y.z")

# 2. Build the distribution artifacts (sdist + wheel)
pip install --upgrade build twine
python -m build

# 3. Upload to PyPI
twine upload dist/*
```

Notes:
- Verify `dist/*` contains only the newly-built files before uploading (delete stale artifacts from previous builds).
- Confirm the wheel is built for the target Python tag and that `skills/**/*` is included in the wheel.
- Tagging the release and creating a GitHub Release is optional; there are no existing git tags to match.

<!-- VERIFY: PyPI upload authentication method (API token vs. Trusted Publishers) is not configured in this repo and must be confirmed by the maintainer performing the release. -->
