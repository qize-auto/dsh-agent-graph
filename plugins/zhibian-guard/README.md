# Zhibian Guard

Check the impact of a change before editing, then compare the plan with the files that actually changed. The plugin adds one persistent rule, an on-demand review skill and a local MCP server to Antigravity.

## Before enabling the plugin

Install Node.js 24.15.0 or newer, npm and npx. Git enables change analysis. Python 3 enables Python AST parsing.

The server runs `npx -y zhibian-mcp mcp-auto --identity agent`. This can download and execute a package without prompting. Verify the official npm release and publisher first. While publication is pending, follow the [source setup](https://github.com/qize-auto/dsh-agent-graph#connect-your-editor). To check this plugin directory without installing it, run `agy plugin validate . --strict`.

## First review

1. Once listed, install **Zhibian Guard** in Antigravity and enable it. Avoid duplicate servers named `zhibian`.
2. Open your project and ask, “Confirm the workspace root and show the limits of the current analysis. Keep the review read-only.”
3. Check the root returned by `zhibian_open`. In a multi-root workspace, select a project explicitly. Repeat after switching workspaces.

The default **lite** profile provides 11 core tools. For advanced audits or handoffs, use a single server configured with `--profile full`. The [agent guide](https://github.com/qize-auto/dsh-agent-graph/blob/main/zhibian/AGENT-GUIDE.md) lists all 27 tools.

Enrolling a project can retain source files and Git snapshots outside the repository. Disabling the plugin leaves existing records in place.

[Source](https://github.com/qize-auto/dsh-agent-graph) · [MIT license](LICENSE)
