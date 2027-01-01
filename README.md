<h1 align="center">Zhibian MCP</h1>

<p align="center">
  <strong>Trace a code change to the tests that exercise it.</strong><br>
  Run locally from the command line or connect your coding agent through MCP.
</p>

<p align="center">
  <a href="https://github.com/qize-auto/zhibian-mcp/actions/workflows/ci.yml"><img src="https://github.com/qize-auto/zhibian-mcp/actions/workflows/ci.yml/badge.svg?branch=main" alt="Cross-platform tests"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%E2%89%A524.15.0-28744B" alt="Node.js 24.15.0 or newer"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-315B85" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#quick-start"><strong>Get started</strong></a> ·
  <a href="#connect-your-editor">Connect your editor</a> ·
  <a href="benchmarks/README.md">Benchmarks</a> ·
  <a href="https://github.com/qize-auto/zhibian-mcp/releases/tag/v1.3.0">Release v1.3.0</a>
</p>

<p align="center">
  <a href="https://github.com/user-attachments/assets/d3035934-2640-40be-8fa5-46234ef4bf4e"><img src="docs/zhibian-mcp-cover.png" width="760" alt="Play the 40-second walkthrough showing how Zhibian traces a CLI change to eight test files"></a>
</p>

<p align="center">
  <a href="https://github.com/user-attachments/assets/d3035934-2640-40be-8fa5-46234ef4bf4e"><strong>▶ Watch the 40-second walkthrough</strong></a> ·
  <a href="https://github.com/qize-auto/zhibian-mcp/releases/download/v1.3.0/Zhibian-MCP-v1.3.0.mp4">Download the original MP4 (1080p, 31 MiB)</a>
</p>

## How one line of CLI help led to eight test files

A CLI test can run a script without ever importing it. Our [English help test](zhibian/test/english.test.mjs#L9-L12) starts a second Node process. When we removed the profile choices from the CLI help in memory, the test failed. Earlier versions of Zhibian missed the connection. **Zhibian now follows the launch and selects the test directly.**

![Zhibian alone selected the failing test in 4 of 4 controlled regressions, up from 3 of 4. Compact results used 80.7% fewer bytes.](benchmarks/comparison.svg)

We replayed the same four regressions on a [fixed snapshot](https://github.com/qize-auto/zhibian-mcp/tree/c56cbc54f784b9d5aa577e3285ae272204be6945) with 208 tests across 62 files. The impact query selected the failing test in all four cases without a separate filename search. Both recursive search methods also covered all four.

| On the same 43 modules | Previous impact | Current impact |
| --- | ---: | ---: |
| Controlled regressions with the failing test selected | 3 / 4 | **4 / 4** |
| Test files selected for a CLI change | 0 | **8** |
| Module–test pairs selected across all queries | 1,760 | **1,944** |

We reran the eight selected files with a separate process observer. **All eight launched the CLI**, and all 28 tests in those files passed. The broader review includes 184 pairs outside the original main-thread trace. The remaining pairs have no independent runtime confirmation. Four cases cannot establish a general defect detection rate.

On a separate **private Python project**, Zhibian returned **2,341** candidate pairs versus **3,160** for recursive substring search. Both included all 2,270 links in an independent static import analysis. A narrower import-line search returned fewer candidates but missed 362 links. Only aggregate counts are public.

[Read the cases and trade-offs](benchmarks/README.md) · [Inspect the raw counts](benchmarks/results.json) · [Reproduce the comparison](benchmarks/README.md#reproduce-the-public-run)

## What else can you trace?

Change a Python response field and a TypeScript client can break several imports away. Zhibian follows imports, HTTP routes and data contracts to show you where to look, which tests to run and what still needs a human check.

[Agent guide](zhibian/AGENT-GUIDE.md) · [Operations](zhibian/OPERATIONS.md)

## Quick start

Use **Node.js 24.15.0 or newer** with npm. Install Git for change analysis and Python 3 for Python parsing. Writes require SQLite 3.51.3 or newer. The environment check reports the version bundled with Node.js.

### Install from GitHub Releases

GitHub is the official source for Zhibian. Install the [v1.3.0 archive](https://github.com/qize-auto/zhibian-mcp/releases/download/v1.3.0/zhibian-mcp-1.3.0.tgz) and check your environment. npm downloads the archive from GitHub and resolves its dependencies.

```sh
npm install -g https://github.com/qize-auto/zhibian-mcp/releases/download/v1.3.0/zhibian-mcp-1.3.0.tgz
zhibian doctor
zhibian demo
```

To try it without a global install, run the diagnostic directly.

```sh
npx -y https://github.com/qize-auto/zhibian-mcp/releases/download/v1.3.0/zhibian-mcp-1.3.0.tgz doctor
```

### Run from source

```sh
git clone https://github.com/qize-auto/zhibian-mcp.git
cd zhibian-mcp
npm ci --prefix zhibian --ignore-scripts
npm run doctor
npm run demo
```

The demo uses a temporary project. One agent changes an input, a second agent checks six layers of dependent code, and the demo verifies that it can recover the original file in isolation.

Run `npm run benchmark:check` from a full clone with `tar` available to [replay the original cases](benchmarks/README.md#reproduce-the-public-run).

### Review your own changes

Replace `../my-app` with the path to your repository. If you cloned the source, run the examples from the clone and replace `zhibian` with `node zhibian/cli.mjs`.

```sh
zhibian diff-impact --root ../my-app
zhibian diff-impact --root ../my-app --base origin/main
```

The first command inspects local changes. The second compares against a Git reference in the target repository. Neither creates a project database.

| Start with | What to check |
| --- | --- |
| A changed function | Follow imports and calls to downstream consumers. |
| A Node CLI or worker script | Follow resolved `child_process` launches to callers and tests. Check dynamic paths and shell commands separately. |
| A route or schema | Check client requests, server handlers and inferred data contracts. |
| A long list of matches | Start with the focused results, then review high-degree modules and runtime blind spots. |
| An interrupted task | Resume the last checkpoint and inspect unresolved changes, tests and risks. |

<details>
<summary><strong>Preview the offline review report</strong></summary>

![An offline Zhibian report showing a sample change and outstanding checks](docs/review.png)

This separate demo has 29 open checks. The review stays blocked until the outstanding work is resolved. A second agent can resume from the same snapshot.

</details>

## Connect your editor

Use the installed CLI or substitute `node zhibian/cli.mjs` from the clone.

```sh
zhibian init --root ../my-app --identity editor
```

Copy `client_configs.mcp_json` or `client_configs.codex_toml` into your client. The generated `mcp-auto` configuration follows the workspace supplied by the client. If the client does not advertise roots, verify its launch directory and project registry. For a fixed, read-only connection, use `zhibian config --root ../my-app --mode inspect --identity reader`.

Try this prompt first.

> Open this workspace in read-only mode. Confirm the project root, list the affected tests and explain which dependencies you could not resolve. Do not register the project or change files.

| Profile | Tools | Best for |
| --- | ---: | --- |
| `lite` | 11 | Everyday analysis, change tracking and verification. Default for `mcp-auto` and `init`. |
| `full` | 27 | Handoffs, reviews, recovery, knowledge management and audits. Default for `mcp`. |

Add `--profile full` to `init` or `mcp-auto` for the complete catalog. Profiles control tool discovery. Permissions come from server mode and access policy.

## Antigravity plugin

The [Zhibian Guard plugin](plugins/zhibian-guard/README.md) in this repository bundles a persistent rule, the `zhibian-workflow` skill and an MCP configuration. Its `npx -y` command downloads and runs the pinned GitHub release without prompting. Review the URL before enabling it. Keep only one server named `zhibian`.

```json
{
  "mcpServers": {
    "zhibian": {
      "command": "npx",
      "args": ["-y", "https://github.com/qize-auto/zhibian-mcp/releases/download/v1.3.0/zhibian-mcp-1.3.0.tgz", "mcp-auto", "--identity", "agent"]
    }
  }
}
```

## What stays on your machine

Inspection works without registration. Explicit enrollment stores eligible file contents, Git versions and review evidence outside the project, typically under `~/.zhibian/local/<repo>-<hash8>`. Treat the database, backups and exported reports as project data. Your MCP client controls what it sends to its model provider.

Static analysis can miss dynamic imports, reflection, messaging and database changes. A local review result only covers the recorded scope. Check build, deployment and recovery evidence separately.

## Development

```sh
npm test
npm pack ./zhibian --dry-run
agy plugin validate plugins/zhibian-guard --strict
```

The last command requires the Antigravity CLI. Use `./zhibian` as the pack target to select the CLI instead of the root workspace. Both manifests set `private: true` to prevent accidental registry publication. The GitHub archive is public and MIT-licensed.

[Changelog](CHANGELOG.md) · [CLI reference](zhibian/README.md) · [External evidence](zhibian/ATTESTATIONS.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE)
