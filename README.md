# Zhibian

Trace a code change from the **first edit** to the **tests that cover it**.

[![Cross-platform tests](https://github.com/qize-auto/dsh-agent-graph/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/qize-auto/dsh-agent-graph/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A524.15.0-28744B)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-MIT-315B85)](LICENSE)

Zhibian is a local code analysis server for developers and AI coding agents. It connects to your editor over the Model Context Protocol (MCP). You can also run it directly from a terminal.

Suppose you rename a field in a Python response model. Which TypeScript clients still read the old name? Which tests exercise those clients? Zhibian follows imports, HTTP routes and data contracts, then shows where static analysis runs out of evidence. If another agent takes over, it can pick up the review from the same snapshot.

[Quick start](#quick-start) · [Connect your editor](#connect-your-editor) · [Agent guide](zhibian/AGENT-GUIDE.md) · [Operations](zhibian/OPERATIONS.md) · [Changelog](CHANGELOG.md)

![An offline Zhibian report showing a sample code change, its dependencies and outstanding checks](docs/review.png)

*An isolated example with 29 checks still open. The review queue shows why the change is blocked.*

## Quick start

Use **Node.js 24.15.0 or newer** with npm. Install Git for change analysis and Python 3 for Python parsing. Writes require SQLite 3.51.3 or newer. The environment check reports the version bundled with Node.js.

```sh
git clone https://github.com/qize-auto/dsh-agent-graph.git
cd dsh-agent-graph
npm ci --prefix zhibian --ignore-scripts
npm run doctor
npm run demo
```

The demo uses a temporary project. One agent changes an input, a second agent checks six layers of dependent code, and the demo verifies that it can recover the original file in isolation.

### Review your own changes

Run these commands from the clone. Replace `../my-app` with the path to your repository.

```sh
node zhibian/cli.mjs diff-impact --root ../my-app
node zhibian/cli.mjs diff-impact --root ../my-app --base origin/main
```

The first command inspects local changes. The second compares against a Git reference in the target repository. Neither creates a project database.

| Start with | What to check |
| --- | --- |
| A changed function | Follow imports and calls to downstream consumers. |
| A route or schema | Check client requests, server handlers and inferred data contracts. |
| A long list of matches | Start with the focused results, then review high-degree modules and runtime blind spots. |
| An interrupted task | Resume the last checkpoint and inspect unresolved changes, tests and risks. |

## Connect your editor

```sh
node zhibian/cli.mjs init --root ../my-app --identity editor
```

Copy `client_configs.mcp_json` or `client_configs.codex_toml` into your client. The generated `mcp-auto` configuration follows the workspace supplied by the client. If the client does not advertise roots, verify its launch directory and project registry. For a fixed, read-only connection, use `node zhibian/cli.mjs config --root ../my-app --mode inspect --identity reader`.

Try this prompt first.

> Open this workspace in read-only mode. Confirm the project root, list the affected tests and explain which dependencies you could not resolve. Do not register the project or change files.

| Profile | Tools | Best for |
| --- | ---: | --- |
| `lite` | 11 | Everyday analysis, change tracking and verification. Default for `mcp-auto` and `init`. |
| `full` | 27 | Handoffs, reviews, recovery, knowledge management and audits. Default for `mcp`. |

Add `--profile full` to `init` or `mcp-auto` for the complete catalog. Profiles control tool discovery. Permissions come from server mode and access policy.

## Antigravity plugin

The [Zhibian Guard plugin](plugins/zhibian-guard/README.md) bundles a persistent rule, the `zhibian-workflow` skill and an MCP configuration. The plugin and npm package are prepared for release. **Use the source setup above until the official package is published and verified.** The plugin runs `npx -y`, which can download and execute code.

After publication, install **Zhibian Guard** from the marketplace and enable it. Keep only one server named `zhibian`. Other JSON-based clients can use the same configuration.

```json
{
  "mcpServers": {
    "zhibian": {
      "command": "npx",
      "args": ["-y", "zhibian-mcp", "mcp-auto", "--identity", "agent"]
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

The last command requires the Antigravity CLI. Check that npm identifies the package as `zhibian-mcp`. The repository root is a private workspace. Some npm versions still select it with `--prefix` alone.

[CLI reference](zhibian/README.md) · [External evidence](zhibian/ATTESTATIONS.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE)
