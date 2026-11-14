# Contributing

## Ground rules

1. **Test first.** A change without a regression test is not accepted.
2. **One default feature at a time.** New surfaces must be behind a config flag and must
   have a metric and a removal condition. Default features are capped at five.
3. **Do not make inferred evidence block.** Inferred edges are hints; blocking requires
   deterministic evidence (static imports, tests, contracts, observed writes).
4. **No unsupported claims.** Do not describe the plugin as a correctness prover,
   zero-maintenance system, or a human-validated productivity tool. It is a consistency aid.
5. **Do not touch user data.** Never edit files under `<DSH_HOME>/agent-graph/` in tests.

## Development

```bash
npm test            # core unit tests
npm run eval        # synthetic evaluation
npm run stress      # large synthetic stress run
npm run check       # all of the above
```

For real-repository checks:

```bash
export AG_REAL_REPOS="/path/to/click;/path/to/koa;/path/to/pluggy"
npm run check
```

The repositories are not vendored; clone them yourself. Keep the recall thresholds in
`scripts/real-eval.mjs` green.

## Architecture boundaries

- `lib/core/graph.js` — pure Node.js; no Host imports; unit-testable.
- `lib/index.js` — Host adapter (tools, HTTP, events, guard). Keep it thin.
- `lib/client.js` — Web UI adapter. No business logic that exists only in the client.
- `scripts/*` — evaluation and reporting. They must be runnable without the Host.

## Reporting a change

Include:

- what changed and why;
- the test that fails before / passes after;
- impact on real-repo metrics if the change touches edges, parsing or staleness;
- limitations or follow-ups.

## Localization

The Web UI currently has Chinese labels. English localization is a separate, tracked
task; do not claim the UI is fully localized until it is.
