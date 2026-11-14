# Evaluation

Everything here is reproducible from the repository. No synthetic numbers are mixed with
real-repository numbers.

## 1. Synthetic evaluation

`npm run eval` builds a synthetic A → B → C project with a decoy chain and checks:

- impact coverage recall (ICR);
- false-trigger rate (FTR);
- re-verify efficiency ratio (RER).

The current run passes with ICR = 1, FTR = 0, RER = 0.

## 2. Stress test

`npm run stress` creates 501 nodes / 900 edges across five layers and runs five rounds,
including a late premise change and concurrent edits. It checks gate blocking, recall,
precision, indexing and verification latency. The current run passes.

## 3. Real-repository impact evaluation

`scripts/real-eval.mjs` clones are not included; point `AG_REAL_REPOS` at local checkouts.
For each repository it indexes HEAD, reads the last 150 commits, and uses the files touched
by the same commit as the ground truth for "what a linear agent would miss". A linear
agent only sees the trigger file, so its recall of the other files is 0 by definition.

| Repository | Static edges | Coupled recall | Code-only recall | Inferred-only recall |
|---|---:|---:|---:|---:|
| `pallets/click` | 356 | 59.2% | 98.6% | 0.7% |
| `koajs/koa` | 91 | 85.6% | 92.7% | 1.0% |
| `pytest-dev/pluggy` | 71 | 92.4% | 94.8% | 0.0% |

"Code-only" excludes documentation/changelog files, which an import graph cannot see.
This is a commit co-change proxy, not a human task study.

## 4. Test mapping

`scripts/test-map-eval.mjs` maps test files to source files using static imports, with a
name-based fallback. `scripts/per-test-coverage.mjs` runs each test file alone under
coverage.py; `scripts/case-coverage.mjs` uses pytest-cov contexts for case-level coverage.

On pluggy:

| Level | Precision | Recall | Notes |
|---|---:|---:|---|
| test file vs static mapping | 100% | 93.2% | missing `src/pluggy/_tracing.py` (indirect import) |
| case vs file-level tests edges | 56.0% | 92.4% | tests edges are an over-approximation |

The case-level result is why tests edges are used as a "may be affected" hint, not as a
coverage claim.

## 5. Agent pilot

A single controlled pilot on pluggy commit `2e37743` (ignore `register(None)`) had both a
baseline and a graph-assisted agent pass 73 tests. The graph surfaced `impact` dependents
but did not change the outcome on this single-file fix. This is neutral evidence, not proof
of value. No human A/B study has been completed.

## 6. What would count as success

- missed-impact rate < 5%;
- false-block rate < 5%;
- review time not worse than baseline;
- task success improves on cross-file tasks.

Until those are measured with real users, treat this as a consistency aid, not a proven
productivity multiplier.
