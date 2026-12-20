/**
 * Source-to-Cache State Reconciliation Service (Issue #1118).
 *
 * Compares authoritative source records against cached entries, detects drift
 * (version mismatch, digest mismatch, missing cache, or orphaned/deleted source),
 * and executes deterministic, idempotent reconciliation with:
 *
 * - Dry-run planning mode (no cache mutations)
 * - Bounded retry on transient cache failures
 * - Fail-closed eviction rollback when refresh fails (especially critical for
 *   `entitlement:*` keys so stale authorization decisions are never served)
 * - Strict caller scope authorization and allow-listed cache key prefixes
 */

import { createHash } from "node:crypto";
import { canonicalJson } from "./canonicalSerialization";
import {
  cacheGetJson,
  cacheSetJson,
  cacheDel,
  DEFAULT_TTL_SECONDS,
} from "./cacheService";
import { logger } from "./structuredLogger";

export const CACHE_RECONCILE_READ_SCOPE = "health:read";
export const CACHE_RECONCILE_WRITE_SCOPE = "cache:reconcile";

export const ALLOWED_RECONCILE_KEY_PREFIXES = [
  "prompts:detail:",
  "prompts:metadata:",
  "prompts:list:",
  "prompts:all:",
  "prompts:categories",
  "prompts:featured:",
  "search:suggestions:",
  "search:signals:",
  "entitlement:",
] as const;

export type DriftReason =
  | "healthy"
  | "version_mismatch"
  | "checksum_mismatch"
  | "missing_cache"
  | "orphan_cache";

export type ReconcileAction = "skipped" | "refreshed" | "evicted" | "failed";

export interface SourceStateSnapshot {
  key: string;
  /** Null or `deleted: true` indicates source was deleted/archived and cache must be evicted. */
  exists: boolean;
  version?: string | number;
  payload?: Record<string, unknown>;
  ttlSeconds?: number;
}

export interface CachedStateEnvelope {
  version?: string | number;
  checksum?: string;
  payload?: Record<string, unknown>;
  cachedAt?: string;
}

export interface CacheAdapter {
  getJson<T>(key: string): Promise<T | null>;
  setJson<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  del(...keys: string[]): Promise<void>;
}

export interface ReconcileActor {
  actorId: string;
  scopes: readonly string[];
}

export interface ReconcileOptions {
  actor: ReconcileActor;
  dryRun?: boolean;
  maxRetries?: number;
  /** When true, missing cache entries are hydrated from source; otherwise only drifted/orphan keys are touched. */
  hydrateMissing?: boolean;
  cache?: CacheAdapter;
}

export interface ReconcileEntryReport {
  key: string;
  drift: DriftReason;
  action: ReconcileAction;
  attempts: number;
  rolledBackByEviction: boolean;
  sourceVersion?: string | number;
  cachedVersion?: string | number;
  error?: string;
}

export interface CacheReconciliationReport {
  reconciledAt: string;
  dryRun: boolean;
  actorId: string;
  totalInspected: number;
  healthy: number;
  refreshed: number;
  evicted: number;
  skipped: number;
  failed: number;
  entries: ReconcileEntryReport[];
}

export type CacheReconciliationErrorCode =
  | "RECONCILE_UNAUTHORIZED"
  | "RECONCILE_INVALID_KEY";

export class CacheReconciliationError extends Error {
  constructor(
    readonly code: CacheReconciliationErrorCode,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "CacheReconciliationError";
  }
}

const defaultCacheAdapter: CacheAdapter = {
  getJson: cacheGetJson,
  setJson: cacheSetJson,
  del: cacheDel,
};

export function isAllowedReconcileKey(key: string): boolean {
  return ALLOWED_RECONCILE_KEY_PREFIXES.some((prefix) =>
    key.startsWith(prefix),
  );
}

export function computeSourceChecksum(
  payload: Record<string, unknown> | undefined,
): string {
  return createHash("sha256")
    .update(canonicalJson(payload ?? null))
    .digest("hex");
}

function assertReconcileAuthorized(
  actor: ReconcileActor,
  dryRun: boolean,
): void {
  if (!actor.actorId) {
    throw new CacheReconciliationError(
      "RECONCILE_UNAUTHORIZED",
      401,
      "Authenticated actorId is required for cache reconciliation",
    );
  }
  const scopes = new Set(actor.scopes);
  if (dryRun) {
    if (
      !scopes.has(CACHE_RECONCILE_READ_SCOPE) &&
      !scopes.has(CACHE_RECONCILE_WRITE_SCOPE)
    ) {
      throw new CacheReconciliationError(
        "RECONCILE_UNAUTHORIZED",
        403,
        `Dry-run reconciliation requires ${CACHE_RECONCILE_READ_SCOPE} or ${CACHE_RECONCILE_WRITE_SCOPE} scope`,
      );
    }
    return;
  }

  if (!scopes.has(CACHE_RECONCILE_WRITE_SCOPE)) {
    throw new CacheReconciliationError(
      "RECONCILE_UNAUTHORIZED",
      403,
      `Mutating cache reconciliation requires ${CACHE_RECONCILE_WRITE_SCOPE} scope`,
    );
  }
}

function classifyDrift(
  source: SourceStateSnapshot,
  cached: CachedStateEnvelope | null,
): DriftReason {
  if (!source.exists) {
    return cached ? "orphan_cache" : "healthy";
  }

  if (!cached) {
    return "missing_cache";
  }

  if (
    source.version !== undefined &&
    String(cached.version ?? "") !== String(source.version)
  ) {
    return "version_mismatch";
  }

  if (source.payload !== undefined) {
    const expectedChecksum = computeSourceChecksum(source.payload);
    const cachedChecksum =
      cached.checksum ?? computeSourceChecksum(cached.payload);
    if (cachedChecksum !== expectedChecksum) {
      return "checksum_mismatch";
    }
  }

  return "healthy";
}

async function withRetries(
  fn: () => Promise<void>,
  maxRetries: number,
): Promise<{ ok: boolean; attempts: number; error?: string }> {
  let attempts = 0;
  let lastError: string | undefined;
  const totalAttempts = Math.max(1, maxRetries + 1);

  for (let i = 0; i < totalAttempts; i += 1) {
    attempts += 1;
    try {
      await fn();
      return { ok: true, attempts };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: false, attempts, error: lastError };
}

/**
 * Reconciles a batch of authoritative source snapshots against the cache.
 */
export async function reconcileSourceAndCache(
  snapshots: readonly SourceStateSnapshot[],
  options: ReconcileOptions,
): Promise<CacheReconciliationReport> {
  const dryRun = options.dryRun ?? false;
  const maxRetries = options.maxRetries ?? 2;
  const hydrateMissing = options.hydrateMissing ?? true;
  const cache = options.cache ?? defaultCacheAdapter;

  assertReconcileAuthorized(options.actor, dryRun);

  for (const snap of snapshots) {
    if (!isAllowedReconcileKey(snap.key)) {
      throw new CacheReconciliationError(
        "RECONCILE_INVALID_KEY",
        400,
        `Cache key "${snap.key}" is outside the reconciliation allow-list`,
      );
    }
  }

  const entries: ReconcileEntryReport[] = [];
  let healthy = 0;
  let refreshed = 0;
  let evicted = 0;
  let skipped = 0;
  let failed = 0;

  for (const source of snapshots) {
    const cached = await cache.getJson<CachedStateEnvelope>(source.key);
    const drift = classifyDrift(source, cached);

    if (drift === "healthy") {
      healthy += 1;
      skipped += 1;
      entries.push({
        key: source.key,
        drift,
        action: "skipped",
        attempts: 0,
        rolledBackByEviction: false,
        sourceVersion: source.version,
        cachedVersion: cached?.version,
      });
      continue;
    }

    if (drift === "missing_cache" && !hydrateMissing) {
      skipped += 1;
      entries.push({
        key: source.key,
        drift,
        action: "skipped",
        attempts: 0,
        rolledBackByEviction: false,
        sourceVersion: source.version,
      });
      continue;
    }

    // Orphaned cache (source deleted/archived) -> must be evicted
    if (drift === "orphan_cache") {
      if (dryRun) {
        evicted += 1;
        entries.push({
          key: source.key,
          drift,
          action: "evicted",
          attempts: 0,
          rolledBackByEviction: false,
          cachedVersion: cached?.version,
        });
        continue;
      }

      const res = await withRetries(() => cache.del(source.key), maxRetries);
      if (res.ok) {
        evicted += 1;
        entries.push({
          key: source.key,
          drift,
          action: "evicted",
          attempts: res.attempts,
          rolledBackByEviction: false,
          cachedVersion: cached?.version,
        });
      } else {
        failed += 1;
        entries.push({
          key: source.key,
          drift,
          action: "failed",
          attempts: res.attempts,
          rolledBackByEviction: false,
          cachedVersion: cached?.version,
          error: res.error,
        });
      }
      continue;
    }

    // Stale or missing entry -> refresh from authoritative source
    if (dryRun) {
      refreshed += 1;
      entries.push({
        key: source.key,
        drift,
        action: "refreshed",
        attempts: 0,
        rolledBackByEviction: false,
        sourceVersion: source.version,
        cachedVersion: cached?.version,
      });
      continue;
    }

    const envelope: CachedStateEnvelope = {
      version: source.version,
      checksum: computeSourceChecksum(source.payload),
      payload: source.payload,
      cachedAt: new Date().toISOString(),
    };

    const writeRes = await withRetries(
      () =>
        cache.setJson(
          source.key,
          envelope,
          source.ttlSeconds ?? DEFAULT_TTL_SECONDS,
        ),
      maxRetries,
    );

    if (writeRes.ok) {
      refreshed += 1;
      entries.push({
        key: source.key,
        drift,
        action: "refreshed",
        attempts: writeRes.attempts,
        rolledBackByEviction: false,
        sourceVersion: source.version,
        cachedVersion: cached?.version,
      });
    } else {
      // Fail-closed rollback: evict stale entry so callers never read drifted state
      let rolledBackByEviction = false;
      try {
        await cache.del(source.key);
        rolledBackByEviction = true;
      } catch {
        rolledBackByEviction = false;
      }

      failed += 1;
      entries.push({
        key: source.key,
        drift,
        action: "failed",
        attempts: writeRes.attempts,
        rolledBackByEviction,
        sourceVersion: source.version,
        cachedVersion: cached?.version,
        error: writeRes.error,
      });
    }
  }

  const report: CacheReconciliationReport = {
    reconciledAt: new Date().toISOString(),
    dryRun,
    actorId: options.actor.actorId,
    totalInspected: snapshots.length,
    healthy,
    refreshed,
    evicted,
    skipped,
    failed,
    entries,
  };

  logger.info("Source-to-cache reconciliation completed", {
    action: "cacheReconciliation",
    actorId: options.actor.actorId,
    dryRun,
    totalInspected: report.totalInspected,
    refreshed: report.refreshed,
    evicted: report.evicted,
    failed: report.failed,
  });

  return report;
}
