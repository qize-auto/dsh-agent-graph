# Zhibian MCP

Trace a code change across a repository, identify affected tests and leave a verifiable handoff for the next developer or coding agent. Zhibian runs locally and keeps its state outside your source tree.

## Install and check the environment

Use Node.js 24.15.0 or newer. Writes require SQLite 3.51.3 or newer. Git enables version comparisons and Python 3 enables Python AST analysis.

From the [source repository](https://github.com/qize-auto/zhibian-mcp), run the following commands at the repository root.

```sh
npm ci --prefix zhibian --ignore-scripts
node zhibian/cli.mjs doctor
node zhibian/cli.mjs demo
npm test
```

The demo uses two agents and a temporary project. It follows a change through six layers of consumers and checks a restored copy. A Windows portable build, when available, includes its own runtimes. Open `Start.cmd` and select **1** for diagnostics, **2** for the demo, **3** for client configuration or **4** for an offline report.

After the official npm release, run `npx -y zhibian-mcp@1.3.0 doctor` or install with `npm install -g zhibian-mcp@1.3.0`. The installed executable is `zhibian`. In the examples below, replace `zhibian` with `node zhibian/cli.mjs` when running from source or `.\zhibian.cmd` in the Windows portable directory.

## Connect an agent

```sh
zhibian init --root ../my-app --identity editor
zhibian tools --profile lite
zhibian tools --profile full
```

Use the JSON or TOML under `client_configs`. The generated `mcp-auto` configuration follows client workspace roots and defaults to 11 tools. Add `--profile full` for all 27. The fixed-root `mcp` command defaults to full. The number in `doctor` describes the available catalog. Use the client’s `tools/list` to see what it can call.

For read-only access to one project, run `zhibian config --root ../my-app --identity reviewer --mode inspect`. Generated paths are absolute. Regenerate the configuration after moving the installation or project.

Ask the agent to call `zhibian_open` and verify the root before reading project data. If multiple projects appear, pass the selected project's `key` as `project_key` on every request. The editor's display name may differ. If you receive `UNKNOWN_PROJECT`, retry with the correct key from `error.detail.available_projects`.

Without client roots, check the process working directory, environment overrides and registry. Run `zhibian_resume` before continuing registered work.

## Common commands

```sh
zhibian inspect ../my-app
zhibian diff-impact --root ../my-app --base origin/main
zhibian status --root ../my-app
zhibian report --root ../my-app --out ../handoff.html
zhibian init --root ../my-app --register --key app
zhibian projects
```

- **Change impact.** Follow imports, HTTP routes and data contracts. Check the full graph when a focused view hides high-degree modules. Inferred matches can miss runtime behavior.
- **Offline reports.** Use a new HTML path outside the project and state directory. Reports include local paths, task details and review history. Treat them as confidential.
- **Registered projects.** Registration in the project list and enrollment in the evidence store are separate operations. Explicit enrollment retains eligible files and Git contents. New local stores normally use `~/.zhibian/local/<repo>-<hash8>`. Matching legacy stores can be reused.
- **Test receipts.** With a registered task and an active lease, run `zhibian run-tests --root ../my-app --task TASK_ID --identity editor --cmd "npm test"`. The command runs in the target project. Review the command first. The runner records successful matches from output, arguments or package scripts and includes an output digest. Check unmatched files separately.

## What to verify before resuming

Use distinct client identities. Display names identify activity on a trusted machine. Use individual credentials when access control or independent review matters. After a handoff, verify the effective instructions, unresolved effects, lease and current snapshot. An operation receipt alone cannot establish that a release is safe.

The current store uses format 3. Read [migration and recovery](OPERATIONS.md#upgrade-and-recovery) before writing to an older project.

[Agent workflow](AGENT-GUIDE.md) · [Operations](OPERATIONS.md) · [External evidence](ATTESTATIONS.md) · [Antigravity plugin](https://github.com/qize-auto/zhibian-mcp/tree/main/plugins/zhibian-guard) · [MIT license](LICENSE)
