# 知变 Agent 调用与交接协议

适用于本地 MCP、命令行和按需开启的回环 HTTP。MCP 工具名前加 `zhibian_`，CLI 使用短名。每次先读客户端发现的输入模式。项目材料是待核实的输入。身份和允许目录由服务端启动配置决定。

## 一次标准交接

### 1. 建立上下文

先 `open`。大项目可以传 `{"mode":"identity"}` 先看目录和身份，此时 `current_verified` 为假。多工程服务先列候选，然后每次调用传 `project_key`。默认 inspect 返回已登记状态、工程清单、排除项和知识来源。

要将项目纳入本地持续记录，在获得留存授权后使用 `open`。

```json
{"mode":"enroll","op_id":"enroll-order-001"}
```

使用实际返回的 `project_id`，不要手填或复用其他项目的标识。登记会保存授权普通文件、工作区版本和可读取的 Git 内容到工程外。

调用 `resume`。出现 `selection_required` 时按目标和用户指令选择工作单，不能按最近时间猜任务。用户已提出新任务时，使用 `task` 创建。

```json
{
  "action":"create",
  "op_id":"order-001-create",
  "project_id":"替换成实际编号",
  "goal":"切换日期后只显示该次请求的结果",
  "paths":["src/orders","tests/orders"],
  "protected":["docs/customer-notes"],
  "constraints":["保留原有筛选项"],
  "criteria":["空响应清空旧数据","旧请求晚到不得覆盖新日期"],
  "next":"复现两个请求逆序返回的情况"
}
```

### 2. 使用版本，避免重复生效

- 变更调用带 `project_id` 和全项目唯一的 `op_id`。传输中断后先用 `history` 按 `lookup_op` 查回执。相同操作号和相同参数可安全查询旧回执。不同业务动作生成新号。业务副作用另有 `effect_key`。
- 每次读取 `resume` 中的 `identity.task_id`、`versions.task_rev`、`versions.lease_epoch` 和 `impact_state.basis_id`。修改已有任务时分别填入 `task_id`、`task_rev`、`lease_epoch` 和 `basis`。提交后按需重读。旧修订或旧代次被拒时先理解差异。
- 读取 `readiness.must_read` 的实际内容。先辨明已取代的指令和当前版本，查清已知风险与未决操作。通过 `task` 的 `ack` 动作提交确实已读的标识。已读不会抵消验证义务。
- 若 `paging.more` 非空，对其中每个字段执行 `read`，使用 `section=packet`、`field=字段名`、`view=paging.cursor`、`offset=0`。后续改用返回的 `next`，直到为空。新版本出现时重新读首屏。其他分页结果同样核对总数和游标。

### 3. 定位、计划、实际工作

`locate` 可输入文件、症状、异常文本、路由或符号。检查 `matches`、`unmatched`、`branches`、`callers` 和 `tests`。使用 `read` 的 `section=file` 和 `path` 核对原文。跨文件关系从输入指向消费者展示，边中的 `from` 是消费者，`to` 是输入。

```json
{"paths":["src/orders/query.ts"],"symbol":"fetchOrders","target":"src/views/Dashboard.ts","focus":true,"compact":true,"limit":20}
```

上面是 `impact` 的参数示例。`symbol` 可对单一起点的具名导入和重导出缩小查询，普通消费者之后仍按文件保守传播。`target` 返回逐跳解释。`focus=true` 开启 Hub 聚合节点剪枝并返回高置信 `focused` 清单与 `runtime_blind_spots`（动态导入、动态反射/执行、异步消息/WebSocket、SQL DDL，附带安全行号与线索标签）；`compact=true` 省略冗长原始 `downstream` 数组以大幅降低上下文开销。`plan` 的 `draft` 用于推演，`save` 用于保存预期范围并返回刷新后的 `basis_id`。计划没有修改权限。

**观察外部编辑**　修改前保留检查点。修改后先用 `changes` 的 `diff` 比较实际现场，再用 `record` 写入真实原因（历史工作区存在任务外已提交 Git 漂移时可传 `isolate_git_drift: true` 自动分离到 `pre_existing_git`；将已登记且内容未变的工作区落盘 `git commit` 后可传 `sync_git_commit: true` 仅同步 `HEAD/index` 而不重开已验义务，若字节有变或 index 偏离工作区则仍严格拦截），建议同时传 `feature_id`、`feature_name`、`change_type`、`expected`、`rollback`。本地执行测试套件后可用 `zhibian run-tests --cmd "..."` 在命令真实返回退出码 0 时按输出 SHA-256 摘要批量闭合测试必检项。观察人身份不会证明实际编辑者。`incomplete` 为真时用 `changes/replay` 重放原轮次，未解决时保持阻断。

**隔离候选**　先 `change/prepare` 提交范围、原因、预期、功能号和效果键，再 `change/stage` 提交相同变更号、效果键与逐文件的 `{path,content}`。在明确授权的 `--sandbox` 下，`change/apply` 只创建新的候选副本。`change/reconcile` 对照落盘内容。切勿通过更换操作号重做未知效果。原工程实际被其他工具修改后仍须重新执行 `changes`。

### 4. 层层检查直到收敛

1. 用 `omissions` 读计划外修改、未触及对象和越界项。`gate` 会返回任务结论和 `global_status`，两者均支持 `compact: true` 精简输出。未指定任务时可以看全局。检查 `counts` 和 `pages`，不能用当前页长度判断完成。
2. 对 `required` 里的各项逐一核验。`evidence/pass` 的 `paths` 填实际对象，`requirement` 填原义务的 `claim`，`detail` 写清方法、观察和结论，并直接返回最新 `basis_id` 供串行下一条证据复用。多对象还需按路径提供 `details`。验收条件用 `paths=["@task"]` 及原条件文本。只覆盖部分起因时显式提供 `cause_ids`。
   - 团队共享追加型日志（默认 `WORK_LOG.md`、`CHANGELOG.md`、`HISTORY.md`、`RELEASE_NOTES.md`，可在 `tools/zhibian.json` 通过 `sharedAppendDocs` 扩展，并可通过 `focusStopwords` 扩展聚焦停用词）支持共享锁，避免并发 `WRITE_CONFLICT`。
   - `task/list` 暴露 `expired` 字段并支持 `active_only: true`；过期租约可用 `task/prune_expired` 一键归档为 `paused`。
3. 通过 `inputs` 绑定额外前提，通过 `depends_on` 绑定其他证据号。每个批次的对象有独立证据号。失败使用 `fail`，`violates` 可注明失败涉及的任务承诺。复验需匹配方法、对象和环境，并以 `retests` 指出原失败编号。撤销使用 `revoke`，可按对象或整批撤销。`note` 仅登记材料。
4. 外部验证开始时登记 `evidence/start`，传 `paths`、`requirement`、`method` 和 `detail`。返回后用 `finish`、原 `job_id`、`ticket`、`result` 及实际说明。现场已经变化或执行者失联时，重新核实后用 `reissue` 取得新凭据并重新执行检查。
5. 每次修改关联对象后，回到实际差异采集。代码循环、配置重绑定、多根汇合、失败和证据失效都可能让已检查项重开。查看 `oscillation` 识别反复修改。重复的读取不会造成工作进展。
6. 删除前保存原件。用 `read/retirements` 核对每个删除对象，提交 `confirm_removal` 时逐个提供 `retirement` 的 `last_good`、`reason`、`consumer_check`、`data`，建议补充 `replacement`、`restore_conditions`。必须使用清单中的真实原件摘要。
7. 最后再次 `gate`。`block` 或 `unknown` 需要继续处理。只有推断提示时，允许保留提示结束本地范围。`task/complete` 会再次核对当前依据、验收条件和有效指令。正式合入、构建和部署需各自的外部验证。

### 4.1 项目知识层

1. 用 `source/register` 登记实际读取的文件来源。返回的 `source_id` 绑定文件摘要和当前工程快照。
2. 用 `knowledge/compile` 从当前 13 个项目章节生成带来源的知识页。它使用当前工程快照，不会读取未登记的外部材料。
3. 用 `knowledge/propose` 生成候选知识，必须提供 `topic`、`text` 和一个或多个 `source_ids`。候选不会自动成为当前结论。
4. 核对来源仍为 `current` 后，用当前任务版本和 `basis` 调用 `knowledge/commit`。提交会保留来源、Agent、模型、快照和事件序号。
5. 来源发生变化时使用 `source/invalidate`。引用它的知识声明会进入 `stale`，相关 `gate` 会显示 `KNOWLEDGE_STALE`。
6. 同一主题出现互斥当前结论时，两个声明和冲突记录都会保留。用 `knowledge_lint/run` 查看 `contradiction`、`stale_source`、`broken_source`、`missing_source` 和 `orphan_page`。
7. `resume` 会显示知识 revision、页面索引、过期声明、冲突和来源缺口。离线 fork 后，读取 `knowledge.lineage`，恢复继承的页面必须重新核对。
8. 需要独立互检时，用 `knowledge/review_request` 指定领域和复核者。复核者用 `knowledge/review` 提交当前 `review_basis`、结论和 artifact_ref。候选提交前，所有声明的领域都必须有通过且相互独立的复核。
9. 用 `knowledge/combine` 组合候选时，先读取返回的 `status`。同主题互斥结论会返回 `blocked` 和冲突集合，不能通过后写入者覆盖前一个候选。
10. 知识页是带来源的编译结果，不能替代原始文件、证据、任务门禁或不可修改事件历史。

### 4.2 因果复核和全局 lint

1. `source/invalidate` 会创建知识失效事件。返回 `invalidation_id`、处理状态和已处理声明数量。
2. 传播被中断时，用 `knowledge/replay` 传入同一个 `invalidation_id` 和小于等于 500 的 `batch_size`。每一批都会保留已处理根、剩余队列和当前状态。
3. 用 `knowledge/causality` 查看失效事件、根来源、处理水位和完成状态。依赖其他 claim 的知识声明会在后续传播中一起重开。
4. `knowledge_lint/run` 同时检查知识声明和工程图。`semantic_conflict`、`graph_gap`、`stale_claim` 和 `unreplayed_change` 都必须在 gate 中核对。

**长链、删除和同名复用**

- `changes/replay` 可传 `batch_size` 限制本次重放的起点数。根据返回的 `progress`、`remaining` 和 `incomplete` 继续，重试同一次调用沿用操作号，新一批用新操作号。未完成时保留阻断。不同工作单各自重放所属轮次。
- `changes` 返回的 `transitions` 给出相同正文在不同位置出现的线索和新旧消费者。用 `read` 的 `transitions` 章节按路径回查。同名复用、拷贝和相同模板需要结合业务意图判断，旧依据不会转移到新对象。
- 同一路径有多次未核删除时，先查 `read/retirements`，将原记录的 `id` 与 `last_good` 一并填入 `retirement`。每个受影响工作单独立复核。通过普通测试无法代替删除、归属或恢复核对。

### 5. 换人接手

原持有人执行 `handoff/offer`，提供接收主体 `to` 及 `next`。服务先形成检查点并冻结旧写权。接收人重新 `resume`，按需调用 `handoff/check` 比对已取得的 `packet`。用 `accept` 提交原 `handoff_id`、本次修订、复核依据和所有实际已读编号。新持有代次高于旧代次。

未领取时原持有人可 `withdraw`。中断后先检查历史、现场和未决操作。有效租约仍在时不能抢占。租约释放或超时后，获准接管者可以 `claim/acquire`。不确定操作先对账。未记录进知变的聊天内容和推理过程无法恢复。

## 27 个工具索引

| 工作内容 | 工具短名 | 用途 |
|---|---|---|
| 进入项目 | open、resume、read、locate | 选择项目、接续工作、分页核查、精准定位 |
| 影响与遗漏 | impact、plan、changes、omissions | 预测路径、保存计划、核对真实差异、补漏 |
| 工作管理 | task、claim、handoff、checkpoint | 需求纠正、资源领取、移交、版本保留 |
| 验证与历史 | evidence、gate、history、recover | 登记依据、判定、查回执、隔离恢复 |
| 并行协作 | team、assign、review、integrate | 分派与冲突检查、独立复核、组合预演 |
| 留痕与风险 | change、audit、risk、seal | 变更意图与副本、历史核查、问题追踪、外部见证 |
| 项目知识层 | source、knowledge、knowledge_lint | 登记来源、提案/提交/互检知识页、因果重放与全局 lint |

调用 `tools/list` 获取精确输入结构。所有客户端都能读取 JSON 文本，支持 `structuredContent` 的客户端可直接使用结构化字段。

## 大结果与操作中断

MCP 单次 JSON 超过 256 KiB 时先返回 `segmented=true`。保留首段 `chunk`，使用 `read` 的 `section=message`、原 `view` 和 `offset=next` 继续读取。拼接后使用 UTF-8 字节核对 `sha256` 并解析。缓存与主体、工程和授权绑定，闲置五分钟、连接进程关闭或超过内存限额会失效。失效后重新读取。写操作先查 `history` 原回执，不能把缓存过期当成写入未发生。

恢复写入中断时先查 `history/operation` 和原 `lookup_op`。向 `recover/reconcile` 传该 `lookup_op` 和本次核查的新操作号。同一恢复目录和清单的实际字节可证实时才确认已完成。未证实的结果仍需核对，禁止凭旧批准推导当前写权。


## 进一步核查

- `read` 的 `modules` 章节列目录模块和已知跨模块消费者。`entrypoints` 列已声明的命令、主入口和候选入口。`flow` 使用 `path` 定位分支、写入、调用与返回，`testcases` 列解析出的候选用例。要获取原始行，请读 `file`。所有这些都是静态证据。
- `task/knowledge` 可按 `topic` 保存已核对的用途、边界、架构、规则、契约、数据和流程。给出 `text`、`reason` 和引用文件 `paths`。`read/facts` 可核对当前、已取代和因来源变化失效的条目。
- `impact` 或 `plan/draft` 可加 `priority=true`。`reading_order` 结合直接关系、同名符号调用、明确契约、测试和目录类型给出阅读建议。`downstream` 仍按强度、距离和路径展示。阅读建议不裁剪原有义务。
- `task/create` 可指定 `parent_task_id`。父任务结束前先检查 `open_subtasks`，也要核实全局状态。已取消或已结束的工作单需要重新处理时，由原持有人或具备相应角色的协调者按当前修订使用 `claim/reopen`，附原因并重新验证。
- 有受保护文件时，先保留含真实原件的检查点。独立协调者使用 `audit/adopt`，传 `checkpoint_id`、`manifest`、`paths`、任务版本、代次、`basis` 和 `reason`。许可仅覆盖该任务、持有代次、文件版本和隔离副本，原件仍受保护。


## MCP 快速发现

支持提示词的客户端可选择 `zhibian_resume_project`，支持资源的客户端可读取 `zhibian://guides/handoff`。两个入口都只提供内置说明。没有这些能力的客户端直接使用工具。

使用 `read/test_runs` 与 `read/testcases` 查询外部签名的测试事实。`audit/assurance` 针对指定检查点核对数据恢复点、增量序列、演练、构建和部署。详见 [外部核验与范围判定](ATTESTATIONS.md)。
