# Operating Zhibian

## Choose the trust boundary

Use `--mode inspect` for inventory, queries, read-only handoffs and reports. Use `--mode local` when you are authorized to enroll a project or write review records. The `--strict` flag requires independent retention for operations that depend on it. A sandbox must be separate from the project, state and restore directories.

The external SQLite database can contain authorized file contents, Git versions and evidence. A running database can also have WAL and shared-memory files. Use `backup` for a consistent copy. Treat exports, credentials and backups according to your project’s retention policy.

Keep the root, state, contracts, access and witness settings consistent across `config`, `mcp` and `call`. A policy change can return `POLICY_DRIFT`. Check the previous binding and back up state before migration.

### Multiple projects and worktrees

Start with [projects.json](examples/projects.json). Store the registry outside project and state directories. Relative paths resolve from the registry file. Use `--projects` in place of `--root` and `--state`.

```sh
zhibian config --projects ../review/projects.json --identity editor
```

Select an authorized `project_key` for every request. For linked Git worktrees, explicitly authorize the common Git directory using `--git-common` or the registry’s `gitCommon` field. The service verifies both pointers before reading external metadata. Use separate state directories for distinct worktrees.

## Credentials and collaboration

For a trusted local installation, use [roles.json](examples/roles.json) as a starting point. Run the example from the package directory in PowerShell. Choose a new, private directory outside the project. Replace the paths with locations appropriate to your installation.

```powershell
Get-Content -Raw -Encoding utf8 ./examples/roles.json | zhibian authority --stdin --out "$HOME/Review/keys"
zhibian config --root "$HOME/Work/Example" --state "$HOME/Review/state" --access "$HOME/Review/keys/authority.json" --credential "$HOME/Review/keys/principal-editor.token"
```

| Role | Responsibility |
| --- | --- |
| `reader` | Read authorized project material. |
| `coordinator` | Enroll projects, manage teams, assign tasks and assemble approved candidates. |
| `worker` | Hold leases, submit evidence, hand off tasks and track issues. |
| `reviewer` | Review assigned tasks or combinations. |
| `risk_reader` | Read restricted risk details. Changes also require a worker role and task lease. |
| `archivist` | Manage backup, recovery and witness requests. |

Map accounts controlled by the same person to one `person`. Increment `revision` when changing the authority file. Set `disabled` or `expires` to revoke access. Replace policy files atomically and retain their history. Policy is checked on each request. Local credentials depend on a trusted host and cannot prove that two operators are independent.

Generate separate client keys with `zhibian client-key --out ../protected/editor.token`. Pass the same file to `--run-key` on that client’s commands, including after restart. Keep it outside project, state and replica locations. A different key cannot inherit a live lease. Use distinct principals for handoffs between clients controlled by the same person. They cannot independently approve each other.

### Assign and review work

1. Create a team with `team/create`. Run `assign/preview` before `assign/create`. Specify the team, assignee, paths, resources, goal, reason, reviewers, domains and acceptance criteria. Use `blocked_by` for dependencies.
2. Acquire the current revision with `claim/acquire`. Renew before expiry. The default lease is 1,800 seconds. Set `--ttl` to change it. Reassignment, handoff, release, expiry and clock rollback can invalidate write access.
3. Use `review/request` to select the reviewer and domain. Submit `approve`, `reject` or `changes_requested` against the current `review_id` and `review_basis` with actual findings. The original reviewer must resolve earlier disputes.
4. For multiple candidates, run `integrate/preview` and record the same candidate IDs and combination ID. Inspect `read/candidate`. Two independent reviewers outside the implementation must review the contract and recovery domains with `review/combination`. Check the referenced artifacts separately.
5. Use `integrate/assemble` to recheck the combination and create a checkpoint. The archivist can extract a new copy. External systems control merging, building and deployment.

After an interrupted handoff, the designated recipient may use `claim/takeover` once the previous lease expires. Supply the current epoch, basis, reason and acknowledged reading list. `audit/rejections` covers selected rejected writes to registered projects. It is not a complete activity log.

### Optional local HTTP

```sh
zhibian http --root ../my-app --state ../review/state --access ../review/keys/authority.json --port 0
```

Use the printed loopback MCP URL and send an individual bearer credential with every request. Port 0 selects an available port. The stdio transport needs no HTTP listener.

## Contracts, risks and coverage

- In [contracts.json](examples/contracts.json), an edge goes `from` the consumer `to` the input. JSON Pointer assertions support `accepted`, `subset` and `equals`. Missing or ambiguous values remain unknown. Terminology affects search only.
- Use `risk/record` with title, category, severity, scope, owner, next step and basis. Bind assessment, treatment, retest and reopening to `risk_rev`. Retests must match snapshot, task, scope and environment.
- Use `--legacy` for a single-project archive containing `project.json` and `graph.json`. Preview with `open` before an authorized `audit/import` using the original manifest. Read historical material through `history/legacy`.
- To observe external edits, run `watch` with the task, reason, root and current holder’s identity. The default delay between scans is 3,000 ms. Use `--interval` and `--rounds` to adjust polling. Only observed versions can be recorded.
- Default scan limits are 120,000 files, 4 MiB per file and 384 MiB of text. Check exclusions and gaps. Sensitive-data detection is heuristic.
- JavaScript, TypeScript and Python use syntax trees. Vue and Svelte analysis extracts script blocks. Go, Java, Rust, C/C++, Ruby, PHP, Shell and PowerShell support selected static relationships. C# namespace and same-name links can be candidates. Validate reflection, generated code, runtime injection and build switches independently.

## Upgrade and recovery

Backups contain **unencrypted project data**. Protect their directories. Where access control is enabled, use the original access policy and an archivist credential. Creating a new project also requires coordinator permissions.

```sh
zhibian backup --state ../review/state --out ../backup/snapshot
zhibian verify --archive ../backup/snapshot --manifest DIGEST
zhibian extract --archive ../backup/snapshot --manifest DIGEST --restore ../restored
zhibian fork --archive ../backup/snapshot --manifest DIGEST --root ../restored --state ../review/new-state
```

1. Store the manifest digest separately and replace `DIGEST` above. Verification without a trusted external digest checks internal consistency only.
2. Extract into a new directory. Select a historical `--checkpoint` and a `--layer` of `working`, `index` or `head` as needed. Check Git metadata, branches, ACLs, links, ignored files, credentials, dependencies and application databases separately.
3. A fork verifies restored files, retains history and outstanding work, and issues fresh project and workspace IDs. Recheck approvals, protected files and leases. Read `lineage` and any returned `reconciliation_task`. For `inspect_recovery`, pass `gate.source_checkpoint` as the checkpoint ID and explain any absent object.
4. If a view is damaged but events and objects remain intact, use `salvage --state OLD_STATE --out NEW_ARCHIVE`. Keep originals even if salvage fails.

State format 3 supports read-only inspection and backup of formats 1 and 2. Stop writers and test the recovery sequence above in separate directories. Keep the original program, archive and state until working files, Git layers, reopened deletions and outstanding tasks have been reviewed. Run `doctor` and `demo` and regenerate client paths. Older clients cannot write format 3. To disable the service, remove its client entry and stop any watchers or listeners.

### Integrity and independent retention

Use `audit/verify` for local event and object checks. An operator with full host access can replace local storage. For independent verification, configure `--witness` with a version 1 JSON policy, issuer, Ed25519 public key and independent receipt directory. An archivist obtains the envelope through `seal/request`. The witness validates the originals, supplies `checked_at` and `expires`, and signs canonical JSON. `seal/verify` checks the signed prefix through the reported event number. See [external evidence](ATTESTATIONS.md).

If an administrator already stores backups in versioned S3 storage, use [storage.json](examples/storage.json) with approved object versions and a read-only AWS CLI v2 profile.

```powershell
zhibian verify-storage --archive ../backup/snapshot --manifest DIGEST --storage ../review/versions.json --aws (Get-Command aws.exe -CommandType Application).Source
```

This check reads object metadata, retention and bytes in a temporary directory. It verifies the configured versions and retention conditions. It does not upload objects, set locks or establish independent recovery.

### Offline replicas

Use a verified backup, separate key storage and a local SQLite-compatible volume. Avoid concurrent writers across hosts. Keep the key out of MCP clients.

```sh
zhibian replica-key --out ../protected/replica.key
zhibian replicate --archive ../backup/snapshot --manifest DIGEST --replica ../media/copy --key ../protected/replica.key
zhibian replica-status --replica ../media/copy --key ../protected/replica.key
zhibian receive --replica ../media/copy --key ../protected/replica.key --manifest DIGEST --out ../recovered/snapshot
```

Repeat replication while `remaining` is positive. The default batch consists of 128 chunks of 128 KiB. Compare `latest_announced` with `verified_through`. Preserve damaged media and verify the source before appending replacements with `--repair`. Verify the unencrypted backup returned by `receive` before extraction.

Chunks and catalogs use AES-256-GCM. Sizes, counts and digests can remain visible. Preserve authorization records and trusted digests separately. Loss of the key requires another verified copy. Multi-host arbitration, remote synchronization and physical power-loss resilience require separate operational testing.
