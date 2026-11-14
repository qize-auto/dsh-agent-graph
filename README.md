# dsh-agent-graph

A per-project artifact graph for **DeepSeek Harness (DSH)**. It indexes the files an
agent is working on, tracks what changed, propagates staleness to downstream artifacts,
and gates completion on evidence — so a long task cannot silently "finish" while earlier
premises are stale.

> **Scope:** this is an external consistency layer, not a correctness prover. It can tell
> you *what changed, what may be affected, what was re-verified, and what is still open*.
> It cannot prove that the code is logically correct.

## Why

LLM agents are linear: A → B → C, and a change at C rarely sends the agent back to A/B.
The failure is not "the model forgot a file"; it is that the agent has no shared,
verifiable state for *premises, dependents, and evidence*. This plugin adds that state:

- a graph of artifacts and dependencies;
- a change ledger with actor/session attribution;
- staleness propagation;
- a completion gate with a hard guard;
- version locks and an evidence ledger for audit;
- optional multi-agent artifact leases.

## Features

- **One graph per project.** A project is the Session working directory. Graphs live in
  `<DSH_HOME>/agent-graph/projects/<project_id>/` and are created automatically.
- **Indexing.** Text files and common media assets are hashed and classified
  (`doc/config/data/code/asset/media/claim`). Default bounds: 900 files, 256 KiB/file,
  32 MiB/pass.
- **Dependency edges with provenance.** Static imports, JS/TS re-exports, dynamic
  `import()`, CommonJS `require`, Python dotted imports, package `main`/`exports`,
  attribute uses, pytest fixtures, observed reads/writes, session history, tests, declared
  links, and inferred mentions. Each edge records `provenance` and `confidence`.
- **Staleness propagation.** Changed files become `stale`; reverse dependents become stale
  and remember the upstream that invalidated them. Deleted files are removed; files
  outside the index window stay `deferred` instead of being reported missing.
- **Completion gate.** `block` on hard-stale/missing nodes, `warn` on unverified/deferred
  or inferred-only staleness, `pass` otherwise. The Host ships a hard guard that denies
  `present` and `update_goal(action=complete)` while blocked.
- **Evidence ledger.** `verify` records *why* a node is verified (test/typecheck/contract/
  human), not just a boolean. `agent_graph_autoverify` runs the detected project test
  command and verifies stale nodes only when tests pass.
- **Version lock + audit.** Snapshot every node hash/state and every edge; later report
  file additions/removals/content drift/state drift and edge drift.
- **Multi-agent primitives.** Actor/session attribution in the ledger, advisory artifact
  leases with TTL, changesets, and lock-conflict failure records.
- **Web UI.** A "Graph" tab with a change-review view (what changed, what it affects,
  handled/pending/failed, changesets, timeline), a 2D explorer, and an experimental 3D view.
- **HTTP + tools.** Loopback HTTP API for the UI and eleven agent tools:
  `agent_graph_status`, `agent_graph_gate`, `agent_graph_impact`, `agent_graph_query`,
  `agent_graph_verify`, `agent_graph_reindex`, `agent_graph_evidence`,
  `agent_graph_autoverify`, `agent_graph_claim`, `agent_graph_lock`.

## Quick start (development)

Prerequisites: Node.js 20.19+ or 22+, and a DSH profile with Cordis plugin support.

```bash
git clone https://github.com/<your-org>/dsh-agent-graph.git agent-graph-plugin
cd agent-graph-plugin
npm test            # core unit tests
npm run eval        # synthetic A -> B -> C evaluation
npm run stress      # 501-node / 900-edge stress run
npm run check       # all of the above (real-repo checks are opt-in)
```

Install it into DSH with the plugin manager as a local bundle, then enable
`include:dsh-agent-graph`. Host changes require toggling the plugin; client changes
require a page refresh.

For the real-repository impact evaluation (optional; clones are not included):

```bash
export AG_REAL_REPOS="D:/work/repos/click;D:/work/repos/koa;D:/work/repos/pluggy"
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
| `blockOnInferred` | `false` | Also block on inferred-only staleness (real-repo recall is near 1%). |
| `autoVerifyOnIdle` | `false` | Run detected tests on idle and auto-verify on success. |

## Data layout

```text
<DSH_HOME>/agent-graph/projects/<project_id>/
  project.json       # project identity, root, timestamps
  graph.json         # nodes, edges, duplicate aliases, lastIndexAt
  events.jsonl       # bounded event journal
  changes.jsonl      # change ledger (actor/session)
  evidence.jsonl     # verification evidence
  failures.jsonl     # autoverify / lock-conflict failures
  locks.json         # advisory artifact leases
  version-lock.json  # hash + edge snapshot
  snapshots/         # last N index snapshots
  labels.json        # optional cached UI labels
```

## Evaluation (real repositories)

Measured on three open-source repositories at a pinned HEAD, using real commit
co-change as the proxy for "what a linear agent would miss". A linear agent only sees
the trigger file (recall 0 by definition); the graph is scored on whether it reopens the
other files touched by the same commit.

| Repository | Static edges | Coupled recall | Code-only recall | Inferred-only recall |
|---|---:|---:|---:|---:|
| `pallets/click` | 356 | 59.2% | **98.6%** | 0.7% |
| `koajs/koa` | 91 | 85.6% | **92.7%** | 1.0% |
| `pytest-dev/pluggy` | 71 | 92.4% | **94.8%** | 0.0% |

Test mapping (tests → source) is validated against real execution coverage on pluggy:

- file-level: **precision 100%, recall 93.2%**;
- case-level (pytest-cov contexts): **precision 56.0%, recall 92.4%**.

The second number is the important caveat: tests edges are a *hint about which tests may
be affected*, not proof that a test executes a function. See `docs/EVALUATION.md`.

## Limitations

- Static parsing is regex-based, not a full AST. Aliases, generated files, complex
  monorepos, and framework-specific magic can be missed.
- `inferred` edges are weak; they never block by default.
- The index window is bounded (default 900 files); very large repos are partially indexed.
- Media assets get a content hash, not perceptual/visual verification.
- The web UI strings are currently Chinese-first; English localization is a separate task.
- No human A/B study has been completed yet. Agent-level pilots are in `docs/EVALUATION.md`;
  do not present them as human evidence.
- The plugin is a consistency layer, not a security boundary.

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Evaluation](docs/EVALUATION.md)
- [Security](docs/SECURITY.md)
- [Contributing](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)

## License

MIT. See [LICENSE](LICENSE).
