# 知变复核与审计

适用于 Antigravity。需要 Node.js >= 24.15.0、npm 和 npx。Git 用于差异检查，Python 3 用于 Python AST 分析。

**启用前**请核实 npm 上的 `zhibian-mcp` 来自本项目且已正式发布。插件使用 `npx -y`，首次启动可能联网下载并运行该包。已有同名 MCP 服务时只保留一个入口。开发阶段可用 `agy plugin validate . --strict` 离线检查本目录。

安装并启用后，宿主读取 `rules/AGENTS.md` 常驻规则、按需加载 `zhibian-workflow`，并从 `mcp_config.json` 启动知变。无需配置固定工程路径。

首次可请求“只读核对当前工程和解析缺口”。检查 `zhibian_open` 返回的目录，多个根目录时明确选择工程。确认允许保存项目内容后再登记。外置状态可能含授权文件正文和 Git 版本。停用插件不会删除这些记录。

源码与许可见 [项目仓库](https://github.com/qize-auto/dsh-agent-graph) 和 [MIT 许可](LICENSE)。
