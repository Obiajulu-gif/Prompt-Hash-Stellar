# Deployment Rollback Verification (#1351)

This runbook describes how to verify — and, when needed, execute and confirm — a
rollback of the PromptHash Soroban contract to a previously installed Wasm hash.

On Soroban a rollback is not a re-deploy: it is a **state-preserving** `upgrade`
invocation carrying the *previous* `new_wasm_hash`. The contract keeps all
storage (prompts, purchases, entitlements) and only the executing Wasm code is
replaced. See [`contract-upgrades.md`](contract-upgrades.md) for the upgrade
mechanics and the `#[only_owner]` guard on `upgrade`.

The tooling lives in [`scripts/deployment-rollback.mjs`](../../scripts/deployment-rollback.mjs)
and is covered by [`scripts/deployment-rollback.test.mjs`](../../scripts/deployment-rollback.test.mjs).

---

## 1. What "rollback verification" means here

Verification answers four questions *before* any chain mutation:

1. **Is there a target?** Is a previous Wasm hash recorded, and is it different
   from the hash currently live?
2. **Is it reachable?** Is the target Wasm blob still addressable by hash on the
   network?
3. **Is it safe?** Was the change additive/no-op (pure Wasm downgrade is fine) or
   incompatible (a snapshot restore is also required)?
4. **Is the operator allowed?** Does the actor hold `deployment:rollback` (or an
   admin / maintainer role)?

Only when all four hold is the plan reported **READY TO ROLL BACK**. Execution
re-runs the same gate and refuses to mutate chain state when blocked.

---

## 2. Rollback record

Verification is driven by a small JSON record. Record it (at minimum the live
Wasm hash) immediately **before** each upgrade so a rollback target always
exists:

```json
{
  "network": "testnet",
  "contract_id": "C...",
  "live_wasm_hash": "<hash currently live (the one being replaced)>",
  "previous_wasm_hash": "<hash to roll back to>",
  "change_class": "additive",
  "snapshot_restore_available": false
}
```

| Field | Required | Purpose |
| :-- | :-- | :-- |
| `network` | yes | `testnet` / `mainnet` / `local` (falls back to the manifest). |
| `contract_id` | yes | Deployed contract instance to roll back (falls back to the manifest). |
| `live_wasm_hash` | recommended | Hash live *after* the change; used for drift detection and idempotency. |
| `previous_wasm_hash` | yes | The rollback target. Missing → `missing_rollback_target`. |
| `change_class` | no | `no-op` / `additive` / `incompatible`. Derived from the manifest's `breaking_changes` when omitted. |
| `snapshot_restore_available` | no | Set `true` only if a pre-upgrade snapshot is available for incompatible changes. |
| `target_blob_available` | no | Offline hint for `verify` when not probing the chain (defaults to `true`). |

An optional deployment manifest (as written by `scripts/preflight_upgrade.py`)
can be passed with `--manifest` to supply `network` / `contract_id` defaults.

---

## 3. CLI usage

```bash
# Offline readiness check (no chain access) — exit 0 when ready, 1 when blocked
node scripts/deployment-rollback.mjs verify \
  --rollback-record rollback.json --actor ops-admin --role admin

# Machine-readable output for CI/automation
node scripts/deployment-rollback.mjs verify --rollback-record rollback.json \
  --actor ops-admin --role admin --json

# Dry-run the execution (still no chain mutation)
node scripts/deployment-rollback.mjs execute --rollback-record rollback.json \
  --actor ops-admin --role admin --dry-run

# Live execution against the chain via stellar-cli
node scripts/deployment-rollback.mjs execute --rollback-record rollback.json \
  --actor ops-admin --role admin --live --source <ADMIN_ALIAS> --network testnet
```

`--live` uses the stellar-cli adapter, whose only mutating call is
`stellar contract invoke … -- upgrade --new_wasm_hash <previous_wasm_hash>`.
Because the contract exposes no `wasm_hash` getter, the live adapter marks the
result `hashVerification: "unavailable"`; confirm the rollback with
[`scripts/verify.sh`](../../scripts/verify.sh) afterwards.

Wire it into a script alias:

```bash
yarn rollback:verify --rollback-record rollback.json --actor ops-admin --role admin
```

---

## 4. Path coverage

### 4.1 Normal path

- A distinct `previous_wasm_hash` exists and is still addressable.
- Change classified `no-op` or `additive` → a pure Wasm downgrade is safe.
- Actor is authorized.
- Execution invokes `upgrade` with the previous hash; the live hash is
  re-read and must equal the target → `status: "success"`, `verified: true`.

### 4.2 Failure path

| Condition | Status | Blocker code | Recovery |
| :-- | :-- | :-- | :-- |
| No `previous_wasm_hash` recorded | n/a (throws) | `missing_rollback_target` | Record the live hash before the next upgrade. |
| `live_wasm_hash == previous_wasm_hash` | `blocked` | `no_rollback_target` | Nothing to do — already at target. |
| Target blob no longer fetchable | `blocked` | `target_blob_unavailable` | `stellar contract install` the target Wasm again, then re-verify. |
| Incompatible change, no snapshot | `blocked` | `requires_snapshot_restore` | Restore a snapshot (see [`backup-and-recovery.md`](backup-and-recovery.md)) or **forward-fix** instead. |
| Live hash ≠ recorded live hash | ready + warning | `live_hash_drift` | Re-capture the rollback record before executing. |
| Non-retryable RPC error | `failed` | `rollback_failed` | Inspect error (e.g. `ContractIsPaused`), unpause/repair, retry. |
| Live hash ≠ target after execution | `verification_failed` | — | Investigate; do **not** report success. |

### 4.3 Retry path

- Transient errors (`error.retryable === true`) are retried up to `--max-attempts`
  (default 3) with linear `--backoff-ms × attempt` backoff; a retry that succeeds
  is reported normally with `attempts` reflecting the count.
- Non-retryable errors fail immediately (fail-closed).
- **Idempotency:** each plan has a deterministic `idempotencyKey`
  (`sha256(network:contract_id:live→target)`). If the live hash already equals
  the target, execution returns `already_rolled_back` with `verified: true` and
  performs **no** extra chain call. Re-running a completed rollback is therefore
  safe.

### 4.4 Authorization path

- Off-chain: the actor must hold the `deployment:rollback` permission or have an
  `admin` / `maintainer` / `release-manager` role. Otherwise the plan is
  `blocked` with `unauthorized`.
- On-chain: `upgrade` is `#[only_owner]`, so the invocation still requires the
  contract owner's signature. The off-chain check fails fast and keeps the audit
  trail attributable.

---

## 5. Post-rollback state preservation

`verifyPostRollbackInvariants(plan, { adapter, invariants })` compares live
storage values (e.g. `promptCount`, `feeBps`, `xlmSac`) against the expected
pre-upgrade values so a rollback cannot silently drop state. Invariants the
adapter cannot read are reported `skipped` (not failed). This complements
[`DOMAIN_INVARIANTS.md`](../DOMAIN_INVARIANTS.md).

---

## 6. Edge cases and recovery / rollback behavior

- **Change classification.** `incompatible` is derived automatically when the
  manifest lists `breaking_changes`; it can be set explicitly. A pure Wasm
  downgrade across an incompatible change leaves the contract reading
  incompatible storage — the tool blocks this unless a snapshot is available.
- **Blob retention.** Installed Wasm blobs remain addressable by hash
  indefinitely on Stellar, so a downgrade usually stays possible. If a blob was
  never installed on this network (e.g. a record copied from testnet), the
  `target_blob_unavailable` blocker fires.
- **Stale records.** If the recorded live hash differs from the chain
  (`live_hash_drift`), re-capture before executing — a mismatch usually means
  another upgrade landed since the record was written.
- **Interrupted execution.** A rollback that times out mid-flight is retried;
  if a retry cannot be attempted, re-run `execute`. If the first attempt
  partially applied, the idempotency check short-circuits to
  `already_rolled_back`.
- **Rollback after rollback.** Re-issuing the record with the *current* live
  hash as `previous_wasm_hash` performs the inverse (a re-upgrade). Every
  rollback records a new target, so any deployment is itself reversible.
- **Forward-fix.** When a snapshot is unavailable or the change is
  incompatible, prefer a forward-fix: patch the source, regenerate the spec
  baseline if the fix is itself breaking, and run `scripts/upgrade.sh` again
  (the preflight gate re-validates before it ships).

---

## 7. Contract preservation / migration plan

This feature is **additive and off-chain only**. It introduces a verification
script, a test suite, and this runbook; it does **not** modify the
`PromptHashContract` interface, storage layout, or events. Therefore:

- No `contracts/prompt-hash/spec-baseline.json` regeneration is required, and
  the `#435` preflight diff remains clean.
- No state migration is introduced; rollbacks continue to rely solely on the
  contract's existing state-preserving `upgrade` entrypoint.
- Any *future* change that adds a read-only `wasm_hash` getter would be
  **additive** (non-breaking): regenerate the baseline with
  `python3 scripts/preflight_upgrade.py generate-baseline` and commit it, per
  [`contracts/prompt-hash/MIGRATION.md`](../../contracts/prompt-hash/MIGRATION.md).

---

## 8. Verification of this feature

```bash
# Offline coverage of normal / failure / retry / authorization paths
node scripts/deployment-rollback.mjs self-check

# Automated test suite (37 assertions)
node --test scripts/deployment-rollback.test.mjs
# or
yarn test:rollback
```

Related documents: [`contract-upgrades.md`](contract-upgrades.md),
[`mainnet-deployment.md`](mainnet-deployment.md),
[`disaster-recovery.md`](disaster-recovery.md),
[`backup-and-recovery.md`](backup-and-recovery.md).
