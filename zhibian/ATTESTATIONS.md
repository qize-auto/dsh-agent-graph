# External evidence and review boundaries

Use this guide when an administrator or an independent service provides evidence for a review. Ordinary local inspections require no external issuer. Store policies and receipt directories outside the project and authenticate each principal individually.

## Review an independent boundary

Add `boundaries` to a trusted `--contracts` file and enable `--access`. An administrator must identify the independent areas and conditions in advance. Overlapping regions are invalid. Recheck the binding after policy changes.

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

Only clearly unrelated dynamic or unsupported-language gaps qualify. The task, required checks and plan must fit inside the declared scope. If any known path connects the areas in either direction, the gap cannot be excluded.

1. Read `gap_id` and `basis_id` from `gate`. Check the path, kind and source.
2. An independent reviewer calls `review` with `action: boundary`, `rule_id`, `gap_ids`, current task `evidence_ids`, `owner`, `expires`, `trigger` and `detail`. Supply the current project, operation, task, revision, epoch and basis. Identify the reviewer as owner. Explain the separation and specify when to revisit it.
3. Verify the remaining obligations. A scoped exception can leave a warning on the task while the global gap remains visible. Check `read` with `section: waivers`. The original reviewer can revoke the decision with `verdict: revoke`, `review_id` and `detail`.
4. Recheck after changes to files, scope, participants, permissions, evidence or knowledge. The service checks expiry. The owner must monitor narrative review conditions.

## Handle a witness backlog

A positive `max_pending` in the witness policy limits outstanding operations. On `BACKPRESSURE`, inspect `seal/status` for `through`, `pending_count`, `pending_preview` and `missing_receipts`. Use `seal/request` for the signing envelope. Prioritize accepted operations and uncertain effects. Reads, identical retries and reconciliation remain available.

## Configure trusted receipts

Point `--attestors` to an external JSON policy. Replace the directory placeholder with an administrator-controlled absolute path and supply PEM-encoded Ed25519 public keys. Each issuer needs a unique name, a real control domain and permitted roles. Distinct names alone cannot demonstrate independence.

```json
{
  "version": 1,
  "directory": "REPLACE_WITH_ABSOLUTE_RECEIPT_DIRECTORY",
  "datasets": ["orders"],
  "issuers": [
    {"name":"backup","domain":"storage","roles":["checkpoint","replay"],"key":"STORAGE_PUBLIC_KEY"},
    {"name":"recovery","domain":"verification","roles":["drill"],"key":"RECOVERY_PUBLIC_KEY"},
    {"name":"ci","domain":"ci","roles":["build","tests"],"key":"BUILD_PUBLIC_KEY"},
    {"name":"runtime","domain":"observability","roles":["deployment"],"key":"RUNTIME_PUBLIC_KEY"}
  ]
}
```

The issuer writes `<receipt_id>.json` containing `payload` and a Base64 `signature`. The verifier checks the signature over canonical UTF-8 JSON. Sort object keys recursively, preserve array order and serialize strings and numbers using compact JSON.stringify rules. Keep private keys with the independent issuer.

| Common fields | Requirements |
| --- | --- |
| `version`, `receipt_id`, `issuer`, `type` | Version 1, a unique ID, a trusted issuer and an authorized role. Use letters, digits, dots, hyphens or underscores for IDs. |
| `issued_at`, `expires_at` | ISO timestamps with a time zone. The receipt must be valid at verification time. |
| `project_id`, `workspace_id`, `checkpoint_id` | Obtain from the relevant project and checkpoint. |
| `snapshot_id`, `manifest` | Bind to that checkpoint. Keep isolated candidates separate from the working tree. |
| `proof_ref` | A preverified external reference. Exclude credentials and raw business content. |

| Receipt type | Additional fields |
| --- | --- |
| `checkpoint` | `dataset`, `restore_id`, `from_cursor`, `target_cursor`, `backup_hash` |
| `replay` | Same dataset and restore ID, `previous`, `from_cursor`, `to_cursor` and `result_hash` |
| `drill` | Same dataset and restore ID, `previous`, `cursor`, `result_hash` and Boolean `integrity` and `constraints`. The issuer must be independent of the backup operator. |
| `build` | `release_id` and `artifact_hash` |
| `deployment` | Build receipt ID in `build_id`, plus `environment`, `instance` and `loaded_hash`. The observer must be independent of the builder. |
| `tests` | `task_id`, `suite`, `environment`, `run_id`, `report_hash` and `results`. Each case includes `path`, `name`, `status` and explicit `covered` paths. Add `line` to disambiguate names. |

Use 64 lowercase hexadecimal characters for SHA-256 digests. Test statuses are `pass`, `fail`, `error` and `skip`. Split large suites by run ID. Each receipt can contain up to 500 cases and must fit within 64 KiB.

A coordinator submits `audit/attest` with `receipt_id`, reason, unique operation ID and project ID. Use `audit/assurance` with the checkpoint ID to inspect recovery, build and deployment evidence. A result with `current_workspace: false` applies only to the historical snapshot. Compare `read/testcases` with `read/test_runs`. Skips and passes from another environment cannot clear a failure.

These checks verify receipt identity and sequence. External systems remain responsible for replaying databases, executing tests, deploying artifacts and approving releases.
