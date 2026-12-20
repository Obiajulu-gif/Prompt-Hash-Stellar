# Bounded Cache Invalidation (#1356)

## Overview
Bounded cache invalidation caps how many cache keys can be scanned and evicted in a single operation across both the in-process `BoundedCache` LRU layer and Redis (`cacheService.invalidateCacheBounded`), and exposes an admin-authorized HTTP endpoint (`POST /api/stale-cache/invalidate`).

## Components
- `server/src/services/boundedCache.ts`
  - `BoundedCache.invalidateBounded(predicate, { maxInvalidations, maxScanned })`: enforces explicit scan and eviction caps and reports `{ invalidated, invalidatedKeys, scanned, truncated }`.
  - `BoundedCache.invalidateKeysBounded(keys, { maxKeys })`: deduplicates keys and evicts at most `maxKeys`.
- `server/src/services/cacheService.ts`
  - `invalidateCacheBounded({ keys, pattern, maxKeys, maxRetries, retryDelayMs })`:
    - Default `maxKeys = 250`, hard cap `MAX_INVALIDATION_KEYS_CAP = 1000`.
    - Always evicts local LRU entries first so local state never serves stale values during remote retries or outages.
    - Uses bounded Redis `SCAN` (or sliced `KEYS` fallback) and retries transient Redis `DEL` failures with backoff.
- `server/src/routes/staleCacheRoutes.ts`
  - `POST /api/stale-cache/invalidate` guarded by `requireAdminScope("cache:write")`.
  - Enforces `ALLOWED_STALE_CACHE_KEY_PREFIXES` and rejects bare wildcard `*`.

## Edge Cases & Recovery / Rollback
- **Truncated batches**: When more matching keys exist than `maxKeys`, the response returns `status: "partial"` and `truncated: true`. Re-running the same request drains remaining entries safely because already-evicted keys are no longer present.
- **In-flight loads**: `BoundedCache.invalidateBounded` deletes matching entries from the `pending` map so stale async `getOrLoad` results are never written back after invalidation.
- **Remote Redis outage**: Local entries are still invalidated; if retries exhaust, `invalidateCacheBounded` returns `status: "failed"` and the HTTP route responds with `503` and `Retry-After: 10`. Retrying is idempotent and safe.
- **Entitlement keys**: `entitlement:*` keys never fall back to the local cache (`canUseLocalFallback` returns `false`), preserving fail-closed authorization semantics.

## Backwards Compatibility
All existing `BoundedCache` methods (`get`, `set`, `inspect`, `invalidate`, `invalidateWhere`, `clear`, `getOrLoad`) and `cacheService` functions (`cacheGet`, `cacheSet`, `cacheDel`, `cacheDelPattern`, `invalidatePromptCaches`) retain their existing signatures and behavior.
