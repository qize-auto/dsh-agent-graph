# 知变运行、协作与恢复

## 运行边界

默认状态目录为用户主目录下的 `.zhibian/local/<目录摘要>`。`open` 默认只读，未登记的项目只在内存分析。显式登记后，工程外的 `zhibian.sqlite` 保存历史、证据和授权文件内容。运行中可能存在 WAL 和共享内存文件。使用 `backup` 复制在线状态库，勿只复制正在写入的单个主文件。

| 模式 | 可执行的动作 |
|---|---|
| `--mode inspect` | 只读盘点、查询、已有项目接手和报告 |
| `--mode local` | 另可显式登记、保存外置记录、协作和隔离试作 |
| `--strict` | 独立锁定前提未满足时拒绝严格审结和受限试作 |
| `--sandbox` | 为每个获准候选创建独立子目录，目录与工程、记录和恢复区分别隔离 |
| `--restore` | 指向一次性的新目录，仅用于恢复清单内的数据 |

使用 `config` 生成客户端启动参数。`config`、`mcp` 与 `call` 的根目录、状态库、契约、权限和见证策略必须一致。规则身份不一致会返回 `POLICY_DRIFT`。迁移前先核实旧绑定，备份并使用新状态目录。

以下 PowerShell 示例使用用户主目录下的独立示例目录。请按实际授权替换，确保备份、副本和密钥分别保存在符合要求的独立位置。

## 多个获准工程

将 `examples/projects.json` 中的示例路径换成管理员授权路径。相对路径按清单所在目录解析。清单放在工程和状态库之外。启动时使用 `--projects` 代替单工程的 `--root` 与 `--state`。

```powershell
.\zhibian.cmd config --projects "$HOME\Review\projects.json" --identity editor-a
```

同一 stdio 实例可以列出独立工程并显式路由。每个工程有自己的身份和状态。不同工程间需要独立核实接口。真实多仓统一工作树和在线双机切换仍需单独验证。

## 人员身份与权限

项目级权限适用于拥有受信宿主的部署。系统管理员应隔离各主体凭据、配置文件和状态目录。直接持有全库、可替换执行程序或修改所有授权文件的人员拥有更高权限。当前未提供单文件级保密授权。

以下示例在工程外空目录生成配置与各主体凭据文件。命令输出凭据路径。凭据内容应各自保管，不能粘贴进对话或变更记录。

```powershell
Get-Content -Raw -Encoding utf8 .\examples\roles.json | .\zhibian.cmd authority --stdin --out "$HOME\Review\keys"
.\zhibian.cmd config --root "$HOME\Work\Example" --state "$HOME\Review\state" --access "$HOME\Review\keys\authority.json" --credential "$HOME\Review\keys\principal-editor.token"
```

| 角色 | 可用职责 |
|---|---|
| reader | 读取获准项目资料 |
| coordinator | 首次登记、团队和分派、归属、更正、组合预演与隔离组装 |
| worker | 任务领取、进度、证据、交接、风险和候选 |
| reviewer | 对获准工作单或组合提交复核意见 |
| risk_reader | 读取受限问题详情，提交变更还需工作角色与任务租约 |
| archivist | 备份、恢复与见证申请 |

同一实际人员的不同账号应配置相同的 `person`。管理员修改 `authority.json` 时递增 `revision`，撤权可设置该主体 `disabled=true` 或有效期 `expires`。应以原子替换方式更新策略。每次请求重新核实策略，旧连接不能凭显示名继续操作。保留原授权文件的受控历史以便核对。凭据是本地持有证明，不能作为真实人员独立性的外部认证。

### 多人分工和互检

1. 协调者用 `team/create` 创建团队，显式列出参与者。用 `assign/preview` 预演，再用 `assign/create` 分派。携带 `team_id`、`assignee`、`paths`、`resources`、`goal`、`reason`，并声明 `reviewers`、`domains`、`criteria`。逻辑资源可写为 `schema/orders` 或 `ports/8080`。
2. 受派人按当前修订用 `claim/acquire` 取得工作单。默认 1800 秒，可通过 `--ttl` 设置。到期前主动续租。改派、交接、释放、到期和时间回退会影响写入权。相交资源以全组为单位检查。`blocked_by` 设置前置任务，循环会被拒绝。
3. 一般互检通过 `review/request` 指定复核者与领域。复核人提交 `approve`、`reject` 或 `changes_requested`，引用真实检查结果、`review_id` 和 `review_basis`。需要更正时原复核人明确处理旧意见。审核版本、证据或人员资格改变时重新核实。
4. 组合多个候选时，协调者给 `integrate/preview` 提供 `candidate_ids`。再用 `record` 绑定同一组候选和 `combination_id`。读取 `read` 的 `candidate` 章节逐文件核对真实候选。来自两名不同、未参与实现的审核者分别提交 `review/combination`，带 `combination_id`、`review_basis`、`domain`（`contract` 或 `recovery`）、`verdict`、`detail` 和 `artifact_ref`。审核资料引用由审核人提供，系统检查权限与版本绑定，引用内容仍需独立核实。
5. 协调者通过 `integrate/assemble` 重算、检查权限和阻断，再保存组合检查点。提供原候选编号、组合编号、审核依据和原因。恢复管理员可在新目录取出组合。实际合入、构建与发布由外部授权系统负责。

### 本机 HTTP

```powershell
.\zhibian.cmd http --root "$HOME\Work\Example" --state "$HOME\Review\state" --access "$HOME\Review\keys\authority.json" --port 0
```

启动时输出 `http://127.0.0.1:<端口>/mcp`。支持 Streamable HTTP 的客户端在每次请求中以 Bearer 方式提供个人凭据。端口 0 自动分配。仅限回环，不启用公网监听。原来的 stdio 模式无须启动 HTTP。

## 影响规则、风险与旧档

- 使用 `--contracts` 指定工程外的配置。`edges` 的 `from` 为消费者，`to` 为输入，`reason` 解释关系。`assertions` 读取 JSON Pointer。`accepted` 验证单值在接受列表中，`subset` 验证非空集合包含关系，`equals` 验证规范化值相等。缺少字段或格式不明时保留未知。`terminology` 只影响检索。
- `risk/record` 需要标题、类别、严重度、范围、责任人、下一步和依据。`risk/assess`、`treat`、`retest`、`reopen` 同时绑定 `risk_rev`。高风险和安全项需解决。复验绑定当前快照、工作单、环境与对象。旧快照的历史判断不会被最新版本覆盖。
- 使用 `--legacy` 指向旧版单项目档案目录，含 `project.json` 和 `graph.json`。可另有 `evidence.jsonl`、`events.jsonl` 及 `version-lock.json`。`open` 只读预检后，协调者用 `audit/import` 和原 `manifest` 显式导入。`history/legacy` 支持按文件分页读取原依据、关联候选和损坏行位置。旧结论仅供历史核查。
- 普通编辑器可能绕过知变。要在本机前台定期记录外部变化，使用 `watch --task <编号> --reason <原因> --root <工程> --identity <持有人>`，同时提供原配置。默认每轮后等待 3000 毫秒，可加 `--interval` 和 `--rounds`。原租约改变或失效时停止。轮询只能捕获实际观察到的版本。

## 备份与离线恢复

备份未加密，目录必须由管理员控制访问。基线、源文件、工作材料、权限凭据和业务数据库应分别按项目既有策略保护。以下示例使用默认单人模式。启用凭据时备份和提取还需同一 `--access` 和恢复管理员的 `--credential`，另建现场需同时具备协调者角色。

```powershell
.\zhibian.cmd backup --state "$HOME\Review\state" --out "$HOME\Backup\snapshot-A"
.\zhibian.cmd verify --archive "$HOME\Backup\snapshot-A" --manifest "替换为实际摘要"
.\zhibian.cmd extract --archive "$HOME\Backup\snapshot-A" --manifest "替换为实际摘要" --restore "$HOME\Work\Example-restored"
.\zhibian.cmd fork --archive "$HOME\Backup\snapshot-A" --manifest "替换为实际摘要" --root "$HOME\Work\Example-restored" --state "$HOME\Review\restored-state"
```

1. 将 `backup` 返回的 `manifest` 单独保存。`verify` 未提供外部值时只能核对包内一致性。检查事件数、最新可用检查点、遗漏项与原授权主体。
2. `extract` 只向空白新路径恢复选定层。另加 `--checkpoint` 和 `--layer working|index|head` 可选历史时点和版本。只还原清单内普通文件。Git 仓库元数据、分支、忽略规则、ACL、链接、外部依赖和业务数据需按项目流程另行核对。
3. `fork` 逐项核实已恢复的工作层，保留历史和未结事项，生成新的项目与现场标识。既有批准和工作租约不能直接沿用。新副本默认保护已恢复的文件。此流程用于同机隔离接续，权限配置发生变化时需另行核实。
4. 当前状态视图损坏、事件与原件仍然完整时，使用 `salvage --state <原库> --out <新目录>` 逐条重建为独立备份。重建失败时保留所有原件，按可验证的其他备份恢复。
5. 对真实 Git 项目，未提交与原有改动可能分别出现在工作层、暂存层和提交层。任何层存在排除项都应先核对缺口。业务数据库、凭据、服务队列和部署制品不在源码检查点的完整性承诺内。

### 完整性和独立保留

`audit/verify` 核查本地事件顺序、摘要、状态与内容对象。普通操作只能追加更正。凭据权限与磁盘权限由受信宿主管理。控制整个本机存储的账户仍可能替换数据库，因此不能把单机摘要当作独立不可改写承诺。

可选 `--witness` 指向包含 `version=1`、`issuer`、受信 Ed25519 公钥 `key` 和独立回执目录 `directory` 的外部 JSON。恢复管理员用 `seal/request` 获取 `envelope`。授权见证方核对真实原件后，加入 ISO 时间 `checked_at` 和 `expires`，对按键名排序的规范 JSON 字节签名。在配置的目录提供 `<seal_id>.json`，外层为 `payload` 与 Base64 `signature`。私钥保留在见证方。`seal/verify` 验证公钥、项目、现场、签发者、水位和过期条件，`through` 仅表示见证过的事件前缀。外部目录权限、可用性和回执最新性仍需运营方保证。

### 升级与停用

先停止客户端写入，备份状态并在临时目录试提取。将新版本解压到独立目录，运行 `doctor` 和 `demo`，重新生成绝对路径配置。出现版本不兼容时保留旧程序、原始备份和新增记录，禁止回填旧数据库覆盖新事件。停用时从客户端取消该服务条目，关闭前台监听和观察进程。外置库和备份按项目保留政策处理。

### 支持范围

单次扫描默认最多 120,000 个文件、单文件 4 MiB、正文总计 384 MiB。超限对象和不支持的格式以元数据或缺口体现。依赖缓存只用于查询加速。构建产物列入清点，凭据、数据库和部分环境目录有排除规则。敏感数据识别是启发式，留存前请核对授权目录。

TypeScript 和 JavaScript 使用语法树。Python 使用独立解释器读取 AST。Vue、Svelte 提取脚本块。Go 包、Java 导入、Rust 模块、C/C++ 本地头文件、Ruby 相对加载、部分 PHP、Shell 与 PowerShell 引用支持静态提取。C# 名称空间与同名类型关系为候选。编译开关、反射、容器、ORM、代码生成、混合工具链和动态注入需要契约或独立运行依据。


## 可选的既有存储核验

独立管理员已经将完整备份存入获准的 Amazon S3 版本化存储时，可参照 [清单示例](examples/storage.json) 提供两个真实对象的具体版本、账户、区域和批准的最低保留截止时间。另需安装受信 AWS CLI v2，提供只读的独立管理员配置。管理员专用命令如下。

```powershell
.\zhibian.cmd verify-storage --archive "$HOME\Backup\snapshot-A" --manifest "替换为实际摘要" --storage "$HOME\Review\approved-versions.json" --aws (Get-Command aws.exe -CommandType Application).Source
```

该命令会发出只读的 [HeadObject](https://docs.aws.amazon.com/cli/latest/reference/s3api/head-object.html)、[GetObjectRetention](https://docs.aws.amazon.com/cli/latest/reference/s3api/get-object-retention.html) 和 [GetObject](https://docs.aws.amazon.com/cli/latest/reference/s3api/get-object.html) 请求。核对版本、长度、COMPLIANCE 模式与到期时间，并在临时目录回读对应字节。临时目录必须允许存放授权材料。程序不会上传归档、设置锁定或替管理员选择保留期。对象版本核验不能证明管理员、故障域、副本、恢复演练满足全部独立条件。了解具体限制可阅读 [Amazon S3 Object Lock 说明](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html)。

## 额外工作树和交接

额外 Git 工作树的外置元数据默认不读。通过 `--git-common` 指定获准的主仓库 Git 公共目录后才会双向验证指针，清点分支与暂存层。多工程清单使用 `gitCommon` 字段。分支和工作树身份不同的工程需使用不同状态目录。


## 离线加密副本

从已经核验的本地备份生成副本，使用与工程、备份、介质分离的密钥文件。副本库应位于本机可安全使用 SQLite 的本地卷或已挂载离线介质。不要让多个主机同时写共享目录，也不要把密钥交给 MCP 客户端。密钥丢失、介质损坏或系统权限不可用时，需使用其他已验证副本。

```powershell
.\zhibian.cmd replica-key --out "$HOME\Protected\orders.key"
.\zhibian.cmd replicate --archive "$HOME\Backup\snapshot-A" --manifest "替换为摘要" --replica "$HOME\OrdersCopy" --key "$HOME\Protected\orders.key"
.\zhibian.cmd replica-status --replica "$HOME\OrdersCopy" --key "$HOME\Protected\orders.key"
.\zhibian.cmd receive --replica "$HOME\OrdersCopy" --key "$HOME\Protected\orders.key" --manifest "替换为摘要" --out "$HOME\Recovered\snapshot-A"
```

- 每批默认传送 128 个分块，每块 128 KiB。`remaining` 大于零时用相同命令补传。重复块经验证后跳过。`latest_announced` 表示已登记的最高序号，`verified_through` 表示能完整还原且摘要匹配的最高序号。
- 如发现损坏，保留现场并核实原备份。用原命令增加 `--repair` 会追加经验证的替代块，保留损坏原件。`receive` 输出可供 `verify`、`extract`、`fork` 继续核对的普通备份。恢复目录需有保护普通源文件的权限。
- 使用 [Node.js 加密库](https://nodejs.org/api/crypto.html) 对各块与目录分别做 AES-256-GCM 认证加密。外层仍能观察到对象摘要、大小、数量等元信息。单独保管原始摘要和授权记录。持有副本及密钥的人员可能在服务外读取内容，后续撤权无法让已导出的材料自动消失。
- 本地副本试验覆盖错误密钥、缺块、乱序、损坏和补传。尚未验证远程同步、跨主机单写仲裁、替换介质的独立回执和硬件掉电等级。保留策略需由实际运营方配置。


## 同一人员使用多个 Agent

可为每个客户端单独执行 `client-key --out "$HOME\Protected\editor-a.token"`。在该客户端的 `config`、`mcp`、`watch` 与 `call` 启动参数中加入 `--run-key "$HOME\Protected\editor-a.token"`。文件应存放在工程、状态库和副本以外，仅由对应宿主读取。不同密钥不能接续同一份有效租约。重启复用原密钥，跨客户端切换需正常交接或等待租约释放。若启用了个人凭据，换发凭据也会使旧客户端资格失效。

同一个主体不能给自己发交接单。需要两个客户端以同一人员身份互换时，使用独立主体名并在角色配置中绑定同一 `person`。它们可以交接任务，但不具备相互独立批准的资格。失联交接可在旧租约到期后由原指定接收者用 `claim/takeover` 处理，须提供原因、当前代次、依据和已核实的必读清单。

使用 `audit/rejections` 可查看已登记工程的部分业务写入拒绝记录。普通只读、未绑定工程、无法确认的身份及含敏感输入的拒绝不会写入该表。此记录有独立序号，不能作为完成工作的证据。


## 版本兼容与受限信息

RC5 使用 SQLite 用户版本 3。RC1 的格式 1 和 RC2 至 RC4 的格式 2 可只读查看和备份。退出旧客户端，用原授权与策略执行 `backup → verify → extract → fork`，在新工程副本和新状态目录复核。保留原工程和旧库，核实工作层、Git 层、未提交内容及未决任务后再重新配置客户端。旧版按名称合并的删除记录会在新副本按删除事件分别重开。原始事件与旧回执仍可追溯。旧程序不能写格式 3 的新库。未知版本不会自动降级。

`risk/record` 可选 `visibility=restricted`。要求带 `worker` 和 `risk_reader` 的已认证主体。授权成员使用 `risk/list` 查详情。普通成员仍看到问题标识、状态、严重度与阻断。该设置保护服务内的项目视图，不替代主机权限、磁盘加密和归档管理。问题摘要、原文和证据不可在其他普通字段中重复粘贴。掌握状态库、完整备份或解密密钥的人员仍可能直接读取记录。


## 恢复来源和未结差异

恢复后使用 `read` 的 `lineage` 章节核查原项目、备份和检查点关系。恢复自带来源证明的旧检查点可以只读预演，结果中的 `inherited` 会标明来源。各任务重新绑定到已还原版本，旧写权和旧批准须重新核定。

若选定较早的检查点，`fork` 可能返回 `reconciliation_task`。先读取该工作单，再按权限领取并逐项核对。原本未包含的受限文件继续列入排除清单。对本来存在的待办，`inspect_recovery` 必须携带 `gate.source_checkpoint` 给出的原检查点编号作为 `checkpoint_id`，说明为何该对象在所选时间点不存在及如何处理。其他工作单的义务仍要各自核对。

若已使用更早的候选版从备份另建现场，请先备份当前新工作和原始归档。发现排除项被误列删除时，使用 RC5 从原始归档另建独立副本交叉核查，不要覆盖已经继续编辑的目录。
