# Operation Recovery Framework (Issue #831)

## Overview
The Operation Recovery Framework provides deterministic checkpointing and safe recovery flows for multi-step marketplace operations in Prompt Hash Stellar (prompt purchases, mints, escrow releases, and payouts).

## Multi-Step State Flow
Each operation moves through deterministic states:
1. `INITIALIZED`: Idempotency token registered, inputs validated.
2. `PREVALIDATED`: Balances, entitlements, and prompt eligibility checked.
3. `ONCHAIN_SUBMITTED`: Transaction broadcast to Soroban/Stellar network with recorded `txHash`.
4. `CONFIRMED`: On-chain confirmation received, database state finalized.
5. `RECOVERABLE`: Interrupted operation evaluated; safe to resume from checkpoint without duplicate side effects.
6. `FAILED` / `ABANDONED`: Terminal failure with automated rollback or maintainer manual review.

## Maintainer Diagnostics
Maintainers can detect stuck or orphaned operations using:
```typescript
import { OperationRecoveryService } from "../services/operationRecoveryService";

// Find operations stuck for more than 30 minutes
const stuckOps = await OperationRecoveryService.findStuckOperations(30);

// Resolve with maintainer action
await OperationRecoveryService.forceResolveOperation(
  operationId,
  "MARK_CONFIRMED",
  maintainerId,
  "Verified on-chain via block explorer"
);
```

## End-to-End Partial Failure Recovery Matrix (Issue #1405)
Automated E2E verification lives in `server/src/tests/e2ePartialFailureRecovery.test.ts` and exercises real MongoDB persistence, Express HTTP routes (`/api/recovery/*`, `/api/operation-history/*`), durable external side-effect checkpoints, permission cache invalidation, and redacted user-visible operation history.

| Failure Mode | Stellar / System Semantics | Safe Recovery / Rollback Behavior |
|---|---|---|
| Pre-broadcast or `TRY_AGAIN_LATER` RPC response | Sequence number not consumed; envelope not committed | Checkpoint transitions to `FAILED` / `RETRYABLE`; retry reuses the exact same deterministic `externalReference` without double-submitting. |
| Post-commit downstream DB/projection failure | Soroban tx already `COMMITTED` on ledger | Replay hits `COMMITTED` side-effect checkpoint (`outcome: "replayed"`, 0 duplicate broadcasts), completes local projection, invalidates permission caches, and marks operation `RESOLVED`. |
| Ambiguous transport error (`ETIMEDOUT` / `ECONNRESET`) or crashed worker lease expiry | Outcome unknown on Stellar network | Quarantined as `AMBIGUOUS`; blind automatic retries are blocked (`SIDE_EFFECT_AMBIGUOUS`). Operator checks `getTransaction` on Stellar RPC and reconciles as `COMMITTED` (replay) or `NOT_APPLIED` after `maxTime` expiry (safe retry). |
| Permanent downstream failure after an earlier committed side effect | Requires compensation | `rollbackSideEffect` runs compensating action; checkpoint only moves to `ROLLED_BACK` if compensation succeeds (keeps `COMMITTED` on rollback failure so rollback is safely retryable), invalidates affected permission caches, and blocks reuse of rolled-back references. |
| Unauthorized caller / retry-budget exhaustion | Cross-wallet retry or missing admin scope; `retryCount >= maxRetries` | Fails closed (`403` / `401`) without mutating checkpoint state; exhausted retries transition to `MANUALLY_REVIEWED` and surface in `GET /api/recovery/stuck` for audited maintainer intervention. |
