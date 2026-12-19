# Permission-Aware Export with Field Redaction (Issue #1117)

## Overview

`PermissionAwareExportService` (`server/src/services/permissionAwareExport.ts`) provides role- and scope-aware data exports with deterministic field redaction, pseudonymization, secret stripping, idempotent retries, and rollback on persistence failure.

## Field Classification & Redaction Matrix

| Field Category | Examples | `external_minimal` | `support_redacted` | `compliance_pseudonymized` | `owner_full` | `admin_full` |
| --- | --- | --- | --- | --- | --- | --- |
| Secrets (`NEVER_EXPORT_SECRET_FIELDS`) | `encryptedPrompt`, `privateKey`, `apiSecret`, `sessionToken` | Dropped | Dropped | Dropped | Dropped | Dropped |
| PII (`PII_FIELDS`) | `ownerWallet`, `buyerWallet`, `email`, `clientIp` | `[REDACTED]` | Pseudonymized | Pseudonymized | Kept | Kept (requires `exports:pii`) |
| Financial (`FINANCIAL_FIELDS`) | `payoutAmountStroops`, `platformFeeStroops`, `taxId` | `[REDACTED]` | `[REDACTED]` | Kept (requires `exports:financial`) | Kept | Kept (requires `exports:financial`) |
| Owner Integrity (`OWNER_INTEGRITY_FIELDS`) | `contentHash`, `internalNotes` | `[REDACTED]` | `[REDACTED]` | `[REDACTED]` | Kept | Kept |
| Public Metadata | `promptId`, `title`, `category`, `lifecycleState` | Kept | Kept | Kept | Kept | Kept |

## Authorization & No-Silent-Downgrade Policy

- Requesting a profile above the caller's role or scopes throws `PermissionAwareExportError` (`403`, `EXPORT_PROFILE_FORBIDDEN` or `EXPORT_UNAUTHORIZED`).
- Callers are **never** silently downgraded to a lower profile, ensuring policy violations are immediately visible and auditable.
- Owners may only export their own `targetUserId`; cross-user access requires an authorized non-owner role.

## Failure, Retry, and Rollback Behavior

- If `persistArtifact` throws a transient error, `rollbackArtifact(exportId)` is invoked immediately so no partial or unverified artifact is published.
- Retrying with the same `idempotencyKey` after a failure cleanly re-runs redaction and persistence.
- Retrying with the same `idempotencyKey` after completion replays the exact persisted artifact (`replayed: true`) with identical `integrityChecksum`.

## Contract Preservation

- Existing `exportService.ts`, `exportRoutes.ts`, and `auditExportRedaction.ts` APIs remain completely intact and backwards-compatible.
