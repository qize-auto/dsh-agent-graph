# Security

## Trust model

The plugin is a local developer tool. It reads project files, writes its own data under
`<DSH_HOME>/agent-graph/`, and exposes a **loopback-only** HTTP API to the Harness web UI.
It does not send project content to any remote service by itself.

## Things that execute code

- `agent_graph_autoverify` (and `autoVerifyOnIdle=true`) detects a project test command
  (`npm test`, pytest, cargo, go, make) and runs it in the project root.
- Do not enable auto-verify in repositories you do not trust. The command is selected from
  fixed patterns, but the project's test scripts are still arbitrary code.
- The optional node-scoped chat / auto-proposal features ask the connected model for text
  and, for proposals, perform a single-occurrence `find → replace` only after approval.
  High-risk proposals require explicit approval.

- Offline review reads source and writes only the external state directory. A real-repository
  evaluation is static by default. Opting into pytest collection executes repository hooks.
- Limit the test runner to trusted checkouts. Timeouts bound the direct child process.
  A spawned descendant may outlive the command on some platforms.

## Data

- Graph data, evidence, change ledgers, locks and snapshots are local.
- `evidence.jsonl` and `changes.jsonl` may contain file paths, hashes and short snippets;
  treat the data directory as sensitive.
- No credentials are read or stored by the plugin.

## Locks

Artifact leases (`locks.json`) are **advisory**. They do not enforce filesystem writes;
they only let cooperating agents avoid editing the same artifact. A write to a leased
artifact is recorded as a `lock_conflict` failure, not blocked.

## Gate

The completion gate blocks `present` / `update_goal(complete)` while the graph has hard
stale or missing nodes. It is a consistency check, not a security boundary; it does not
sandbox tools or verify that code is safe.

## Reporting

If you find a security issue, open a private advisory or contact the maintainer rather than
opening a public issue with exploit details.
