# Rollback smoke tests, dispute evidence, async form recovery and rare-failure seeds

Issues #1400, #1401, #1402, #1403. Each section lists what is covered, the
edge cases, and how to recover or roll back.

## #1400 Release smoke tests for rollback paths

`server/src/tests/releaseRollbackSmoke.test.ts` runs the shipped migrations in
`server/src/db/migrations` against an in-memory MongoDB:

| Path | What is checked |
| --- | --- |
| Normal | All migrations apply. Re-running `up` changes nothing. Every reversible migration goes down and back up. |
| Partial | `down --target 7` reverts only versions above 7. |
| Failure | A throwing `down()` stops the run, the version stays applied, its checkpoint is `failed`, and the lease is released. |
| Retry | Re-running the rollback after the fix completes it. |
| Authorization | `evaluateReleaseReadiness` blocks a release without admin scope and reason, or with an unrehearsed rollback. |

### Fixes found by the smoke test

- **`yarn db:rollback` was broken.** It pointed at `src/db/rollbackCli.ts`,
  which does not exist. It now runs `src/db/migrateCli.ts down`, which takes
  `--target <version>` and `--dry-run`.
- **Migrations with a shared version could not be applied.** Four files use
  `003_` and two use `006_`. The runner tracked applied migrations by
  `version` under a unique index, so a fresh `db:migrate` failed at the
  second `003_*` file. It also treated all `003_*` files as applied once one
  was. Applied migrations and checkpoints are now keyed by file `name`.
  `version` still orders files (ties are broken by name) and bounds `--target`.

### Migration plan for existing databases

There is no manual step. On its next run the runner:

1. drops the legacy unique indexes `migrations.version_1` and
   `migration_checkpoints.version_1_direction_1` if they exist, then
2. creates unique `{ name: 1 }` and `{ name: 1, direction: 1 }` indexes.

Existing `migrations` records already store `name`, so applied migrations are
recognised. A database that stopped at the duplicate-key error has one `003_*`
recorded. The next `yarn db:migrate` applies the remaining `003_*` and later
files. Each of those `up()` functions is written to be safe on existing data.

### Edge cases

- **`007_notification_deduplication` is forward-only.** Its `down()` throws on
  purpose. A full `db:rollback` stops there and leaves 007 and below applied.
  Roll back past it with a forward fix (see
  `docs/operations/transfer-recovery.md`), not `down`.
- **Another worker holds the migration lease.** The run is refused and nothing
  changes. Wait for the lease to expire (5 minutes) or for the worker to
  finish.
- **A rollback fails part way.** Earlier `down()` steps in the same run stay
  reverted. Fix the cause, then re-run the same command. It resumes from the
  versions still recorded as applied.

## #1403 Ownership dispute evidence workflow

`POST /api/prompts/transfers/disputes/:disputeId/evidence` (`AddOwnershipDisputeEvidence`),
behind `requireWalletSession` and `requireIdempotency`.

A retry that reuses its `Idempotency-Key` is replayed by the middleware. This
change covers retries that arrive with a new key: after a page reload, from a
client that makes a new key per click, or after the key record expires.

| Path | Behaviour |
| --- | --- |
| Normal | A party adds an item: `201`, one audit event. |
| Retry (new key) | The same wallet re-sends the same note and link (after trimming and URL normalisation): `200` with `replayed: true`. Nothing is written and no second audit event is recorded. |
| Concurrent retries | The write filter rejects a duplicate in the same atomic update, so racing retries store the item once. |
| Failure | Invalid input gives `400`, an unknown dispute `404`, and a resolved dispute or a full one (`MAX_EVIDENCE_ITEMS`) `409`. |
| Authorization | Without a wallet session the middleware refuses the request. A wallet that is not a party gets `403`, and a malformed wallet gets `400`. |

Edge cases:

- **A replay at the item cap** still returns `200`, because the item was
  stored the first time.
- **A replay after the dispute is resolved** returns `409`, like any write
  to a closed dispute. The item from the first attempt is still stored.
- **The other party sending the same text** creates a separate item.
- **One open dispute per transfer.** The partial unique index
  `transferId_open_unique` now has an explicit name. Unnamed, it collided with
  the plain `transferId_1` index and MongoDB refused to build it, so two
  concurrent "open dispute" requests could both succeed. Mongoose builds the
  index on startup. A database that already holds two open disputes for one
  transfer fails that build. Resolve or withdraw the extra dispute, then
  restart.

Rollback: revert the controller change. Stored evidence keeps the same shape.

## #1401 Accessible error recovery for async forms

`src/hooks/useAsyncFormRecovery.ts`, used by `DisputeModal`:

- **Failure.** Focus moves to the `role="alert"` message (`tabIndex=-1`).
  Without this, focus is lost to `<body>` when the submit button is disabled
  while the request is in flight. The typed note is kept and the field's
  `aria-describedby` points at the message.
- **Retry.** The submit button reads "Try again". Each new failure moves focus
  to the alert again.
- **Authorization.** An error with `status` (or `response.status`) of 401/403
  asks the user to reconnect their wallet, without the "Try again" label.
- **Normal.** On success the success status replaces the form and no alert is
  shown.

Test: `src/test/a11y/regression/asyncFormRecovery.test.tsx`. Rollback: remove
the hook call. The form keeps its previous behaviour.

## #1402 Contributor seed fixtures for rare failures

`server/fixtures/rare-failures/*.json` are committed snapshots of the
generators in `server/src/services/rareFailureFixtureGenerator.ts`, one per
scenario, each with a fixed seed.

```bash
yarn --cwd server seed:rare-failures --check   # CI: exit 1 if a snapshot drifted
yarn --cwd server seed:rare-failures --write   # refresh after an intended generator change
```

In tests, `loadRareFailureSeedFixtures()` returns live fixtures whose
`expectedRecovery.assertFinalState` checks your recovery code.

Edge cases:

- **Drift.** A hand edit or a generator change makes the snapshot differ from
  its seed. That file is reported and not loaded.
- **Malformed JSON, an unknown scenario, or an empty directory** are each
  reported by file.
- **Interrupted `--write`.** Files are written to `.tmp` and renamed, so no
  half-written snapshot is left. Re-running is idempotent.
- **Authorization.** `--write` refuses to run when `APP_ENV`, `VERCEL_ENV` or
  `NODE_ENV` is `production`, `prod` or `mainnet`, the same list as
  `seed:preview`.

Rollback: delete the directory and the script entry. Nothing at runtime
depends on them.
