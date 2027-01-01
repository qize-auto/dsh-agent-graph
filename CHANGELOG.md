# Changelog

All notable changes to Zhibian (`zhibian-mcp`) are documented in this file.

## [1.3.0] - 2027-01-01

### Project selection
- When a registry or multi-root workspace rejects a `project_key`, `UNKNOWN_PROJECT` now lists the authorized keys in `error.detail.available_projects`. Use one of these keys to retry. The error omits filesystem paths and the rejected input.

### Repository rename
The project now lives at [qize-auto/zhibian-mcp](https://github.com/qize-auto/zhibian-mcp). Existing clones can keep their local directory and commit history. To update the GitHub remote, run the following command from your clone.

```sh
git remote set-url origin https://github.com/qize-auto/zhibian-mcp.git
```

The npm package name remains `zhibian-mcp` and the CLI command remains `zhibian`.

### Node subprocess dependencies
- Trace Node entry points passed to `spawn`, `spawnSync`, `execFile`, `execFileSync` and `fork` through supported JavaScript and TypeScript bindings. Impact results include the caller, launch line and downstream tests.
- Impact analysis alone now selects the failing test in all [four controlled regressions](benchmarks/README.md#four-controlled-regressions), up from three. CI replays the same cases on a fixed snapshot.
- Local benchmark runs extract the pinned source from Git so changes to the analyzer cannot change the test population.

### Reproducible benchmarks
- Compared test selection on 43 JavaScript modules with observed module loads from 62 test files. Added four controlled regressions, including a subprocess case that static analysis missed.
- Added an aggregate-only study of a separate Python project and a local runner for other source trees.
- Added [methods, raw counts and limitations](benchmarks/README.md). CI replays the public benchmark on Ubuntu, macOS and Windows.

### Developer experience
- Start with 11 tools in the default lite profile for `mcp-auto` and `init`. Use `--profile full` to expose all 27 tools for advanced collaboration and recovery.
- Added English onboarding, MCP tool descriptions, CLI help and offline report labels.
- Resolved temporary directory aliases in integration fixtures on macOS and Windows.

### Distribution
- The [Antigravity plugin](plugins/zhibian-guard/README.md) bundles a persistent rule and the `zhibian-workflow` skill. It pins the server to `npx -y zhibian-mcp@1.3.0 mcp-auto --identity agent`.
- The MIT-licensed `zhibian-mcp` package requires Node.js 24.15.0 or newer. The root workspace stays private. After publication, verify the installation with `npx -y zhibian-mcp@1.3.0 doctor`.
- Replaced machine-specific example paths with user-relative or manifest-relative paths. See [installation instructions](README.md#antigravity-plugin).

## [1.3.0-rc.1] - Release candidate

### Added
- **Dynamic MCP Workspace Binding (`roots/list`) & Project-Boundary Isolation**: `mcp-auto` negotiates active workspace roots via MCP `roots/list` (with `roots/list_changed` refresh), stops at nested standalone project roots instead of swallowing sibling repos under a parent `.git`, and prevents same-basename state directory collisions via `<repo>-<hash8>` hashing (backward-compatible with existing single-repo directories).
- **Zero-Write PR/Working-Tree Impact CLI (`zhibian diff-impact`)**: Read-only impact analysis across dirty working files or `--base <git-ref>` PR diffs, reporting focused consumers, noise cut percentage, tests to run, cross-language hits, and runtime blind spots without creating a state database.
- **Fail-Closed Test Runner & Exact Attribution (`zhibian run-tests`)**: Executes local test commands fail-closed, extracts executed test paths from test output, command globs, or `package.json` scripts (`parsed_from_output` / `parsed_from_cmd` / `parsed_from_script`), and batch-closes matched obligations with output SHA-256 receipts.
- **Same-Content Commit Sync (`changes(record, sync_git_commit=true)`)**: Syncs `HEAD`/`index` after committing already-verified working bytes without reopening valid obligations, while still failing closed on any byte edit or index divergence.
- **Full-Stack Parameterized Routes & Multi-Language Auto-Contracts**:
  - Python FastAPI `APIRouter(prefix=...)`, Flask `Blueprint(url_prefix=...)`, and cross-file `include_router` / `register_blueprint` mounting.
  - Frontend template literal URLs, `+` string concatenation, URL constants, and `axios.create({ baseURL })` / `ky.create` / `ofetch.create`.
  - Go (Gin/Echo/Chi `r.Group`, Go 1.22+ `net/http` method routes) and Java (Spring `@RequestMapping` + `@GetMapping`/`@PostMapping` relative & absolute paths).
  - Automatic DTO contract inference across Python (`BaseModel` / `@dataclass`), Go, Java, C#, Rust ↔ TypeScript (`interface`/`type`/`enum`/`class` and `types/*.ts` / `schemas.ts` / `models.ts` / `dto.ts`).
- **High-Precision Hub Pruning (`impact(focus=true, compact=true)`)**: Identifier-boundary stem-first tokenization, mention-only markdown filtering, configurable `focusStopwords` and `sharedAppendDocs` in `tools/zhibian.json`, and compact responses. See the [measured byte counts](benchmarks/README.md#how-much-context-does-compact-mode-save) for a reproducible comparison.
- **Precision Runtime Blind Spots & Offline HTML Explorer**: Eliminates JS `.exec()` false positives, reports safe line numbers and allowlisted tokens, and adds interactive focused (Hub-pruned) filtering, Hub/blind-spot badges, and responsive ROI cards to offline HTML reports.
- **Multi-Project CLI & Registry (`zhibian init --register`, `zhibian projects`, `zhibian status`)**: One-command onboarding, multi-repo catalog management (`~/.zhibian/projects.json`), and universal client config generation.
- **Open-Source Readiness**: Added `.gitattributes`, cross-platform GitHub Actions CI matrix (Ubuntu/macOS/Windows), `SECURITY.md`, `CONTRIBUTING.md`, `CHANGELOG.md`, safe `.env.example` / `.env.template` allowance, and U+2028/U+2029 HTML JSON escaping.
