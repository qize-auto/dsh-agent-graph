---
name: zhibian-workflow
description: Use Zhibian MCP to trace dependencies, plan code and contract changes, conduct read-only risk reviews, or verify a task against its recorded evidence.
---

# Review a change with Zhibian

## Confirm the workspace

Call `zhibian_open` with `mode: identity` to check the root and actor. Use `inspect` for coverage and exclusions. Repeat after switching workspaces. If the server returns multiple projects, select the one the user authorized and pass its `project_key` on every call.

If the root is wrong, stop writes and inspect the client’s workspace roots and launch directory. Never guess a state directory. For a registered project, use `zhibian_resume` to check instructions, ownership and risks. Read all required pages before acknowledging them.

## Review without editing

Use `zhibian_impact` to trace a path or symbol to consumers, contracts and tests. Check `zhibian_gate` for unresolved work. In the full profile, use read-only actions of `zhibian_risk` and `zhibian_audit` where appropriate. Disclose unavailable tools and dynamic behavior. Do not register a task or post passing evidence for a read-only request.

## Make and verify a change

1. Obtain authorization before retaining project contents. If needed, enroll with `zhibian_open` using `mode: enroll` and a unique `op_id`.
2. Inspect existing entry points with `zhibian_impact`, `paths`, `focus: true` and `compact: true`. Review blind spots and expand the full results when necessary.
3. Use `zhibian_task` with `action: create` to record the goal, scope and acceptance criteria. For an existing task, confirm ownership and lease. Save paths and a reason with `zhibian_plan`. Preserve a checkpoint before deleting or renaming files. Explicit checkpoint operations require the full profile.
4. Use the returned `project_id` and a unique `op_id` for each write. Supply `task_id`, `task_rev` and `lease_epoch` when required. Pass the latest `basis_id` as `basis`. Refresh stale versions and resolve lock conflicts before retrying.
5. Make the planned edits. Exercise the normal entry point, affected tests and relevant failure cases. Record actual results. Compare `zhibian_changes` with `action: diff`, then use `record` with a reason and rollback instructions. Isolate prior Git drift only after confirming its origin.
6. Use `zhibian_omissions` to check unplanned, untouched and out-of-scope paths. Read every page of `zhibian_gate`.
7. For each verified obligation, send `zhibian_evidence` with `action: pass`, actual paths, the original claim as `requirement`, method and observations. Use `@task` for acceptance criteria. Use the refreshed basis for the next write.
8. Check the gate again and run `git diff --check` in Git repositories. Separate the task result from global status and list remaining gaps. After an authorized commit, use `sync_git_commit: true` only when the committed bytes match the recorded changes.
