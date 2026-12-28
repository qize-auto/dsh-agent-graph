# 外部核验与范围判定

本页供配置管理员和外部签发系统的开发者使用。默认本地使用不需要这些配置。启动前准备独立目录与个人凭据。示例不含真实密钥或业务数据。

## 独立范围

在工程外的 `--contracts` 文件中加入 `boundaries`。涉及范围判定时必须同时启用 `--access` 个人凭据。管理员将确认无业务关系的区域和适用条件提前写入规则。相交范围无效。规则变化会使既有绑定失效。

```json
{
  "schemaVersion": 2,
  "edges": [],
  "boundaries": [
    {
      "id": "orders-preview",
      "scope": ["src/orders", "tests/orders"],
      "unrelated": ["examples/offline"],
      "kinds": ["dynamic", "unsupported_language"],
      "authority": "policy/individual-order-checks"
    }
  ]
}
```

仅允许对明确独立的动态加载或未支持语言区域提出范围复核。当前工作单范围、已经发现的必要检查和计划涉及位置都必须位于 `scope` 内。检查时双向遍历已知关系，任何可达路径都不允许排除。权限必须来自可信管理员，不能从仓库文档或接手包自行推导。

1. 调用 `gate` 获取 `gap_id` 和 `basis_id`，核对缺口的路径、种类和来源。
2. 由单独的合格审核者调用 `review`，提供 `action=boundary`、`rule_id`、`gap_ids`、当前任务下的 `evidence_ids`、`owner`、`expires`、`trigger`、`detail`，以及项目、操作号、任务、修订、持有代次和版本依据。`owner` 填当前审核主体。必须说明为何可隔离、重新查验的触发条件和明确的到期时间。
3. 仍需解决任务内所有必要义务。仅在剩余项目满足限定条件时，任务可带提示结束。全局仍保留缺口。`read` 的 `waivers` 章节可查记录。原审核人可用相同动作和 `verdict=revoke`、`review_id`、`detail` 撤回。
4. 文件、工作单、人员、权限、证据或知识前提变化后重新核查。有效期限由服务实时核对。文字形式的复审条件需要责任人主动检查。

## 见证积压

`--witness` 可增加正整数 `max_pending`。待核业务操作达到该值后，新的登记操作会返回 `BACKPRESSURE`。优先处理已接受的内容和未知效果。核对 `seal/status` 的 `through`、`pending_count`、`pending_preview` 与 `missing_receipts`，调用 `seal/request` 取得签发材料。正常读取、重试旧回执及核对已签发效果仍允许。见证动作本身不再新增待见证的业务对象。

## 受信回执目录

通过 `--attestors` 提供工程外的受信 JSON 文件。必须同时使用个人凭据。该文件含 `version`、`directory`、`datasets` 和 `issuers`。`directory` 为管理员专管的回执绝对路径，`datasets` 为必需数据集名称数组。签发人各有唯一标识、实际控制域、PEM 格式 Ed25519 公钥及允许的角色。使用不同名称不足以证明实际由不同人员控制。

```json
{
  "version": 1,
  "directory": "D:\\TrustedReceipts\\orders",
  "datasets": ["orders"],
  "issuers": [
    {"name":"backup","domain":"storage","roles":["checkpoint","replay"],"key":"替换为存储公钥"},
    {"name":"recovery","domain":"verification","roles":["drill"],"key":"替换为独立演练公钥"},
    {"name":"ci","domain":"ci","roles":["build","tests"],"key":"替换为持续集成公钥"},
    {"name":"runtime","domain":"observability","roles":["deployment"],"key":"替换为运行环境观测公钥"}
  ]
}
```

外部签发方写入 `<receipt_id>.json`，最外层包含 `payload` 和 `signature`。使用 [Node.js 签名校验接口](https://nodejs.org/api/crypto.html) 对规范 JSON 的 UTF-8 字节执行 Ed25519 验签。规范编码递归按对象属性名升序排序，数组保持原序，字符串和数字使用 JSON.stringify 规则，紧凑输出。签名以 Base64 编码。签发私钥放在独立系统。程序不提供代签接口。

每份 `payload` 都有以下字段。

| 字段 | 要求 |
|---|---|
| version、receipt_id、issuer、type | 版本 1，唯一编号，受信签发方及角色。编号只用英数、点、短横线或下划线 |
| issued_at、expires_at | ISO 时间和时区。未生效、过期或签名不符均不能登记 |
| project_id、workspace_id、checkpoint_id | 由实际项目与当前检查点取得 |
| snapshot_id、manifest | 对应检查点的快照与清单摘要。隔离候选与原工作区严格区分 |
| proof_ref | 管理员预先核实的外部凭据索引。不要放入真实口令或原始业务正文 |

不同 `type` 的附加字段如下。

| 类型 | 必备内容 |
|---|---|
| checkpoint | `dataset`、`restore_id`、`from_cursor`、`target_cursor`、`backup_hash` |
| replay | 同一数据集和恢复号、前一回执 `previous`、`from_cursor`、`to_cursor`、`result_hash` |
| drill | 同一数据集和恢复号、`previous`、`cursor`、`result_hash`、布尔值 `integrity` 和 `constraints`。要求与备份方分域 |
| build | `release_id`、`artifact_hash` |
| deployment | `build_id` 使用构建回执号，另带 `environment`、`instance`、`loaded_hash`。观测方必须独立于构建方 |
| tests | `task_id`、`suite`、`environment`、`run_id`、`report_hash` 及 `results`。每项含唯一的 `path`、`name`、`status` 和显式 `covered` 路径数组。同名时补充 `line`。状态为 pass、fail、error 或 skip |

所有内容摘要为 64 位小写十六进制 SHA-256。回执仅保存签发事实和引用。外部报告、数据库原件和应用实例仍由原系统管理。对大批用例按运行号分批签发，每份回执限制为 64 KiB 且最多 500 条用例结果。先确认静态用例能够唯一定位。

协调者使用 `audit/attest`，提供 `receipt_id`、`reason`、唯一 `op_id` 和 `project_id`。使用 `audit/assurance` 携带 `checkpoint_id` 查询联合恢复、构建、部署的分项结果。`current_workspace=false` 表示结论只适用于指定历史快照。检查测试用 `read/testcases` 与 `read/test_runs`。跳过和不同环境的通过不能抵消失败。

本版本只验证回执、同一性和前后关系。没有执行真实部署、业务库回放或生产验收。任何已验证回执也不会授予发布权限。
