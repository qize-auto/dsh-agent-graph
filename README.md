# 知变 · dsh-agent-graph

**[通用 MCP 与跨 Agent 交接](zhibian/README.md)** 已作为独立入口提供。可从仓库根目录运行 `npm ci --prefix zhibian --ignore-scripts`，再执行 `npm run zhibian -- demo`。使用 [Agent 调用指南](zhibian/AGENT-GUIDE.md) 了解 24 个工具，使用 [运行与恢复说明](zhibian/OPERATIONS.md) 配置凭据、协作和备份。独立入口需满足自身的 Node.js 与 SQLite 运行条件。

前提变了，哪些文件需要回头检查？知变沿依赖关系列出影响范围，分别保留待复核项、提示和当前版本的检查依据。
[中文使用指南](docs/OFFLINE_REVIEW.md) 介绍如何在项目外保存状态。原包名、工具名和插件接口保持兼容。

**A project artifact graph and consistency gate for DeepSeek Harness.**
It tracks what an AI agent changed, what depends on it, what has been re-verified, and
what is still open — so long tasks cannot silently finish on stale premises.

[![CI](https://github.com/qize-auto/dsh-agent-graph/actions/workflows/ci.yml/badge.svg)](https://github.com/qize-auto/dsh-agent-graph/actions/workflows/ci.yml)

> **What this is:** an external consistency layer for agent work.
> **What this is not:** a correctness prover, a replacement for tests, or a claim that
> the agent's code is logically correct.

## The problem

LLM agents execute linearly: A → B → C. When a premise changes at C, the agent rarely
returns to A/B to re-check the artifacts that depended on it. The failure is not "the model
forgot a file"; it is that the agent has no shared, auditable state for premises,
dependents, and evidence.

This plugin adds that state:

- a per-project artifact graph;
- change and actor attribution;
- staleness propagation through reverse dependencies;
- a completion gate with a Host-level guard;
- evidence records and version locks for audit;
- optional leases and changesets for multi-agent work.

## Status

Local consistency work based on upstream `3be9262` (package version 0.1.0).
This checkout has an opt-in [offline review workflow](docs/OFFLINE_REVIEW.md).
Run `npm run check:full` to include negative controls and the edit benchmark.
Human review time and productivity have yet to be measured.

## Features

### Graph and indexing
- **One graph per project.** A project is the Session working directory. Graphs live under
  `<DSH_HOME>/agent-graph/projects/<project_id>/` and are created automatically.
- Text files and common media assets are hashed and classified as
  `doc / config / data / code / asset / media / claim`.
- Default bounds: 900 files, 256 KiB per text file, 32 MiB per indexing pass.

### Dependency edges with provenance
- JS/TS: `import`, `export … from`, dynamic `import()`, CommonJS `require`, `package.json`
  `main`/`exports`.
- Python: dotted imports, package re-exports, attribute uses, pytest fixtures.
- Historical/observed: session read → write, test → source, declared links, inferred
  path/basename mentions.
- Every edge carries `provenance` and `confidence`. `inferred` edges are advisory and do
  **not** block by default.

### Staleness and completion gate
- Changes, including removals, propagate to surviving dependents. The graph records the
  immediate cause, distance and strength of the path. A hint anywhere on the only path
  keeps it advisory. An independent deterministic path can still block.
- `gate()` returns `block / warn / pass`. A Host guard denies `present` and
  `update_goal(action=complete)` while blocked.
- `gateMode=audit` records what would be blocked without denying it.

### Evidence and audit
- Call `agent_graph_gate` and supply the returned `revision` with the reviewed `paths`
  and a short `detail` to `agent_graph_verify`. Refresh and review again if it changes.
- `agent_graph_autoverify` records the outcome of a test command. Explicit review is
  required to close individual files, documents and claims.
- The completion check also scans for edits outside the Host. Missing coverage, unreadable
  state and incomplete scans block the strict guard. Audit mode records the decision.
- Version lock audits include content, state, provenance and confidence changes.

### Multi-agent primitives
- Actor/session attribution in the change ledger.
- Advisory artifact leases with TTL (`agent_graph_claim`).
- Changeset grouping and lock-conflict records.
- Per-agent leases are advisory; they do not enforce filesystem writes.

### Interfaces
- **Ten agent tools:** `agent_graph_status`, `agent_graph_gate`, `agent_graph_impact`,
  `agent_graph_query`, `agent_graph_verify`, `agent_graph_reindex`,
  `agent_graph_evidence`, `agent_graph_autoverify`, `agent_graph_claim`,
  `agent_graph_lock`.
- **Loopback HTTP API** for the Web UI: overview, node, impact, history, diff, coverage,
  review, activity, evidence, claims, version lock, autoverify.
- **Web UI:** change-review view (default), 2D explorer, experimental 3D view.

## How it works

```text
                 ┌────────────────────────────────────────────┐
                 │              DSH session / agent           │
                 └───────────────┬────────────────────────────┘
                                 │ tools, fs events, turn brief
                 ┌───────────────▼────────────────────────────┐
                 │ Host adapter (lib/index.js)                 │
                 │ tools · HTTP · guard · per-turn brief       │
                 └───────────────┬────────────────────────────┘
                                 │
                 ┌───────────────▼────────────────────────────┐
                 │ Core graph (lib/core/graph.js)              │
                 │ index → edges → stale → gate → evidence     │
                 │ version lock · leases · changesets          │
                 └───────────────┬────────────────────────────┘
                                 │
                 ┌───────────────▼────────────────────────────┐
                 │ <DSH_HOME>/agent-graph/projects/<id>/       │
                 │ graph.json · changes.jsonl · evidence.jsonl │
                 │ failures.jsonl · locks.json · version-lock  │
                 └────────────────────────────────────────────┘
```

## Quick start

Requirements: Node.js 20.19+ or 22+, and a DSH profile with Cordis plugin support.

```bash
git clone https://github.com/qize-auto/dsh-agent-graph.git agent-graph-plugin
cd agent-graph-plugin
npm test            # core unit tests
npm run eval        # synthetic A → B → C evaluation
npm run stress      # 501-node / 900-edge stress run
npm run check       # includes regression and adapter tests
npm run check:full  # adds 10 targeted mutations and the 900-file workload
```

Install as a local DSH bundle, then enable the `include:dsh-agent-graph` entry. Host code
changes require toggling the plugin; client code changes require a page refresh.

Optional real-repository evaluation (clones are not included):

```bash
export AG_REAL_REPOS="/path/to/click;/path/to/koa;/path/to/pluggy"
npm run check
```

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Turn the plugin on/off. |
| `dataDir` | `""` | Graph storage root; empty means `<DSH_HOME or ~/.dsh>/agent-graph`. |
| `maxFiles` | `900` | Maximum files indexed per project. |
| `maxFileBytes` | `262144` | Skip text files larger than this. |
| `maxTotalBytes` | `33554432` | Byte budget per indexing pass. |
| `maxEdges` | `20000` | Generated edge budget. Existing declared evidence survives a reduced cap. |
| `autoIndex` | `true` | Index on first use and refresh when files changed. |
| `briefTokens` | `900` | Approximate per-turn brief budget. |
| `gateMode` | `strict` | `strict` blocks; `audit` records what would be blocked. |
| `blockOnInferred` | `false` | Also block on inferred-only staleness. |
| `autoVerifyOnIdle` | `false` | Record the detected suite result on idle once per revision. |

## Evaluation

The primary comparison starts from the first changed code file and retains zero-hit
commits. It also reports candidate volume so a longer review list remains visible.
The previous best-trigger score is retained for historical comparisons in
[Evaluation](docs/EVALUATION.md). Static test links only identify possible test files.
Coverage and measured human review time require independent evidence.

## Limitations

- Static parsing is regex-based, not a full AST. Aliases, generated files, complex
  monorepos and framework magic can be missed.
- `inferred` edges are weak and never block by default.
- The index window is bounded; very large repositories are partially indexed.
- Media assets get a content hash, not perceptual/visual verification.
- The Web UI strings are currently Chinese-first; English localization is a separate task.
- No human A/B study has been completed.
- The plugin is a consistency layer, not a security boundary.

## Repository layout

```text
lib/core/graph.js     core graph, indexing, gate, evidence, locks, version lock
lib/index.js          DSH Host adapter: tools, HTTP, events, guard
lib/client.js         Web UI adapter: change review, 2D/3D graph, node detail
lib/core/test.mjs     unit tests
scripts/              evaluation, stress, coverage and report scripts
docs/                 architecture, evaluation, security
```

## Documentation

- [Offline review / 离线复核](docs/OFFLINE_REVIEW.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Evaluation](docs/EVALUATION.md)
- [Security](docs/SECURITY.md)
- [Contributing](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)

## License

MIT. See [LICENSE](LICENSE).

