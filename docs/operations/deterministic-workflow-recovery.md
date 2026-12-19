# Deterministic Workflow Recovery (Issue #1116)

## Overview

Multi-step marketplace operations (prompt purchase, prompt publishing, escrow release, entitlement sync) cross non-transactional boundaries between MongoDB checkpoints and external services (Soroban RPC, Horizon, outbound webhooks).

`DeterministicWorkflowRunner` (`server/src/services/workflowRecoveryHarness.ts`) and its Vitest suite (`server/src/tests/workflowDeterministicRecovery.test.ts`) verify that interrupted workflows recover deterministically to the exact same canonical state and business fingerprint as uninterrupted runs, with strictly at-most-once external side effects.

## Canonical States

Preserves the 5 canonical recovery states from `OperationRecoveryService`:

- `PENDING` — workflow initialized, not yet terminal
- `RETRYABLE` — interrupted by a transient fault or ambiguous timeout; safe to resume or reconcile
- `FAILED` — terminal non-retryable failure (with compensating rollback applied to reversible prior steps)
- `RESOLVED` — all steps committed deterministically
- `MANUALLY_REVIEWED` — retry budget exhausted; requires maintainer override

## Interruption Boundaries & Recovery Behavior

| Interruption Type | Local Checkpoint | Remote Ledger | Recovery Path |
| --- | --- | --- | --- |
| `PRE_DISPATCH_ERROR` | `FAILED` (`RETRYABLE`) | Not executed | Safe to call `retry()` directly |
| `AMBIGUOUS_TIMEOUT` | `AMBIGUOUS` (`RETRYABLE`) | May have committed | `retry()` is blocked until `reconcileAmbiguousStep()` inspects the remote reference; if committed remotely, local checkpoint promotes to `COMMITTED` without re-dispatch |
| `POST_COMMIT_CRASH` | `PENDING` (`RETRYABLE`) | Committed | `retry()` detects existing remote `externalReference` and replays committed output without duplicating the external side effect |
| `NON_RETRYABLE_ERROR` | `FAILED` | Not executed | Invokes compensating rollback handlers in reverse order for reversible prior steps; marks workflow `FAILED` |

## Authorization Rules

- **Initiate / Retry / Reconcile**: Allowed for the initiating `ownerId` or a maintainer holding `recovery:retry` or `recovery:override`.
- **Force Resolve**: Restricted strictly to maintainers holding `recovery:override`.
- **Denied Calls**: Unauthorized callers receive `WORKFLOW_UNAUTHORIZED`, leave workflow state untouched, and append an `AUTH_DENIED` entry to `auditLog`.

## Contract Preservation

- Existing `OperationRecoveryService` and `durableSideEffectCheckpoint` APIs and MongoDB models are completely unchanged.
- All new functionality is additive and pure-TypeScript, runnable offline via Vitest.
