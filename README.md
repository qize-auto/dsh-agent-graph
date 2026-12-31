# 知变 1.3 MCP (`zhibian-mcp`)

面向 AI 编码 Agent（Claude Code、Cursor、Codex、Antigravity、Windsurf 等）与开发者的**本地项目 AST 符号级影响分析、全栈跨端路由/契约追踪、跨 Agent 状态交接与可验证恢复 MCP 服务**。

- **零侵入接入**：目标工程无需安装任何依赖，状态库严格隔离在工程之外（`~/.zhibian/local/<repo>-<hash8>`）。
- **跨语言精准影响面**：支持 TypeScript/JavaScript/Vue/Svelte、Python（FastAPI/Flask/pytest）、Go（Gin/Echo/Chi/Go 1.22 `net/http`）、Java（Spring Boot）、Rust、C#、C++、Ruby、PHP、Shell/PowerShell；自动推断跨端 DTO 契约与参数化 HTTP 路由，Hub 剪枝去噪 80%+。
- **防失误硬门禁与恢复**：并发写锁防冲突（追加型日志可共享）、未登记修改与陈旧依据硬拦截、四类运行时盲区显式披露、离线交互式 HTML 审计与 ROI 看板。
- **单对话框严格绑定单项目**：`mcp-auto` 原生支持 MCP `roots/list` 动态绑定当前工作区 + 就近项目边界识别，避免父目录 `.git` 吞并兄弟项目或跨对话框串仓。

## 环境要求

- **Node.js `>= 24.15.0`**（内置 `node:sqlite`，写入模式要求 SQLite `>= 3.51.3`）
- **Python 3**（用于 Python 静态 AST 解析）
- **Git**（用于工作区/暂存区/HEAD 分层清点与 `diff-impact`）

## 快速开始（macOS / Linux / Windows 通用）

```bash
# 1. 安装锁定依赖
npm ci --prefix zhibian --ignore-scripts

# 2. 环境自检与全量回归测试（200+ 项）
node zhibian/cli.mjs doctor
npm test

# 3. 零配置预览当前 Git 改动影响面（纯只读，不写状态库）
node zhibian/cli.mjs diff-impact --root .
node zhibian/cli.mjs diff-impact --root . --base main

# 4. 生成通用 MCP 客户端配置（可选 --register 加入多工程白名单）
node zhibian/cli.mjs init --root . --identity dev
```

## 安装与插件市场

**1.3.0 待发布。** 当前可从源码运行。发布者确认 npm 包归属并发布后，再启用依赖该包的市场插件。不要在包来源未确认时运行自动安装命令。

### Antigravity 插件

[知变复核与审计](plugins/zhibian-guard/README.md) 是独立插件。上架后在插件市场搜索 `zhibian-guard`，安装并启用。宿主读取 `rules/AGENTS.md`，按需加载 `zhibian-workflow`，并通过 `mcp_config.json` 启动 MCP。需要 Node.js >= 24.15.0、npm 和 npx。若已手动注册同名服务，请只启用一个入口。

首次请求“只读核对当前工程和解析缺口”，确认 `zhibian_open` 返回预期根目录。登记后外置库会保存授权文件和版本。切换工作区后重新核对，多个根目录时按目标明确选择 `project_key`。

从仓库根目录检查插件和 npm 包（检查不安装插件）：

```bash
agy plugin validate plugins/zhibian-guard --strict
npm pack ./zhibian --dry-run
```

市场提交时以 `plugins/zhibian-guard` 为插件根目录，保留其子目录结构。npm 分发目标为 `zhibian` 子包，仓库根包保持私有。部分 npm 版本执行 `npm pack --dry-run --prefix zhibian` 时仍选择当前目录，务必核对输出名为 `zhibian-mcp`。

### 其他 MCP 客户端

从源码接入时，在仓库根目录执行 `node zhibian/cli.mjs init --root . --identity agent`，按输出选择 `mcp-auto` 配置。客户端提供 `roots/list` 时可动态绑定工作区，否则需确保启动目录或工程清单正确。

npm 发布后可用 `npx -y zhibian-mcp doctor` 自检。支持 JSON 的客户端可复用以下配置。使用 TOML 的客户端可填写相同命令和参数。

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

多仓库显式白名单模式（严格要求每次调用携带 `project_key`）：

```bash
node zhibian/cli.mjs init --root ../repo-a --register --key repo-a
node zhibian/cli.mjs init --root ../repo-b --register --key repo-b
node zhibian/cli.mjs projects
```

## 核心文档

- [完整使用说明与 CLI 速查](zhibian/README.md)
- [Agent 调用与交接协议（27 工具）](zhibian/AGENT-GUIDE.md)
- [权限、存储、备份恢复与排错](zhibian/OPERATIONS.md)
- [外部证明与范围判定](zhibian/ATTESTATIONS.md)
- [安全策略与漏洞披露](SECURITY.md) · [贡献指南](CONTRIBUTING.md) · [更新日志](CHANGELOG.md)
