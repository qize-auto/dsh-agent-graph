# Changelog

## Local branch after 0.1.0

- Keep new files blocking until first review, even after an advisory dependency changes.
- Use 知变 for the Chinese product name, Web tab and offline command. Preserve plugin and API IDs.
- Allow version 2 offline policies to exclude named top-level runtime directories before scanning.
  The policy remains bound to the baseline. Version 1 edge lists continue to work.
- Keep deletion history for propagation. Traverse stale intermediates, cycles and deep paths.
- Resolve Python nested relative imports and multiline TypeScript imports. Reuse parsing within one scan.
- Validate graph schema and scan budgets. Reject out-of-date reviews and evidence write failures.
- Host migration requires a revision from status or gate for verification. Reload the matching Web client.
- A passing project command now records suite evidence and leaves file decisions pending.
- Add the optional offline review tool, fixed-trigger evaluation, independent stress truth, targeted
  mutation controls and a multi-version test workflow. See [Offline review](docs/OFFLINE_REVIEW.md).

## 0.1.0 — 2026-11-14

Initial public snapshot.

- Per-project artifact graph with text and media indexing.
- Static import/use/fixture edges for JS/TS/Python; observed/session/tests/declared edges;
  inferred edges are advisory.
- Staleness propagation, completion gate, Host hard guard.
- Evidence ledger, autoverify, version lock and audit.
- Multi-agent actor attribution, advisory artifact leases, changesets, failure ledger.
- Web UI: change-review view, 2D explorer, experimental 3D view.
- Evaluation harnesses: synthetic eval, 501-node stress test, real-repository impact,
  test mapping and execution coverage comparisons.
