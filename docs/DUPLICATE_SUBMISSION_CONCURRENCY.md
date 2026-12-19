# Duplicate-Submission Concurrency Coverage (#1357)

## Overview
Duplicate-submission protection relies on the durable `(scope, key)` unique index in `IdempotencyRecord` combined with `requireIdempotency` / `createIdempotencyMiddleware`. This slice adds deterministic, zero-skip concurrency tests and an actor-scoped middleware factory.

## Key Additions
- `server/src/middleware/idempotency.ts`
  - `createIdempotencyMiddleware({ getActor })`: wraps `requireIdempotency` so routes can scope idempotency keys per authenticated actor (e.g., wallet address or admin subject) without breaking the existing `requireIdempotency` middleware signature.
- `server/src/tests/duplicateSubmissionConcurrency.test.ts`
  - Exercises real Express middleware and HTTP transport against an atomic unique-index-enforcing store (throwing `E11000` on concurrent duplicates).

## Edge Cases & Recovery / Retry Behavior
- **Concurrent in-flight storm**: Only one caller acquires the unique `(scope, key)` lock and executes the handler. Concurrent duplicates receive `409 IDEMPOTENCY_REQUEST_IN_PROGRESS`. Once the winner settles, retrying with the same key returns `Idempotent-Replayed: true` and the exact original JSON object (no double-encoding).
- **Payload mismatch**: Reusing an `Idempotency-Key` with a different request payload returns `409 IDEMPOTENCY_KEY_CONFLICT` without re-executing the handler.
- **Handler 5xx failure**: Failed responses are persisted with `status: "failed"` and replayed deterministically so clients must generate a fresh key when intentionally re-submitting after a failure, preventing double side effects.
- **Transient idempotency-store outage**: If `IdempotencyRecord.create` fails with a non-duplicate error, the request fails before reaching the handler (`500`), allowing safe retry with the same key once the database recovers.
- **Expired key**: Returns `409 IDEMPOTENCY_KEY_EXPIRED`; regenerating a fresh `Idempotency-Key` succeeds cleanly.
- **Authorization isolation**: Auth middleware (`401`/`403`) runs ahead of the idempotency gate so unauthorized callers never poison a key. Actor-scoped keys ensure two distinct principals submitting the same `Idempotency-Key` concurrently never collide or leak responses.

## Backwards Compatibility
`requireIdempotency` and `idempotencyService` contracts remain unchanged; `createIdempotencyMiddleware` is strictly additive.
