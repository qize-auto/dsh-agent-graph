# Zhibian Guard

Check the impact of a change before editing, then compare the plan with the files that actually changed. The plugin adds one persistent rule, an on-demand review skill and a local MCP server to Antigravity.

## Before enabling the plugin

Install Node.js 24.15.0 or newer, npm and npx. Git enables change analysis. Python 3 enables Python AST parsing.

The [MCP configuration](mcp_config.json) runs the archive from the [official GitHub release](https://github.com/qize-auto/zhibian-mcp/releases/tag/v1.3.0). Review the URL before enabling the plugin. `npx -y` downloads and executes code without prompting.

```sh
npx -y https://github.com/qize-auto/zhibian-mcp/releases/download/v1.3.0/zhibian-mcp-1.3.0.tgz mcp-auto --identity agent
```

To check the release separately, replace `mcp-auto --identity agent` with `doctor`. To use a local checkout, follow the [source setup](https://github.com/qize-auto/zhibian-mcp#run-from-source) and [connect your editor](https://github.com/qize-auto/zhibian-mcp#connect-your-editor). To validate the plugin from the repository root, run `agy plugin validate plugins/zhibian-guard --strict`.

## First review

1. Use the `plugins/zhibian-guard` directory from the GitHub repository with a compatible client, or copy its MCP configuration into your editor. Keep only one server named `zhibian`. Copying only the server configuration does not install the rule or skill.
2. Open your project and ask, “Confirm the workspace root and show the limits of the current analysis. Keep the review read-only.”
3. Check the root returned by `zhibian_open`. In a multi-root workspace, select a project explicitly. Repeat after switching workspaces.

The default **lite** profile provides 11 core tools. For advanced audits or handoffs, use a single server configured with `--profile full`. The [agent guide](https://github.com/qize-auto/zhibian-mcp/blob/main/zhibian/AGENT-GUIDE.md) lists all 27 tools.

Enrolling a project can retain source files and Git snapshots outside the repository. Disabling the plugin leaves existing records in place.

[Source](https://github.com/qize-auto/zhibian-mcp) · [MIT license](LICENSE)
