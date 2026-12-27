# 知变 · 离线变更复核

本工具用于改动前列出依赖，改动后确认已检查哪些文件。它只读取目标工程，所有状态都放在工程之外。无需启动 DSH，无需安装依赖，也不会执行目标项目的测试、构建、网络请求或 Git 操作。由使用者选择并运行真实检查。

## 首次使用

在本仓库根目录打开 PowerShell。将路径改为待检查工程和独立的状态目录。状态目录应尚未创建，其父目录应已存在。建议使用 Node 22 或 24。

```powershell
$root = 'C:\work\example'
$state = 'C:\work\example-review-01'
node scripts/review.mjs init --root $root --state $state
node scripts/review.mjs plan --root $root --state $state --path server/prices.py
```

已有接口清单时，在首次 init 加上 `--contracts C:\work\contracts.json`。文件是 UTF-8 JSON，路径相对于工程根目录，分隔符为正斜杠。下例中客户端依赖服务端，服务端变化会触发客户端复核。

```json
{
  "schemaVersion": 1,
  "edges": [
    {
      "from": "client/api.ts",
      "to": "server/prices.py",
      "reason": "客户端读取 GET /prices 的价格和计价单位"
    }
  ]
}
```

先核对接口及方向。清单只登记依赖，字段含义和数值必须另做断言。init 会固定清单内容。后续文件被修改、缺失或端点无法索引时，工具会报错。确需变更清单时，保留旧状态并在新目录创建基线。先处理旧基线中仍未解决的变更，防止丢失待办。

### 项目运行目录

如果应用运行时会改写顶层数据目录，可显式配置第二版清单。接口依赖仍填写在 `edges`。下例只排除工程根下的 `data` 目录，`src/data` 保留在扫描范围内。

```json
{ "schemaVersion": 2, "excludeRootDirs": ["data"], "edges": [] }
```

目录名按字面匹配，不接受路径或通配符。Windows 忽略大小写。额外排除项在索引前生效，列在控制台及 JSON 的 `excludeRootDirs` 字段中。排除目录的变动不会触发复核，其中的文件也不能充当契约端点。只为明确分离的运行数据使用此选项。已固定的清单若发生变化，先核对旧待办和新范围，保留原有证据，使用新状态目录重新建基线。仅含依赖的第一版清单仍受支持。

## 修改后

```powershell
node scripts/review.mjs check --root $root --state $state
$report = node scripts/review.mjs check --root $root --state $state --json | ConvertFrom-Json
$report.required | Format-Table path, via, provenance, distance, reason
$report.tests
$report.hints
```

- 新增文件尚未确认时，`gate` 为 `block`。后续弱关联不解除首次复核要求。plan 显示当前门禁，但其清单只预测指定路径。交付以最后一次 check 为准。
- `required` 在 plan 下表示预测的确定依赖，在 check 下表示本轮未完成的确定项及未验收新增文件。路径越短越靠前，`via` 表示直接原因。必要时从该原因继续回溯。
- `tests` 是建议阅读或执行的测试文件。静态导入无法证明具体用例覆盖。先确认测试环境可隔离数据、外部接口和凭据。
- `hints` 是包含弱证据的线索。纯粹的文件名提及、同名测试及共同提交记录默认只作提示。
- `changed`、`added`、`removed` 始终相对首次版本锁。已经复核的变更仍在差异清单中。删除项要确认是否确实应该移除，并检查消费者。工具不会要求对不存在的文件本身签认。
- 控制台每组最多显示前 15 项。机器判定请读取完整的 `--json`。查看 `gate` 和 `counts` 区分历史未验证项与当前阻断项。

只在核实过指定文件之后确认。下面的文件名、复核人和测试依据均为示例。一次可传多项 `--path`。禁止把整份计划直接批量确认为通过。

```powershell
node scripts/review.mjs accept --root $root --state $state --revision $report.revision --actor reviewer --note '已检查价格单位和空值，记录见 tests-132.txt' --path server/prices.py
node scripts/review.mjs check --root $root --state $state
```

每次提交确认都会变更修订号。如果失败或还有其他待办，重新读取 check。旧修订号无法批准新结果。确认记录会写入项目状态中的 `evidence.jsonl`，同时记录文件哈希、复核人、批次及对应修订号。每次成功执行的命令在状态目录的 `review.jsonl` 追加结果。传入的说明中不要包含凭证或敏感数据。

| 退出码 | 含义 |
|---|---|
| 0 | 命令成功。plan 只作预测。check 或 accept 没有本轮硬性待办，仍可能有 warn |
| 1 | 存在阻断项。accept 可能已成功确认部分文件，查看 accepted 与剩余 required |
| 2 | 输入、基线、修订号或覆盖范围无效。先修复原因再继续 |

init 默认保留所有历史文件的未验证状态。历史待办没有被自动消除。若交付标准要求全量确认，还必须核对 `gate === 'pass'`。默认索引预算为 900 个文件、每个文本文件 256 KiB、总计 32 MiB、两万条自动生成的边。超限时选择边界明确的小工程，或在 Host 中明确调整预算后重建并检查跨边界契约。忽略目录、未识别文件类型、动态导入和运行期协议仍需要人工补充。

## 维护与撤回

此命令属于可选开发组件。其验收条件为跨进程保留待办、拒绝过期确认、缺失契约端点时停止，以及对照文件不被强制复核。若出现误签认或证据与文件不一致，停止 accept、保存整个外置目录和输入副本，运行 `node scripts/check.mjs --full` 复现。可直接停用命令，保留记录。回退工程代码时，同时换回相匹配的状态备份。切勿用新程序生成的图覆盖旧版数据。

Host 客户端与插件应成对更新。先备份项目数据目录，再用独立 dataDir 测试。Host 的 `agent_graph_verify` 需要 `agent_graph_gate` 或 `agent_graph_status` 返回的 revision，Web 确认使用 overview 的 revision。测试命令会执行项目脚本，仅适用于可信工程。套件成功只写一条套件证据，仍需逐项复核。
