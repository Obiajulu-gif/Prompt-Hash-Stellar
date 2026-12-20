# Feature Rollout Guardrails (#1359)

## Overview
Extends `flagRolloutGuard.ts` and `featureFlagRoutes.ts` with production ramp-velocity limits, staging-soak + minimum sample-size checks, and post-rollback cooldown enforcement while preserving all existing API contracts.

## Guardrails
- **Error-rate, P1 incident, and invariant checks**: Breaching `maxErrorRate` (default 5%), active `p1Incident`, or `invariantViolations > 0` blocks the rollout (`allow: false`) and flags `requireRollback: true` (`recommendedAction: "rollback"`).
- **Production step-size limit**: When `previousRolloutPercentage` is known (loaded automatically in `PATCH /api/flags/:name`), production increases exceeding `maxProductionStepIncrease` (default 25%) are blocked with `409` (`recommendedAction: "hold"`). Decreases (reducing blast radius) are always allowed.
- **Staging soak & sample size**: High-risk scopes (`settlement`, `payouts`, `global`) cannot exceed `maxDirectProductionPercent` (default 10%) in production unless `stagingSoaked: true` and `sampleSize >= minSampleSize` (default 50, when provided).
- **Rollback cooldown**: Re-enabling a flag in production within `rollbackCooldownMs` (default 15 minutes) of `lastRollbackAtMs` is blocked; rolling back to `0%` remains permitted.

## Edge Cases & Recovery / Rollback
- **Audit store outage during normal rollout**: `PATCH /api/flags/:name` rolls back the flag mutation and returns `503` with `Retry-After: 30` and `rolledBack: true`. Retrying succeeds once the audit store recovers.
- **Emergency kill-switch (`POST /api/flags/:name/emergency-disable`)**: Uses `requireEvidence: false` so an audit-store outage never blocks disabling a broken flag, and runs `verifyRollback` to report whether the disable and invariant evidence are verified.
- **Authorization**: Both `PATCH /api/flags/:name` and `POST /api/flags/:name/emergency-disable` require `requireAdminScope("flags:write")`. Unauthenticated or `flags:read` tokens are rejected with `401`.

## Backwards Compatibility
All new `RolloutRequest`, `GuardSignals`, and `GuardThresholds` fields are optional with safe defaults; existing callers of `evaluateRolloutGuard` and `featureFlagRoutes` continue to work unchanged.
