/**
 * Permission-change cache invalidation service (Issue #1404).
 *
 * Ensures that any permission, entitlement, capability grant, or maintainer
 * access mutation immediately invalidates derived authorization caches and
 * advances a bounded monotonic epoch so concurrent or degraded cache reads
 * fail closed instead of serving stale authorization decisions.
 *
 * Complexity:
 *   - Epoch lookup / bump: O(K) time where K <= 3 scopes, O(M) bounded space
 *     (LRU-evicted Map capped at `maxEntries`, default 5,000).
 *   - Cache invalidation: O(D * R) time where D is the deduplicated key/pattern
 *     count (bounded small constant per event) and R <= maxRetries.
 */

import {
  CACHE_KEYS,
  DEFAULT_TTL_SECONDS,
  cacheDelPatternStrict,
  cacheDelStrict,
  cacheGetJson,
  cacheSetJson,
} from "./cacheService";
import { recordAuditEvent } from "./auditTrail";
import { logger } from "./structuredLogger";

export type PermissionChangeType =
  | "entitlement_granted"
  | "entitlement_revoked"
  | "capability_granted"
  | "capability_revoked"
  | "maintainer_grant_issued"
  | "maintainer_grant_revoked"
  | "support_grant_issued"
  | "support_grant_revoked"
  | "role_changed"
  | "manual_invalidation";

export type PermissionCacheErrorCode =
  | "INVALID_EVENT"
  | "UNAUTHORIZED_INVALIDATION"
  | "CACHE_INVALIDATION_FAILED";

export class PermissionCacheInvalidationError extends Error {
  readonly code: PermissionCacheErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: PermissionCacheErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PermissionCacheInvalidationError";
    this.code = code;
    this.details = details;
  }
}

export interface PermissionChangeEvent {
  changeType: PermissionChangeType;
  /** Affected principal (wallet address, user ID, or admin subject). */
  subject?: string;
  /** Affected resource (e.g., promptId, grantId, or resource identifier). */
  resource?: string;
  /** Optional grant identifier for direct grant cache eviction. */
  grantId?: string;
  /** Optional grant namespace ("capability" | "maintainer" | "support"). */
  grantType?: string;
  /** Actor triggering the permission mutation or manual invalidation. */
  actor: string;
  /** Caller authorization context. "system" is used by internal mutation hooks. */
  callerType?: "system" | "admin" | "user";
  /** Admin scopes when callerType === "admin". */
  callerScopes?: readonly string[];
  /** Human-readable justification (recorded in audit/logs). */
  reason?: string;
  /** Optional correlation/request ID. */
  requestId?: string | null;
}

export interface PermissionCacheBackend {
  del: (...keys: string[]) => Promise<number>;
  delPattern: (pattern: string) => Promise<number>;
  getJson?: <T>(key: string) => Promise<T | null>;
  setJson?: <T>(key: string, value: T, ttlSeconds?: number) => Promise<void>;
}

export interface PermissionInvalidationOptions {
  /** Maximum attempts per target (default: 3). */
  maxRetries?: number;
  /** Initial backoff delay in ms (default: 15). */
  baseDelayMs?: number;
  /** Throw PermissionCacheInvalidationError when backend deletion still fails after retries. */
  throwOnFailure?: boolean;
  /** Record an audit trail entry for this invalidation (default: true for manual/admin). */
  recordAudit?: boolean;
  /** Injectable cache backend for testing/adapters. */
  backend?: PermissionCacheBackend;
  /** Injectable epoch registry instance. */
  epochRegistry?: PermissionEpochRegistry;
  /** Injectable sleep function for deterministic backoff tests. */
  sleep?: (ms: number) => Promise<void>;
}

export interface PermissionCacheInvalidationResult {
  ok: boolean;
  degraded: boolean;
  epoch: number;
  invalidatedKeys: string[];
  invalidatedPatterns: string[];
  failedTargets: Array<{ target: string; error: string }>;
  attempts: number;
  auditRecorded: boolean;
}

export interface CachedPermissionEnvelope<T> {
  value: T;
  epoch: number;
  cachedAt: number;
}

const DEFAULT_MAX_EPOCHS = 5_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 15;
const ALLOWED_ADMIN_INVALIDATION_SCOPES = new Set([
  "permissions:write",
  "entitlements:write",
  "cache:invalidate",
  "admin:write",
]);

function normalizeToken(value: string | undefined): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Bounded LRU monotonic epoch registry.
 *
 * Tracks per-scope permission versions in O(1) lookup/update and O(maxEntries)
 * memory. A global counter guarantees strict monotonicity even if an individual
 * scope key was evicted under extreme cardinality pressure (evicted scopes fall
 * back to `evictionFloorEpoch`, failing closed rather than accepting stale data).
 */
export class PermissionEpochRegistry {
  private readonly epochs = new Map<string, number>();
  private readonly maxEntries: number;
  private globalCounter = 0;
  private evictionFloorEpoch = 0;

  constructor(maxEntries: number = DEFAULT_MAX_EPOCHS) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError("maxEntries must be a positive safe integer");
    }
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.epochs.size;
  }

  get currentGlobalEpoch(): number {
    return this.globalCounter;
  }

  /** Returns the effective epoch for `scope` in O(1) time. */
  getEpoch(scope: string): number {
    const existing = this.epochs.get(scope);
    if (existing !== undefined) {
      // Refresh LRU order.
      this.epochs.delete(scope);
      this.epochs.set(scope, existing);
      return existing;
    }
    return this.evictionFloorEpoch;
  }

  /** Returns the maximum effective epoch across all provided scopes in O(K) time. */
  snapshotEpoch(scopes: readonly string[]): number {
    let maxEpoch = this.evictionFloorEpoch;
    for (const scope of scopes) {
      const val = this.getEpoch(scope);
      if (val > maxEpoch) maxEpoch = val;
    }
    return maxEpoch;
  }

  /** Advances the monotonic epoch for every scope in `scopes` in O(K) time. */
  bump(scopes: readonly string[]): number {
    this.globalCounter += 1;
    const nextEpoch = this.globalCounter;
    for (const scope of scopes) {
      if (!scope) continue;
      this.epochs.delete(scope);
      this.epochs.set(scope, nextEpoch);
      while (this.epochs.size > this.maxEntries) {
        const oldestEntry = this.epochs.entries().next().value as [string, number] | undefined;
        if (!oldestEntry) break;
        const [oldestKey, oldestEpoch] = oldestEntry;
        this.epochs.delete(oldestKey);
        if (oldestEpoch > this.evictionFloorEpoch) {
          this.evictionFloorEpoch = oldestEpoch;
        }
      }
    }
    return nextEpoch;
  }

  /** True only when `cachedEpoch` is at least as fresh as every relevant scope epoch. */
  isFresh(cachedEpoch: number, scopes: readonly string[]): boolean {
    if (!Number.isFinite(cachedEpoch)) return false;
    return cachedEpoch >= this.snapshotEpoch(scopes);
  }

  reset(): void {
    this.epochs.clear();
    this.globalCounter = 0;
    this.evictionFloorEpoch = 0;
  }
}

export const globalPermissionEpochRegistry = new PermissionEpochRegistry();

/** Builds the canonical epoch scope keys for a subject/resource/grant tuple. */
export function buildPermissionEpochScopes(input: {
  subject?: string;
  resource?: string;
  grantId?: string;
}): string[] {
  const scopes: string[] = [];
  const subject = normalizeToken(input.subject);
  const resource = typeof input.resource === "string" ? input.resource.trim() : "";
  const grantId = typeof input.grantId === "string" ? input.grantId.trim() : "";

  if (subject) scopes.push(`subject:${subject}`);
  if (resource) scopes.push(`resource:${resource}`);
  if (subject && resource) scopes.push(`pair:${subject}:${resource}`);
  if (grantId) scopes.push(`grant:${grantId}`);
  return scopes;
}

/**
 * Pure authorization gate for permission cache invalidation requests.
 *
 * - `system` callers: internal mutation hooks (entitlements, grants) are allowed.
 * - `admin` callers: must hold an explicit permission/cache invalidation scope.
 * - `user` callers: may only invalidate their own subject cache (never cross-subject
 *   or resource-wide wildcards).
 */
export function authorizePermissionCacheInvalidation(event: PermissionChangeEvent): void {
  const actor = normalizeToken(event.actor);
  const subject = normalizeToken(event.subject);
  const resource = typeof event.resource === "string" ? event.resource.trim() : "";
  const grantId = typeof event.grantId === "string" ? event.grantId.trim() : "";

  if (!actor) {
    throw new PermissionCacheInvalidationError(
      "UNAUTHORIZED_INVALIDATION",
      "Actor identity is required to invalidate permission caches.",
    );
  }

  if (!subject && !resource && !grantId) {
    throw new PermissionCacheInvalidationError(
      "INVALID_EVENT",
      "At least one of subject, resource, or grantId is required for cache invalidation.",
    );
  }

  const callerType = event.callerType ?? "system";
  if (callerType === "system") {
    return;
  }

  if (callerType === "admin") {
    const scopes = event.callerScopes ?? [];
    const hasScope = scopes.some((scope) => ALLOWED_ADMIN_INVALIDATION_SCOPES.has(scope));
    if (!hasScope) {
      throw new PermissionCacheInvalidationError(
        "UNAUTHORIZED_INVALIDATION",
        "Admin caller lacks required scope to invalidate permission caches.",
        { actor },
      );
    }
    return;
  }

  // callerType === "user": strictly self-scoped only.
  if (!subject || subject !== actor || (resource && resource === "*")) {
    throw new PermissionCacheInvalidationError(
      "UNAUTHORIZED_INVALIDATION",
      "Users may only invalidate their own permission caches.",
      { actor, subject },
    );
  }
}

/**
 * Computes deduplicated direct cache keys and wildcard patterns affected by
 * a permission change event in O(1) time.
 */
export function resolveAffectedPermissionCacheTargets(event: PermissionChangeEvent): {
  keys: string[];
  patterns: string[];
} {
  const keys = new Set<string>();
  const patterns = new Set<string>();

  const subject = normalizeToken(event.subject);
  const resource = typeof event.resource === "string" ? event.resource.trim() : "";
  const grantId = typeof event.grantId === "string" ? event.grantId.trim() : "";
  const grantType = typeof event.grantType === "string" ? event.grantType.trim() : "";

  if (subject && resource) {
    keys.add(CACHE_KEYS.entitlementDecision(resource, subject));
    keys.add(CACHE_KEYS.permissionDecision(subject, resource));
  }
  if (subject) {
    patterns.add(CACHE_KEYS.entitlementUserPattern(subject));
    patterns.add(CACHE_KEYS.subjectPermissionsPattern(subject));
    patterns.add(CACHE_KEYS.grantSubjectPattern(subject));
  }
  if (resource) {
    patterns.add(CACHE_KEYS.entitlementDecisionPattern(resource));
    patterns.add(CACHE_KEYS.resourcePermissionsPattern(resource));
  }
  if (grantId && grantType) {
    keys.add(CACHE_KEYS.grantDecision(grantType, grantId));
  } else if (grantId) {
    patterns.add(`grant:*:${grantId}`);
  }

  return {
    keys: Array.from(keys),
    patterns: Array.from(patterns),
  };
}

async function runWithBoundedRetry(
  work: () => Promise<unknown>,
  maxRetries: number,
  baseDelayMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<{ ok: boolean; attempts: number; error?: string }> {
  let attempts = 0;
  let lastError = "";
  const totalAttempts = Math.max(1, maxRetries);

  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    attempts = attempt;
    try {
      await work();
      return { ok: true, attempts };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (attempt < totalAttempts) {
        const delayMs = baseDelayMs * 2 ** (attempt - 1);
        await sleep(delayMs);
      }
    }
  }

  return { ok: false, attempts, error: lastError };
}

/**
 * Invalidate permission/entitlement caches after a permission mutation.
 *
 * Order of operations (fail-closed):
 *   1. Validate input and caller authorization (denies without mutating state).
 *   2. Advance monotonic epoch immediately so in-flight or concurrent reads fail
 *      closed even before remote cache deletion completes.
 *   3. Evict direct keys and patterns with bounded exponential-backoff retries.
 *   4. Record audit event when enabled (default for manual/admin invalidations).
 */
export async function invalidatePermissionCaches(
  event: PermissionChangeEvent,
  options: PermissionInvalidationOptions = {},
): Promise<PermissionCacheInvalidationResult> {
  authorizePermissionCacheInvalidation(event);

  const registry = options.epochRegistry ?? globalPermissionEpochRegistry;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const sleep = options.sleep ?? defaultSleep;
  const backend: PermissionCacheBackend = options.backend ?? {
    del: cacheDelStrict,
    delPattern: cacheDelPatternStrict,
  };

  const epochScopes = buildPermissionEpochScopes({
    subject: event.subject,
    resource: event.resource,
    grantId: event.grantId,
  });
  const epoch = registry.bump(epochScopes);

  const { keys, patterns } = resolveAffectedPermissionCacheTargets(event);
  const failedTargets: Array<{ target: string; error: string }> = [];
  let maxAttemptsUsed = 0;

  if (keys.length > 0) {
    const res = await runWithBoundedRetry(
      () => backend.del(...keys),
      maxRetries,
      baseDelayMs,
      sleep,
    );
    maxAttemptsUsed = Math.max(maxAttemptsUsed, res.attempts);
    if (!res.ok) {
      for (const key of keys) {
        failedTargets.push({ target: key, error: res.error ?? "delete_failed" });
      }
    }
  }

  for (const pattern of patterns) {
    const res = await runWithBoundedRetry(
      () => backend.delPattern(pattern),
      maxRetries,
      baseDelayMs,
      sleep,
    );
    maxAttemptsUsed = Math.max(maxAttemptsUsed, res.attempts);
    if (!res.ok) {
      failedTargets.push({ target: pattern, error: res.error ?? "pattern_delete_failed" });
    }
  }

  const degraded = failedTargets.length > 0;
  const ok = !degraded;

  if (degraded) {
    logger.warn("Permission cache invalidation degraded; monotonic epoch advanced", {
      action: "permissionCacheInvalidation",
      changeType: event.changeType,
      epoch,
      failedTargets,
      attempts: maxAttemptsUsed,
      requestId: event.requestId ?? undefined,
    });
  } else {
    logger.info("Permission caches invalidated", {
      action: "permissionCacheInvalidation",
      changeType: event.changeType,
      epoch,
      invalidatedEntryCount: keys.length,
      invalidatedPatternCount: patterns.length,
      attempts: maxAttemptsUsed,
      requestId: event.requestId ?? undefined,
    });
  }

  const shouldAudit =
    options.recordAudit ??
    (event.callerType === "admin" || event.changeType === "manual_invalidation");
  let auditRecorded = false;
  if (shouldAudit) {
    try {
      await recordAuditEvent({
        action: "admin_config_change",
        result: ok ? "success" : "failure",
        actor: event.actor,
        target: event.resource ?? event.grantId ?? event.subject ?? "permission_cache",
        targetType: "system",
        requestId: event.requestId ?? null,
        reason: event.reason ?? `permission_cache_invalidation:${event.changeType}`,
        metadata: {
          changeType: event.changeType,
          epoch,
          invalidatedEntryCount: keys.length,
          invalidatedPatternCount: patterns.length,
          degraded,
        },
      });
      auditRecorded = true;
    } catch (err) {
      logger.warn("Failed to record permission cache invalidation audit event", {
        action: "permissionCacheInvalidation",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const result: PermissionCacheInvalidationResult = {
    ok,
    degraded,
    epoch,
    invalidatedKeys: keys,
    invalidatedPatterns: patterns,
    failedTargets,
    attempts: maxAttemptsUsed,
    auditRecorded,
  };

  if (degraded && options.throwOnFailure) {
    throw new PermissionCacheInvalidationError(
      "CACHE_INVALIDATION_FAILED",
      `Failed to invalidate ${failedTargets.length} permission cache target(s) after ${maxAttemptsUsed} attempt(s).`,
      { epoch, failedTargets },
    );
  }

  return result;
}

/**
 * Stores a permission/entitlement decision stamped with the current epoch.
 */
export async function setCachedPermissionDecision<T>(
  params: {
    key: string;
    subject?: string;
    resource?: string;
    grantId?: string;
    ttlSeconds?: number;
  },
  value: T,
  options: {
    backend?: Pick<PermissionCacheBackend, "setJson">;
    epochRegistry?: PermissionEpochRegistry;
  } = {},
): Promise<number> {
  const registry = options.epochRegistry ?? globalPermissionEpochRegistry;
  const scopes = buildPermissionEpochScopes(params);
  const epoch = registry.snapshotEpoch(scopes);
  const envelope: CachedPermissionEnvelope<T> = {
    value,
    epoch,
    cachedAt: Date.now(),
  };
  const setJson = options.backend?.setJson ?? cacheSetJson;
  await setJson(params.key, envelope, params.ttlSeconds ?? DEFAULT_TTL_SECONDS);
  return epoch;
}

/**
 * Reads an epoch-stamped permission decision.
 *
 * Fail-closed: if the stored epoch lags behind the current monotonic epoch for
 * any relevant scope (subject, resource, pair, or grant), the stale entry is
 * rejected and `null` is returned so the caller recomputes from the source of truth.
 */
export async function getCachedPermissionDecision<T>(
  params: {
    key: string;
    subject?: string;
    resource?: string;
    grantId?: string;
  },
  options: {
    backend?: Pick<PermissionCacheBackend, "getJson" | "del">;
    epochRegistry?: PermissionEpochRegistry;
  } = {},
): Promise<T | null> {
  const registry = options.epochRegistry ?? globalPermissionEpochRegistry;
  const getJson = options.backend?.getJson ?? cacheGetJson;
  const envelope = await getJson<CachedPermissionEnvelope<T>>(params.key);
  if (!envelope || typeof envelope !== "object" || typeof envelope.epoch !== "number") {
    return null;
  }

  const scopes = buildPermissionEpochScopes(params);
  if (!registry.isFresh(envelope.epoch, scopes)) {
    const del = options.backend?.del ?? cacheDelStrict;
    await del(params.key).catch(() => undefined);
    return null;
  }

  return envelope.value;
}
