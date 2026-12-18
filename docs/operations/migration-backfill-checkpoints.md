# Migration Backfill Checkpoints & Resume Runbook (Issue #1407)

## Overview

Large schema migrations and data backfills on Prompt-Hash-Stellar must survive worker crashes, network timeouts, transient write conflicts, and maintenance windows without double-applying mutations or silently skipping failed records.

The **Migration Backfill Checkpoints & Resume** subsystem (`server/src/services/migrationBackfillCheckpoints.ts`) extends the operator backfill engine (`server/src/services/backfillEngine.ts`) with:

- **Durable migration-scoped checkpoints** (`InMemory`, atomic `File`, and `MongoDB` stores)
- **Exclusive lease locking** with automatic expired-lease takeover and manual lease reclamation
- **Plan checksum verification** (SHA-256 over canonical `{ migrationId, jobName, targetSchemaVersion, batchSize }`) to prevent resuming with drifted job configuration
- **Per-record failure tracking & bounded retries** (`failedRecords` map + `maxRecordRetries` + `retryFailedFirst` on resume)
- **LIFO rollback undo log** capturing pre-change field images so applied changes can be previewed and reverted safely
- **Fail-closed role and scope authorization** enforced both in Express middleware and inside the service layer

---

## Checkpoint Lifecycle & State Machine

```mermaid
stateDiagram-v2
    [*] --> created: createCheckpoint()
    created --> running: runOrResume(dryRun=false)
    created --> paused: pauseCheckpoint()
    running --> paused: maxRecords / maxBatches reached
    running --> completed: cursor exhausted & 0 unresolved failures
    running --> failed: fatal error or unresolved record failures
    paused --> running: runOrResume()
    paused --> rolled_back: rollbackCheckpoint()
    failed --> running: runOrResume() / retryFailedRecords()
    failed --> paused: all failed records resolved via retry
    failed --> rolled_back: rollbackCheckpoint()
    completed --> rolled_back: rollbackCheckpoint()
    completed --> completed: runOrResume() [idempotent no-op]
```

---

## Authorization Model

Every operation requires an authenticated admin session (`role === "admin"`, non-empty `sub`) and fails closed when unauthenticated (`401 AUTHORIZATION_REQUIRED`) or missing scope (`403 INSUFFICIENT_SCOPE`):

| Scope | Allowed Operations |
| --- | --- |
| `migration:backfill:read` (also satisfied by `schema:read`, `schema:write`, `admin`) | List checkpoints, inspect checkpoint state, execute `dryRun: true` previews |
| `migration:backfill:write` (also satisfied by `schema:write`, `admin`) | Create checkpoint, start/resume backfill, retry failed records, pause checkpoint |
| `migration:backfill:rollback` (also satisfied by `admin`) | Roll back applied changes (`dryRun` or live), reclaim stuck/expired leases |

---

## Admin HTTP API

Mounted at `/api/admin/migration-backfills`:

| Method | Path | Scope | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/admin/migration-backfills` | `migration:backfill:read` | List checkpoints (filters: `migrationId`, `jobName`, `status`) |
| `POST` | `/api/admin/migration-backfills` | `migration:backfill:write` | Create a new migration backfill checkpoint |
| `GET` | `/api/admin/migration-backfills/:checkpointId` | `migration:backfill:read` | Inspect progress, cursor, failed records, and audit trail |
| `POST` | `/api/admin/migration-backfills/:checkpointId/resume` | `migration:backfill:write` | Start or resume from saved cursor (`dryRun`, `maxRecords`, `maxBatches`, `retryFailedFirst`) |
| `POST` | `/api/admin/migration-backfills/:checkpointId/retry` | `migration:backfill:write` | Retry failed records (`recordIds`, `forceResetAttempts`) |
| `POST` | `/api/admin/migration-backfills/:checkpointId/pause` | `migration:backfill:write` | Pause a checkpoint with an optional `reason` |
| `POST` | `/api/admin/migration-backfills/:checkpointId/rollback` | `migration:backfill:rollback` | Roll back applied changes in LIFO order (`dryRun`, `maxRecords`) |
| `POST` | `/api/admin/migration-backfills/:checkpointId/reclaim-lease` | `migration:backfill:rollback` | Reclaim an expired lease (or active lease with `force: true`) |

---

## CLI Usage

The existing `server/scripts/backfillTool.ts` preserves all previous flags unchanged. Passing `--migration-id` activates migration-scoped checkpoints, leasing, retry, and rollback:

```bash
# 1. Dry-run preview (default when --confirm is omitted)
npm --prefix server run backfill -- --job prompt-read-fills --migration-id 006_schema_version_metadata --schema-version 2

# 2. Staged live execution (e.g., 500 records per run)
npm --prefix server run backfill -- --job prompt-read-fills --migration-id 006_schema_version_metadata --schema-version 2 --max 500 --confirm

# 3. Resume from last committed cursor
npm --prefix server run backfill -- --job prompt-read-fills --migration-id 006_schema_version_metadata --confirm

# 4. Retry failed records
npm --prefix server run backfill -- --job prompt-read-fills --migration-id 006_schema_version_metadata --retry-failed --confirm

# 5. Preview and execute rollback
npm --prefix server run backfill -- --job prompt-read-fills --migration-id 006_schema_version_metadata --rollback
npm --prefix server run backfill -- --job prompt-read-fills --migration-id 006_schema_version_metadata --rollback --confirm
```

---

## Edge Cases & Recovery Behavior

### 1. Crash Between `apply` and Checkpoint Save
- **Behavior**: Records in the in-flight batch may have been written to MongoDB, while the checkpoint cursor still points to the previous committed batch.
- **Recovery**: Re-run `runOrResume`. Because `job.plan(record)` is purely a function of current record state and returns `skip` for already-migrated records, the replayed batch is a safe no-op for already-updated records and applies only remaining records.

### 2. Worker Crash Leaving a Stale Lease
- **Behavior**: If a process dies (`SIGKILL` / OOM) before `finally` releases the lease, concurrent workers receive `409 LEASE_HELD`.
- **Recovery**:
  - Once `lease.expiresAt` passes (default 5 minutes), the next `runOrResume` automatically reclaims the expired lease and logs a `lease_reclaimed` audit event.
  - For urgent recovery before TTL expiry, an operator with `migration:backfill:rollback` scope can invoke `POST /api/admin/migration-backfills/:id/reclaim-lease` with `{ "force": true }` after verifying no worker is still running.

### 3. Lease Lost Mid-Run (`LEASE_LOST`)
- **Behavior**: Before committing each batch checkpoint, the engine verifies the stored lease token still matches its own token. If an operator forcibly reclaimed the lease, the old worker aborts with `409 LEASE_LOST` without overwriting the newer checkpoint state.

### 4. Configuration / Checksum Drift (`CHECKSUM_MISMATCH`)
- **Behavior**: Resuming a checkpoint with a different `jobName` or altered `planChecksum` is rejected with `409 CHECKSUM_MISMATCH` to prevent mixing incompatible transforms in one run.
- **Recovery**: Verify the deployed build matches the migration definition, or pass `allowChecksumMismatch: true` only when intentionally resuming after a compatible patch.

### 5. Per-Record Failures & Retry Exhaustion
- **Behavior**:
  - Transient errors (e.g., write conflicts, timeouts) are recorded in `failedRecords` with `retryable: true` and automatically retried on the next `runOrResume` (or explicitly via `retryFailedRecords`) up to `maxRecordRetries` (default `3`).
  - Non-retryable errors (`SchemaVersionError`, `ValidationError`, or errors with `retryable: false`) are immediately marked `retryable: false`.
  - If all pages finish but unresolved failures remain, the checkpoint transitions to `failed` rather than `completed` so operators never mistake a partial migration for success.
- **Recovery**: Inspect `checkpoint.failedRecords`, repair the offending documents, and call `POST /:checkpointId/retry` with `{ "forceResetAttempts": true }` followed by `POST /:checkpointId/resume` to finalize `completed`.

### 6. Rollback Behavior & Limitations
- **Behavior**: `rollbackCheckpoint` replays `undoLog` in reverse chronological order (LIFO), restoring each record's captured pre-image (`before`). Fields that did not exist prior to migration are recorded as `null` in `before` and `$unset` by `revert`.
- **Partial Rollback Failure**: If any record fails to revert, successfully reverted entries are pruned from `undoLog`, failed record IDs are returned in `report.failures`, and the checkpoint stays in `failed` so rollback can be safely retried for the remaining entries.
- **Undo Log Cap**: `undoLog` retains up to `maxUndoEntries` (default `10,000`). For migrations exceeding this cap, restore from the pre-migration database snapshot (`server/scripts/runBackup.ts` / `runRestore.ts`).

---

## Compatibility & Migration Plan

- **Zero Breaking Changes**:
  - `server/src/services/backfillEngine.ts` (`runBackfill`, `memoryCheckpointStore`, `fileCheckpointStore`) is completely preserved.
  - `server/src/db/migrationRunner.ts` (`runMigrations`, `getMigrationFiles`) is completely preserved.
  - `server/scripts/backfillTool.ts` retains identical behavior when `--migration-id` is omitted.
- **Rollout Plan**:
  1. Deploy the new service and `/api/admin/migration-backfills` routes (no database schema change required; MongoDB indexes on `migration_backfill_checkpoints` are created lazily on first use).
  2. Issue scoped admin tokens (`migration:backfill:read`, `migration:backfill:write`, `migration:backfill:rollback`) to operators.
  3. Run a `dryRun: true` preview before every production backfill, execute in staged batches (`maxBatches` / `maxRecords`), and verify `status === "completed"` with `unresolvedFailures === 0`.
