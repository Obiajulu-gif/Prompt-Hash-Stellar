# Source-to-Cache State Reconciliation (Issue #1118)

## Overview

`reconcileSourceAndCache` (`server/src/services/cacheReconciliationService.ts`) reconciles authoritative source snapshots against Redis/local cache entries, extending the detection primitives in `staleCacheService.ts` with idempotent repair, orphan eviction, bounded retries, and fail-closed rollback.

## Drift Taxonomy

| Drift Reason | Meaning | Action (`dryRun: false`) |
| --- | --- | --- |
| `healthy` | Source and cache versions + checksums match (or both absent) | `skipped` |
| `version_mismatch` | Cached version differs from source version | `refreshed` from source |
| `checksum_mismatch` | Versions match, but canonical payload checksum differs | `refreshed` from source |
| `missing_cache` | Source exists, cache entry absent | `refreshed` (if `hydrateMissing: true`) or `skipped` |
| `orphan_cache` | Source was deleted/archived, cache entry still present | `evicted` (`cache.del`) |

## Retry & Fail-Closed Rollback Behavior

- Each cache mutation (`setJson` / `del`) is retried up to `maxRetries` times on transient cache errors.
- If a refresh fails after exhausting retries, the reconciler attempts a **fail-closed eviction rollback** (`cache.del(key)`), setting `rolledBackByEviction: true` so stale or unauthorized state (especially `entitlement:*` keys) is never served after a failed write.

## Authorization & Key Allow-List

- `dryRun: true` requires `health:read` or `cache:reconcile`.
- `dryRun: false` (mutating reconciliation) requires `cache:reconcile`.
- Keys outside `ALLOWED_RECONCILE_KEY_PREFIXES` are rejected with `RECONCILE_INVALID_KEY` (`400`) before any cache I/O occurs.

## Contract Preservation

- Existing `staleCacheService.ts` functions (`detectStaleCache`, `isCacheStale`, `buildPromptSourceVersions`) and `GET /api/stale-cache/detect` routes remain untouched.
- Adds `POST /api/stale-cache/reconcile` for authorized operators.
