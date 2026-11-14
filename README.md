# dsh-agent-graph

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

- `0.1.0` public snapshot.
- Core tests, synthetic evaluation, stress test and test-mapping checks pass locally.
- Real-repository evaluation improves impact coverage over a linear baseline, but the
  plugin is still a consistency aid, not a proven productivity multiplier.
- A human A/B study has **not** been completed. Do not cite one.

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
- Changed files become `stale`; reverse dependents become stale and record the upstream
  that invalidated them.
- `gate()` returns `block / warn / pass`. A Host guard denies `present` and
  `update_goal(action=complete)` while blocked.
- `gateMode=audit` records what would be blocked without denying it.

### Evidence and audit
- `verify` records *why* a node is verified (test, typecheck, contract, differential,
  human), not just a boolean.
- `agent_graph_autoverify` runs the detected project test command and verifies stale nodes
  only when tests pass.
- Version lock snapshots node hashes/states and edges; audit reports content drift, state
  drift and edge drift.

### Multi-agent primitives
- Actor/session attribution in the change ledger.
- Advisory artifact leases with TTL (`agent_graph_claim`).
- Changeset grouping and lock-conflict records.
- Per-agent leases are advisory; they do not enforce filesystem writes.

### Interfaces
- **Eleven agent tools:** `agent_graph_status`, `agent_graph_gate`, `agent_graph_impact`,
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
npm run check       # all of the above; real-repo checks are opt-in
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
| `maxEdges` | `20000` | Maximum edges kept in one graph. |
| `autoIndex` | `true` | Index on first use and refresh when files changed. |
| `briefTokens` | `900` | Approximate per-turn brief budget. |
| `gateMode` | `strict` | `strict` blocks; `audit` records what would be blocked. |
| `blockOnInferred` | `false` | Also block on inferred-only staleness. |
| `autoVerifyOnIdle` | `false` | Run detected tests on idle and auto-verify on success. |

## Evaluation

Measured on three open-source repositories with real commit co-change as the proxy for
"what a linear agent would miss". A linear agent sees only the trigger file; the graph is
scored on whether it reopens the other files touched by the same commit.

| Repository | Static edges | Coupled recall | Code-only recall | Inferred-only recall |
|---|---:|---:|---:|---:|
| `pallets/click` | 356 | 59.2% | **98.6%** | 0.7% |
| `koajs/koa` | 91 | 85.6% | **92.7%** | 1.0% |
| `pytest-dev/pluggy` | 71 | 92.4% | **94.8%** | 0.0% |

Test mapping against real execution coverage (pluggy):

| Level | Precision | Recall |
|---|---:|---:|
| test file → source | 100% | 93.2% |
| test case → source | 56.0% | 92.4% |

The second row is the important caveat: tests edges are a *hint about which tests may be
affected*, not proof that a test executes a function. See [Evaluation](docs/EVALUATION.md).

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

- [Architecture](docs/ARCHITECTURE.md)
- [Evaluation](docs/EVALUATION.md)
- [Security](docs/SECURITY.md)
- [Contributing](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)

## License

MIT. See [LICENSE](LICENSE).
