# Job queue: outages, dead letters, invariants and legacy records

Covers #1326, #1329, #1330 and #1331. Code: `server/src/jobs/jobQueue.ts`,
`server/src/jobs/worker.ts`, `server/src/routes/jobRoutes.ts`. Tests:
`server/src/tests/jobQueueResilience.test.ts`.

## Dependency outages (#1329)

A handler that throws `DependencyFailureError` with mode `timeout`,
`connection_refused`, `rate_limited` or `unavailable` is deferred: the job goes
back to `pending` with backoff (capped at 5 minutes) and `outageDeferrals` goes
up by one. No attempt is spent, so a Stellar RPC outage does not dead-letter the
whole queue.

- After `JOB_QUEUE_MAX_OUTAGE_DEFERRALS` deferrals (default 20) the failure
  counts as a normal attempt, so a dependency that never comes back still ends
  in `dead_letter`.
- `auth_failure`, `stale_data`, `partial_data` and plain errors count as
  attempts at once. Waiting does not fix them.
- Each deferral is written to `attemptHistory` and logged as `job.deferred`.

## Lease ownership (#1330)

The worker passes its id to `markJobCompleted`, `markJobFailed` and `deferJob`.
The update only applies while the job is `processing` and locked by that worker.
If stale-job recovery gave the job to another worker, the slow worker's result
is dropped and logged as `job.lease_lost`; the new owner's result stands.

Callers that omit the worker id keep the old unguarded behaviour.
`markJobCompleted` now returns `true`/`false` instead of `void`.

## Invariants (#1330)

`checkJobInvariants(record)` and `GET /api/jobs/invariants` (`jobs:read`)
report records that break:

| Code | Rule |
|------|------|
| `attempts_exceed_max` | `attempts <= maxAttempts` |
| `negative_counter` | `attempts` and `outageDeferrals` are not negative |
| `processing_without_owner` | a `processing` job has `lockedBy` and `lockedAt` |
| `owner_without_processing` | only `processing` jobs hold a lock |
| `unknown_status` | status is one of the five known values |

The scan is read-only and returns at most 100 records. Repair is manual:
check the record's `attemptHistory`, then set `status` and the lock fields by
hand. Stale-job recovery cannot fix a `processing_without_owner` record with no
`lockedAt`, because it selects by lock age.

## Dead-letter tooling (#1331)

- Payloads and error text can carry wallet data. `GET /api/jobs`,
  `GET /api/jobs/:id` and `GET /api/jobs/dead-letter` return a redacted view to
  callers without `jobs:write`: `payload` is replaced by `payloadKeys` and
  `payloadVersion`, and `lastError` is cut to 500 characters with Stellar
  wallet addresses masked. Callers holding `jobs:write` get full records.
- `GET /api/jobs/dead-letter` always returns the redacted view; `?detail=full`
  returns full records and needs `jobs:write` (403 otherwise). `?limit=` is
  clamped to 1..200.
- **Contract change:** a `jobs:read`-only token no longer sees `payload` on any
  job route. Tooling that needs payloads must use a `jobs:write` token (and
  `detail=full` on the dead-letter list).
- `POST /api/jobs/:id/requeue` (`jobs:write`) is one atomic update. Two
  concurrent requeues of the same job give one 200 and one 409. Missing job is
  404; a job that is not dead-lettered or is archived is 409 (was 400). An
  optional `{ "reason": "..." }` body (200 chars) is stored with the operator
  id in `attemptHistory`.
- A requeue resets `attempts` and `outageDeferrals` to 0. It does not change
  the payload: if the payload caused the failure, fix the handler first or the
  job will dead-letter again after `maxAttempts`.

## Legacy records (#1326)

Records written before `payloadVersion`, `correlationId`, `attemptHistory`,
`archivedAt`, retention holds or `outageDeferrals` existed still work. The test
file inserts such records raw (no mongoose defaults) and checks they can be
claimed, completed, failed into `dead_letter`, requeued, recovered from a dead
worker and pass the invariant scan. Missing counters read as 0 and a missing
`archivedAt` matches `null`.

## Rollback

No data migration. `outageDeferrals` is a new optional field; older code
ignores it. To roll back, revert the commit. Jobs deferred at that moment are
ordinary `pending` jobs and run normally.
