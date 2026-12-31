# Security Policy

## Trust Model & Boundaries

Zhibian (`zhibian-mcp`) is a local-first MCP server for static dependency analysis, cross-agent handoff, and verifiable evidence tracking.

- **Read-only by default**: `open` (`inspect`), `diff-impact`, `status`, and `report` never create or write state databases.
- **Externalized state**: Ledger data (`zhibian.sqlite`) is strictly isolated outside the target repository under `~/.zhibian/local/<repo>-<hash8>` (or an explicit `--state` path).
- **Zero-secret retention**: Credential-bearing files (`.env`, private keys, tokens, keystores, and source files matching secret literals) are automatically marked `restricted` and never stored in the content ledger or embedded in offline HTML reports.
- **No automatic execution of repo text**: Project files and documentation are treated as untrusted data. MCP tools never execute shell commands found in repository files.
- **Explicit multi-project authorization**: When serving multiple projects via `--projects` or MCP workspace `roots/list`, each project keeps an isolated boundary and requires explicit `project_key` selection when multiple roots are active.
- **Local CLI `run-tests`**: Only available via the local CLI (never exposed as an MCP tool); executes the user-supplied test command locally and fails closed if the exit code is non-zero.

## Reporting a Vulnerability

If you discover a security issue (such as secret leakage into SQLite/HTML reports, path traversal outside authorized roots, authorization bypass, or ledger integrity bypass):

1. **Do not** open a public issue with exploit details.
2. Report privately via GitHub Security Advisories on this repository, including:
   - Affected commit or version (`node zhibian/cli.mjs --version`)
   - Minimal reproduction steps (using synthetic dummy values, never real credentials)
   - Expected vs. actual security boundary behavior
3. We will acknowledge receipt and prioritize a fix with regression tests before public disclosure.
