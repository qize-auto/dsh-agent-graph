# 知变 1.3 MCP (`zhibian-mcp`)

本地项目 AST 符号级影响分析、跨语言路由契约、跨 Agent 状态交接与可验证恢复 MCP 服务（已移除旧版 0.1 DSH 插件与 `scripts/review.mjs` 快照脚本，仅保留完整版 `zhibian/` MCP 核心）。

## 快速运行与自检

```powershell
npm.cmd ci --prefix zhibian --ignore-scripts
node zhibian/cli.mjs doctor
node zhibian/cli.mjs demo
npm.cmd test
```

## 核心文档

- [完整说明](zhibian/README.md)
- [Agent 调用与交接协议（27 工具）](zhibian/AGENT-GUIDE.md)
- [运行、权限、存储与恢复说明](zhibian/OPERATIONS.md)
- [外部证明与范围判定](zhibian/ATTESTATIONS.md)
