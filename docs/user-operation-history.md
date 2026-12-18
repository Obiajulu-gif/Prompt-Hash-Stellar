# User Operation History Specification & Visibility Rules

## Overview
The User Operation History framework provides users with a transparent audit log of their marketplace operations while strictly protecting maintainer diagnostic data and internal system details.

## Visibility & Access Control
- Users can view **only** operation events associated with their authenticated user/wallet identity (`userId === callingUserId`).
- Accessing another user's operation history is blocked with an `Unauthorized` error.

## Filtered Internal Events
Internal-only events are filtered out from user views:
- `MAINTAINER_FLAG`
- `SYSTEM_HEALTH_CHECK`
- `ADMIN_OVERRIDE`
- `INTERNAL_AUDIT`

## Metadata Redaction Rules
Internal metadata keys are automatically stripped from payload metadata before returning data to the client:
- `internalFlagReason`
- `maintainerNote`
- `internalNodeIp`
- `encryptionIv`
- `masterSeed`
- `adminToken`
- `databaseId`
- `rawQuery`
- `stackTrace`

## Deleted Records
Operations marked as deleted (`isDeleted: true`) are safely filtered out and excluded from query results.

## Deep Bounded Redaction & Secret Scrubbing (#1409)
- Metadata sanitization traverses nested objects and arrays with strict bounds (`maxDepth = 6`, `maxEntries = 100`, `maxStringLength = 2048`) and cycle protection (`[CIRCULAR]`) to prevent DoS from adversarial payloads.
- Sensitive keys matching internal or credential patterns (case-insensitive `secret`, `privateKey`, `seed`, `mnemonic`, `token`, `password`, `encryptedPrompt`, `wrappedKey`, `stackTrace`, `rawQuery`, `internalNodeIp`, etc.) are stripped completely.
- Free-text fields (`summary`, `failureReason`, and metadata string values) are scrubbed for:
  - Stellar secret seeds (`S[A-Z2-7]{55}`) -> `[REDACTED_SECRET]`
  - JWTs and `Bearer` tokens -> `[REDACTED_TOKEN]`
  - Database / Redis connection URIs -> `[REDACTED_URI]`
  - Private RFC1918 IPv4 addresses -> `[REDACTED_IP]`

## HTTP API & Authorization Paths
- `GET /api/operation-history/:userId` — Paginated redacted history (`page`, `limit <= 100`, `eventType`, `status`).
- `GET /api/operation-history/:userId/:operationId` — Single redacted operation lookup (returns `404` for missing, internal-only, or deleted operations to avoid existence leakage).
- Callers must present either a verified wallet session token bound to `:userId` or a verified admin token carrying `history:read`.
- Responses set `Cache-Control: no-store`.

## Edge Cases, Retry & Rollback Behavior
- **Transient read failures:** `queryOperationHistoryWithRetry` performs bounded exponential-backoff retries (default 3 attempts) and returns a sanitized `503 TRANSIENT_FAILURE` without exposing backend error details if all attempts fail.
- **Per-user memory cap:** In-memory user buckets are indexed in $O(1)$ per user and capped at `MAX_EVENTS_PER_USER` (1,000) to prevent unbounded growth.
- **Rollback / Migration:** All additions are additive and backward-compatible with `#923`. Removing the `/api/operation-history` mount rolls back HTTP exposure without affecting existing services or stored schemas.
