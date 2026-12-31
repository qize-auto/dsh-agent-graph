# Which tests belong in a change review?

[Back to Zhibian](../README.md) · [Public results](results.json) · [Private aggregates](private.json) · [Runner](review.mjs)

When a module changes, a quick search can miss indirect callers. A broad recursive search can also send you through many unrelated files. We measured how often each method selects the same test files as an independent reference. Then we deliberately broke four behaviors to see which methods included a test that caught each change.

![Public comparison of test selection and response size](comparison.svg)

## Reproduce the public run

Use a trusted checkout, Node.js 24.15.0 or later, npm, Git and Python 3. The public benchmark executes this project's tests. The original local run used Windows, Node.js 26.15.0 and Python 3.13.17. CI also checks Node.js 24 on Linux, macOS and Windows.

From the repository root, run the following commands.

```sh
npm ci --prefix zhibian --ignore-scripts
npm run benchmark:check
```

The check runs the scorer and privacy tests, executes the instrumented suite, verifies the selected CLI callers in separate processes, runs four clean and four modified test cases, and compares every recorded public row against [results.json](results.json). An unexpected assertion, missing trace, incomplete page, changed test list or mismatch fails the check. No expected failures are allowed in the main test suite.

To inspect the exact test paths for each method, run `node benchmarks/review.mjs --details > review-local.json`. The default command `npm run benchmark` prints the counts without those lists.

The runner uses the same [reference revision](https://github.com/qize-auto/dsh-agent-graph/tree/c56cbc54f784b9d5aa577e3285ae272204be6945) for every public run. A full local clone needs `tar` on the command path. The runner extracts the pinned revision with `git archive` into a temporary directory and copies the installed dependencies after checking that the lockfiles match. The current analyzer inspects that snapshot. The instrumented tests and injected faults run against the snapshot itself.

CI uses a separate checkout with its own locked dependencies. You can use the same approach if the lockfile changes. Run the following from a full clone named `dsh-agent-graph`.

```sh
git worktree add --detach ../zhibian-reference c56cbc54f784b9d5aa577e3285ae272204be6945
npm ci --prefix ../zhibian-reference/zhibian --ignore-scripts
cd ../zhibian-reference
node ../dsh-agent-graph/benchmarks/review.mjs --check
```

We reran the [previous analyzer and results](https://github.com/qize-auto/dsh-agent-graph/tree/a90ed3d1cd634853ced630063df79f7d630c4f0d/benchmarks) before changing the parser. Both runs used the same four mutations, 62 test files and SHA-256 of the ordered paths and UTF-8 contents of all 122 input modules. The CI check explicitly requires `impact` in each probe's selected methods. A match from `combined` alone fails the check.

## Public study · JavaScript

We queried **every top-level `.mjs` module** under `zhibian/` against **every `test/*.test.mjs` file**. Each of the 43 modules is a separate hypothetical change. That gives 43 × 62 = **2,666 possible pairs**, including modules with zero observed loads. We indexed the full set of 122 `.mjs` files under `zhibian/`, including test helpers and probes, excluding dependencies and ignored directories.

The [Node loader hook](observe.mjs) records successful module loads on the main thread of each test file's process. All 208 tests passed. A module loaded repeatedly by one test file contributes one pair. The same module loaded by two files contributes two. We observed **1,760 pairs**. A shared setup module can load a dependency even if no assertion checks its behavior. Workers, subprocesses and unexecuted branches fall outside this reference.

| How we selected tests | Selected pairs | Observed and selected | Missed observations | Outside the trace |
| --- | ---: | ---: | ---: | ---: |
| Search for the filename | 63 | 55 | 1,705 | 8 |
| Also include a matching test name | 74 | 63 | 1,697 | 11 |
| Follow filename matches recursively | 1,944 | 1,760 | 0 | 184 |
| Follow quoted relative paths recursively | 1,920 | 1,760 | 0 | 160 |
| [Previous impact](https://github.com/qize-auto/dsh-agent-graph/blob/a90ed3d1cd634853ced630063df79f7d630c4f0d/benchmarks/results.json) | 1,760 | 1,760 | 0 | 0 |
| **Current impact** | **1,944** | **1,760** | **0** | **184** |
| Current impact + filename search | 1,944 | 1,760 | 0 | 184 |

The 184 additional pairs fall outside the original main-thread observation boundary. For example, a parser starts `syntax-worker.mjs` in a child process, and tests can launch a CLI that imports other modules. We kept the observation boundary fixed to preserve comparability. These counts alone cannot establish that every additional pair matters to a particular change. Recursive filename search selected the same pairs in this snapshot. Quoted path search selected 24 fewer pairs.

### Four controlled regressions

Each [probe](fault.mjs) runs an existing test clean, then changes one behavior in memory in a fresh process. The runner verifies the test name, failure count, assertion code and a case-specific message. The production files stay unchanged. We chose these examples to examine specific failure modes. They are neither naturally occurring bugs nor a random sample.

| Controlled change | Failing test file | Filename | Filename + test name | Both recursive methods | Previous impact | Current impact |
| --- | --- | :---: | :---: | :---: | :---: | :---: |
| Limit a dependency trace to one step in `analysis.mjs` | [retrieval](../zhibian/test/retrieval.test.mjs) | — | — | ✓ | ✓ | ✓ |
| Return an empty reading order in `ranking.mjs` | [ranking](../zhibian/test/ranking.test.mjs) | — | ✓ | ✓ | ✓ | ✓ |
| Reverse a dependency chain in `retrieval.mjs` | [retrieval](../zhibian/test/retrieval.test.mjs) | — | ✓ | ✓ | ✓ | ✓ |
| Remove valid profile choices from `cli.mjs` help | [english](../zhibian/test/english.test.mjs#L9-L12) | ✓ | ✓ | ✓ | — | ✓ |
| **Failing test selected** | | **1 / 4** | **3 / 4** | **4 / 4** | **3 / 4** | **4 / 4** |

**Case 1 · An indirect consumer.** Searching for `analysis.mjs` in test files found four matches. The previous impact query returned 59 files. The new query and both recursive methods returned 60 each. Both versions of impact and both recursive searches found `retrieval.test.mjs`. That test reaches the engine through a sandbox and the service layer. It expected three steps and received one. The four literal matches would have left this regression unchecked.

**Case 2 · A subprocess boundary.** The English help test starts Node with the CLI path. The original main-thread hook still sees zero CLI loads. The old impact query returned zero files. The new query returns eight, including the English help test, and reports a `subprocess` edge at line 11. In the modified run, the assertion fails because the child process prints the wrong profile choices. Adding filename search contributes no further tests for this change.

**Independent launch check.** We ran the eight selected test files again with a [Node preload](observe.mjs) inherited by their child processes. It records the parent test filename when the launched entry path resolves to the pinned CLI. All eight files launched it. All 28 tests in this subset passed. These tests are already part of the 208-test suite. The replay checks the selected files only and cannot tell us whether an unselected file also launches the CLI. See `cliReplay` in the [raw results](results.json).

```js
const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))
const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8', windowsHide: true })
```

The [resolver](../zhibian/subprocess.mjs) follows Node's `child_process` bindings for `spawn`, `spawnSync`, `execFile`, `execFileSync` and `fork`. It checks the script argument, follows supported constant aliases, and resolves module-relative URLs, anchored path helpers and explicit working directories. It never executes a command to discover an edge. A matching name in a comment or a later argument cannot create a launch edge.

Shell commands, arbitrary wrappers, computed arguments and unknown working directories still require review. The analyzer reports a gap when it recognizes a Node launch but cannot resolve its script. Restricted source files keep their coverage warning. Their launch targets are matched by digest against known project paths without retaining the command arguments. See the [regression tests](../zhibian/test/subprocess.test.mjs) for examples.

## Private study · Python

The earlier Python study is unchanged. We ran that selection comparison locally on a separate application with a Python package and a test suite. The input contained **132 Python files**, including **79 non-initializer source modules** and **40 test files**. The other 13 files participate in resolution. This gives **3,160 possible pairs**. Only [aggregate counts](private.json) are published. Readers can rerun the method on their own code. The original data remains private, so independent reproduction of these exact totals is unavailable.

| How we selected tests | Selected pairs | Matched static links | Missed links | Outside the reference |
| --- | ---: | ---: | ---: | ---: |
| Search for the module stem | 475 | 414 | 1,856 | 61 |
| Also include a matching test name | 475 | 414 | 1,856 | 61 |
| Follow stem matches recursively | 3,160 | 2,270 | 0 | 890 |
| Follow import lines recursively | 1,910 | 1,908 | 362 | 2 |
| **Zhibian impact** | **2,341** | **2,270** | **0** | **71** |
| Zhibian + stem search | 2,387 | 2,270 | 0 | 117 |

**Case 3 · Choosing a review scope.** Broad substring traversal reached every possible pair. Impact reduced that list by 819 pairs (25.9%) while retaining all 2,270 reference links. Restricting text search to import lines yielded a shorter list than impact, at the cost of missing 362 links. The 71 additional impact pairs require review. We did not label them as defects or false positives.

The reference uses [Python's standard AST parser](imports.py) independently of Zhibian. It resolves explicit imports against local modules, including package-relative imports, and follows the resulting paths transitively. It can include conditional or type-only imports and miss implicit package initialization, custom loaders and dynamic imports. This is a static comparison. The runner never executes the application's code or tests.

### Try a private project locally

```sh
node benchmarks/review.mjs --python ../my-python-project
```

Use a trusted local machine. The runner reads `.py` files under `src/` and `tests/`, skips links, excluded paths and files flagged by the sensitive-text filter, and indexes an isolated temporary copy. It recognizes `test_*.py` and `*_test.py`. It removes the temporary directory on normal completion and handled errors. Only counts are printed on success. A crash or forced termination can leave a temporary copy on disk. Review any aggregate output before sharing it.

## How much context does compact mode save?

The same read-only service processed each module twice with `focus: true` and a page size of 500. The second request added `compact: true`. We measured the UTF-8 byte length of each serialized JSON result before transport, then summed across modules. The script checks that the snapshot, test list and focused entries agree for each pair of responses.

| Project | Full bytes | Compact bytes | Reduction | Smaller responses | Downstream → focused entries |
| --- | ---: | ---: | ---: | ---: | ---: |
| Public JavaScript, previous | 1,164,647 | 219,893 | 81.1% | 41 / 43 | 2,548 → 504 |
| Public JavaScript, current | 1,295,593 | 249,675 | 80.7% | 43 / 43 | 2,811 → 522 |
| Private Python | 2,812,724 | 532,326 | 81.1% | 78 / 79 | 5,101 → 978 |

Compact mode omits the full downstream list. For small results the extra summary fields can cost more than they save. The earlier CLI query grew from 2,996 to 3,001 bytes in compact mode. With the new launch edges, the same query shrank from 7,688 to 4,460 bytes. Focused entries are a starting point for review. No independent relevance labels were assigned to the omitted entries.

## Scoring and limits

- **Literal** scans test contents for the case-sensitive filename including `.mjs`, or the Python stem. **By name** also accepts a test named for the module.
- **Recursive** repeats the same substring search through all input files until no additional file is reachable. **Bounded** restricts matches to the basenames of quoted relative `.mjs` paths, or identifier tokens on Python lines beginning with `import` or `from`. These text heuristics can match unrelated strings and overlook multiline statements.
- **Impact** uses the service's `tests` list intersected with the same test universe. **Combined** takes its union with literal matches. The runner computes each selection independently of the reference and probe outcomes.
- **Hits** are selected reference pairs. **Missed** counts unselected reference pairs. **Extra** counts selected pairs outside the reference. All totals pool pairs across modules, so widely imported modules carry more weight.
- The experiments measure test selection and response sizes on two projects. They do not measure developer time, model tokens, tool-call savings, handoff speed, production incidents or general defect detection rates. The original test files and fault definitions are unchanged.
