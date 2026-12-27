# Architecture

## 1. What a "node" is

A node is a project-relative artifact: documentation, configuration, data, source code,
media, or an extracted claim. Each node stores:

- `rel` — POSIX-style project-relative path;
- `kind` / `role` / `purpose` — what it is and what it is for;
- `hash`, `size`, `mtime`;
- `state` — `verified | unverified | stale | missing | legacy-unverified | deferred`;
- `verifiedHash`, `verifiedAt`, `staleAt`, `invalidatedBy`, `invalidatedByProvenance`.

`verifiedHash` is the version that was actually verified. `hashChanged` compares it with
the current hash; `invalidatedBy` names the upstream artifact or `self`.

## 2. Edge provenance

| Provenance | Source | Can block? |
|---|---|---|
| `static` | JS/TS imports, re-exports, dynamic import, require, Python imports, package entry points, attribute uses, pytest fixtures | yes |
| `observed` | read → write inside a session | yes |
| `session` | historical session read/write | yes (weak) |
| `tests` | import-backed test mapping | yes for imports, advisory for name matches |
| `declared` | explicit links/manifest | yes |
| `inferred` | text/basename mention | **no by default** |
| `git-cochange` | historical co-change | advisory |
| `llm-extracted` | suggested claim evidence | advisory |

Real-repository evaluation showed inferred-only impact recall near 1%, so
`blockOnInferred` defaults to `false`.

## 3. Index pipeline

```text
collectFiles()
  -> hash + node metadata (text + media)
  -> buildEdges()
       static import/use/fixture edges
       inferred path/basename edges
       preserved observed/session/tests/declared edges
  -> merge (static and inferred are rebuilt; others are retained)
  -> buildTestMapping()  (tests -> source `verifies` edges)
  -> staleness propagation over reverse edges
  -> snapshot + save
```

`reindex()` is idempotent when files do not change. A second reindex must not duplicate
nodes or edges (covered by tests).

## 4. Gate semantics

The completion path re-reads eligible files and compares a content fingerprint. An unchanged
scan skips graph reconstruction. A changed scan reuses its buffers for summaries and import
parsing. Scan errors retain the last graph and require a retry. Noncritical UI briefs can
use a cached status. File reading is sequential, so concurrent workspace writes still
require a fresh check.

`dependents.js` performs two breadth-first traversals. The first accepts strong edges
only. The second includes advisory edges. Each traversal is linear in nodes and edges.
The shortest strong path takes priority over a shorter advisory path. The queue crosses
previously stale nodes. Roots stay out of the result even in cycles. Removed targets
borrow their incoming edges from the last graph for that transition. Repeated scans
preserve outstanding reviews. A user-specified impact depth affects display only.

| State | Default |
|---|---|
| Hard stale, missing, deferred, empty, truncated, unreadable or conflicting snapshot | block |
| Only advisory paths | warn |
| Only unverified or legacy artifacts | warn |
| Every indexed node verified, scan complete | pass |

The Host guard checks `present` and `update_goal(action=complete)`. Audit mode records
the block without denying the action. Explicit `blockOnInferred` promotes advisory
staleness. The graph cannot observe ignored paths, dynamic wiring or unknown contracts.

## 5. Evidence and version locks

Host review requires the revision from status, gate or Web overview. The core also
accepts a synchronous local call that captures its revision at entry. It refreshes
disk state before acceptance, rejects a changed revision, unknown paths and incomplete
coverage, then appends evidence for the deduplicated batch before replacing graph state.
A successful graph commit binds each node to a verification batch. If graph persistence
fails, prior state remains authoritative and the ledger attempts to record an abort.
A JSONL line by itself cannot approve a file.

A test command records its result under `@suite`. A workspace change during execution
invalidates the run. A suite exit code carries no per-file result. Static test edges
are prioritization aids. Version-lock v1 compares the registered project, hashes,
states and edge identity including provenance and confidence. Drift counts dimensions,
so a single file can contribute both a state change and a hash change.

## 6. Storage

Data lives outside the repository under `<DSH_HOME>/agent-graph/projects/<project_id>/`
or the explicit CLI state. `graph.json` has `schemaVersion: 1`. A structurally valid
unversioned graph upgrades on save. Back up the whole state directory before migration.
Malformed or newer snapshots are left intact. Restore a known compatible backup in a
separate directory before retrying.

Graph replacement uses a temporary file and rename. An exclusive `graph.write-lock`
and revision comparison reject overlapping writers. A process crash may leave this
file behind. After confirming there is no active writer, archive the whole directory,
then move the orphan lock aside. Reopen the project and audit before accepting reviews.
There is no cross-file database transaction. The last 15 lightweight graph snapshots
are for inspection. They omit source bytes and cannot restore a repository. Retain
separate Git history. Append-only ledgers need an external retention policy.

## 7. Extension points (Cordis/DSH)

- Host: `export function apply(ctx, config)`, `inject = ['tools']`;
- tools: `ctx.tools.register`, completion guard: `ctx.tools.guard`;
- events: `agent/pre-step`, `agent/status`, `tools/result`, `fs/write-intent`;
- HTTP: `ctx.get('webServer').register({ kind: 'prefix', path: '/agent-graph-api' })`;
- client: `window.__ModuleLoader__.load({ id, factory(require) })`, `conversation.view` slot.

The core (`lib/core/graph.js`) is dependency-free Node.js and is unit-tested without the
Host; the Host and client are thin adapters over it.
