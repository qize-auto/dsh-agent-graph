# Evaluation

The current scripts and pinned comparisons below are separate from historical
coverage and agent-pilot results. The latter were reported by upstream.

## 1. Synthetic evaluation

`npm run eval` builds a synthetic A → B → C project with a decoy chain and checks:

- impact coverage recall (ICR);
- false-trigger rate (FTR);
- re-verify efficiency ratio (RER).

The current run passes with ICR = 1, FTR = 0, RER = 0.

## 2. Stress test

`npm run stress` creates 501 nodes / 900 edges across five layers and runs five rounds,
including a late premise change and concurrent edits. It checks gate blocking, recall,
precision, indexing and verification latency. Expected paths are recorded during
construction and evaluated in layer order. The gate checks the exact stale set
and impact set, including extra nodes. A changed root is excluded from the downstream
recall denominator.

## 3. Real-repository impact evaluation

Point `AG_REAL_REPOS` at clean local checkouts separated by semicolons. The harness
indexes the working tree and reads 150 commits from the recorded HEAD. It retains
commits with 2–12 paths still indexed and at least one code path. The first eligible
code path in Git output is the trigger, even if it misses every target. It walks up
to eight reverse hops for historical comparability. Code-only uses `kind=code`,
including tests. Missing and renamed historical files, merge behavior and HEAD
look-ahead limit this retrospective proxy.

Local Windows comparison on 2026-12-27 using the same scorer on the original graph
and this branch. Recall is a mean over eligible commits. Overlap is the aggregate
fraction of suggested candidates touched by the same commit.

| Repository and HEAD | Eligible | Zero hits | Upstream recall | Current recall | Code recall | Hits / candidates | Overlap |
|---|---:|---:|---:|---:|---:|---:|---:|
| [Click](https://github.com/pallets/click/tree/fb0a8e1a6283e5267478120a6cc0a01909fff3b0) | 48 | 8 | 49.2% | 49.2% | 87.9% | 79 / 4580 | 1.7% |
| [Koa](https://github.com/koajs/koa/tree/87a110705c2e108d30cc87bb8e4468eb34904e45) | 43 | 16 | 49.0% | 49.0% | 71.0% | 35 / 2972 | 1.2% |
| [Pluggy](https://github.com/pytest-dev/pluggy/tree/0484f3b0ac17c056a1ddcb0edf1cde924146b63f) | 36 | 4 | 81.9% | 83.3% | 88.2% | 40 / 657 | 6.1% |

The extra Pluggy import adds one hit and 76 candidate suggestions. Co-change overlap
cannot determine whether a dependency needed review. Compare both columns when
altering the parser. The old metric chooses the best trigger after seeing the answer
and excludes commits without hits. The historical non-document subset also counts
configuration and data. Legacy thresholds remain only as regression guards.
Empty samples, zero hits and truncated evaluation scans fail the script.

## 4. Test mapping

`scripts/test-map-eval.mjs` maps test files to source files using static imports, with a
name-based fallback. `scripts/per-test-coverage.mjs` runs each test file alone under
coverage.py; `scripts/case-coverage.mjs` uses pytest-cov contexts for case-level coverage.

The default mapping report is static. Set `AG_COLLECT_PYTEST=1` only on trusted
checkouts to opt into pytest collection. This may run repository code. The upstream
Pluggy measurements below have not been re-run here.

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

## 6. Maintaining the checks

`node scripts/check.mjs` runs the original suite, regression and adapter tests,
synthetic evaluation and stress test. `--full` adds ten known-defect mutations and
a 900-module Python edit workload. The benchmark uses seven sequential edits and
requires the nearest-rank p95 (the maximum of seven samples) below 2000 ms.
It measures reindexing only. Explicitly set `AG_INDEX_BUDGET_MS` for a separately
documented host budget. No baseline is updated automatically.

## 7. What would count as success

- missed-impact rate < 5%;
- false-block rate < 5%;
- review time not worse than baseline;
- task success improves on cross-file tasks.

Until those are measured with real users, treat this as a consistency aid, not a proven
productivity multiplier.
