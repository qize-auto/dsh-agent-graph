---
name: zhibian-workflow
description: 使用知变 MCP 复核代码、契约和配置修改，分析依赖影响，执行只读风险审计或核对任务证据与门禁。
---

# 知变工作流

## 核实工作区

1. 用 `zhibian_open` 的 `mode: identity` 核对根目录和身份，再用 `inspect` 核对快照、排除项和解析缺口。切换目录后重查。若返回多工程候选，根据用户目标选择，后续每次传入对应的 `project_key`。
2. 若目录不符，先检查客户端的工作区列表与启动目录。修正前停止有关写入。外置状态按工程隔离，不自行拼接目录。
3. 未登记工程可只读分析。只有获准在工程外保存文件及版本时，才用 `zhibian_open` 的 `enroll` 模式并传唯一 `op_id`。已登记项目先用 `zhibian_resume` 核对任务、有效指令与风险，按分页读取必读项后再确认。

## 只读审计

调用 `zhibian_impact`，按路径或符号追踪消费者、契约和测试。结合 `zhibian_risk`、`zhibian_audit`、`zhibian_gate` 的可用结果，列出证据、动态调用盲区和未覆盖项。不要为只读请求创建任务或补写通过记录。

## 修改与验证

1. 对已有入口运行 `zhibian_impact`，传入 `paths`、`focus: true`、`compact: true`。核查重点消费者和运行时盲区，必要时展开完整结果。
2. 用 `zhibian_task` 的 `create` 动作登记目标、路径、限制和可验证的验收条件。已有任务先确认归属与租约。用 `zhibian_plan` 的 `save` 动作保存范围和理由，删除或改名前留检查点。
3. 写操作使用返回的 `project_id` 和唯一 `op_id`。已有任务按工具要求带上 `task_id`、`task_rev`、`lease_epoch`，将当前 `basis_id` 作为 `basis`。发生版本冲突时刷新并比较差异，锁冲突时协调范围或交接。
4. 按计划修改，实测正常入口、受影响的测试及必要反例。记录命令、结果和失败原因。用 `zhibian_changes` 的 `diff` 核对现场，再用 `record` 记录真实差异和回退方法。仅在确认历史提交漂移与任务无关时使用 `isolate_git_drift`。
5. 调用 `zhibian_omissions`，检查计划外改动、未触及项和越界。用 `zhibian_gate` 检查所有分页的必检项及最新依据。
6. 对实际验证通过的每项调用 `zhibian_evidence`，传 `action: pass`、实际路径、原始义务的 `claim` 作为 `requirement`、验证方法和观察结果。验收条件使用 `@task`。串行使用新返回的版本和依据，禁止用一次测试覆盖未核查对象。
7. 复查 `zhibian_gate` 和 Git 工程的 `git diff --check`。分别报告任务、全局结论和遗留项。若另获授权提交且内容完全一致，可用 `zhibian_changes` 的 `record` 动作及 `sync_git_commit: true` 同步提交。
