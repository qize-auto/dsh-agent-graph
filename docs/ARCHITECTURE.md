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
| `tests` | test → source mapping | yes |
| `declared` | explicit links/manifest | yes |
| `inferred` | text/basename mention | **no by default** |
| `git-cochange` | historical co-change | audit only |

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

```text
hard stale (self-change or non-inferred invalidation) or missing -> block
inferred-only stale                                           -> warn
unverified / legacy / deferred                                -> warn
all verified                                                  -> pass
```

`gate()` refreshes a dirty graph first. If the refresh fails, it fails closed (`block`)
instead of reporting a stale-but-passing state.

The Host guard denies `present` and `update_goal(action=complete)` while blocked. In
`gateMode=audit`, the same condition is recorded but not denied.

## 5. Evidence and version locks

Verification is not a boolean:

- `verify(paths, meta)` writes a `manual` evidence record by default;
- `autoverify` runs the detected project test command and writes `test` evidence on success;
- `agent_graph_evidence` records `test/typecheck/contract/differential/human` evidence
  with a source and status;
- a claim node's `claimStatus` is supported only when its evidence paths are verified.

A version lock snapshots node hashes/states and edges. `audit` reports additions,
removals, content drift, state drift, and edge drift. A clean lock is not proof of
correctness; it is proof that the graph still matches the snapshot.

## 6. Storage

Data lives outside the repository, under `<DSH_HOME>/agent-graph/projects/<project_id>/`.
Graph writes are atomic (`graph.json.tmp` + rename); ledgers are append-only JSONL and
bounded in memory. Snapshots are pruned to the last N entries.

## 7. Extension points (Cordis/DSH)

- Host: `export function apply(ctx, config)`, `inject = ['tools']`;
- tools: `ctx.tools.register`, completion guard: `ctx.tools.guard`;
- events: `agent/pre-step`, `agent/status`, `tools/result`, `fs/write-intent`;
- HTTP: `ctx.get('webServer').register({ kind: 'prefix', path: '/agent-graph-api' })`;
- client: `window.__ModuleLoader__.load({ id, factory(require) })`, `conversation.view` slot.

The core (`lib/core/graph.js`) is dependency-free Node.js and is unit-tested without the
Host; the Host and client are thin adapters over it.
