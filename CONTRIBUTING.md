# Contributing to Zhibian (`zhibian-mcp`)

Thank you for your interest in improving Zhibian!

## Prerequisites

- **Node.js `>= 24.15.0`** (provides built-in `node:sqlite` with SQLite `>= 3.51.3`)
- **Python 3** (for Python AST indexing in `zhibian/python-index.py`)
- **Git** (for layered Git tracking and `diff-impact`)

## Local Setup & Verification

```bash
npm ci --prefix zhibian --ignore-scripts
node zhibian/cli.mjs doctor
npm test
```

## Coding & Quality Guidelines

1. **Preserve security invariants**: Never weaken path boundary checks (`common.mjs`), credential redaction (`sensitiveName` / `sensitiveText`), ledger immutability (`store.mjs`), or fail-closed test verification.
2. **Avoid heuristic bloat**: Changes to `focusDownstream`, route matching, or runtime blind-spot detection must include unit tests covering both **true positives** and **false-positive rejection**.
3. **Cross-platform by default**: Keep LF line endings (enforced by `.gitattributes`), avoid Windows-only shell assumptions in core modules, and use `path.posix` / `path.resolve` cleanly.
4. **Test coverage**: Run `npm test` (200+ tests) and `git diff --check` before opening a pull request. You can also preview your own PR's impact with:

```bash
node zhibian/cli.mjs diff-impact --base main
```
