import { createClient, type RedisClientType } from "redis";
import { logger } from "./structuredLogger";
import { BoundedCache, type CacheLookup } from "./boundedCache";

let client: RedisClientType | null = null;
let connectingPromise: Promise<RedisClientType | null> | null = null;

const configuredMaxEntries = Number.parseInt(
  process.env.LOCAL_CACHE_MAX_ENTRIES ?? "500",
  10,
);
const localCache = new BoundedCache<string>({
  maxEntries:
    Number.isSafeInteger(configuredMaxEntries) && configuredMaxEntries > 0
      ? configuredMaxEntries
      : 500,
  defaultTtlMs: 60_000,
  defaultStaleMs: 48_000,
});

// Authorization decisions fail closed when Redis is unavailable. A local copy
// could miss an invalidation published by another replica and must not grant access.
const FAIL_CLOSED_CACHE_PREFIXES = ["entitlement:", "permission:", "grant:"] as const;

function canUseLocalFallback(key: string): boolean {
  return !FAIL_CLOSED_CACHE_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export async function getClient(): Promise<RedisClientType | null> {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) return null;
  if (client && client.isOpen) return client;

  if (connectingPromise) {
    return connectingPromise;
  }

  connectingPromise = (async () => {
    try {
      const c = createClient({ url: redisUrl }) as RedisClientType;
      c.on("error", (err) => {
        logger.error("Redis client error", {
          action: "cacheService",
          error: err,
        });
      });
      c.on("reconnecting", () => {
        logger.info("Redis reconnecting", { action: "cacheService" });
      });
      await c.connect();
      client = c;
      return client;
    } catch (err) {
      logger.error("Failed to connect to Redis", {
        action: "cacheService",
        error: err,
      });
      client = null;
      return null;
    } finally {
      connectingPromise = null;
    }
  })();

  return connectingPromise;
}

export const DEFAULT_TTL_SECONDS = 60; // 1 minute
export const METADATA_TTL_SECONDS = 300; // 5 minutes
export const CATEGORY_TTL_SECONDS = 600; // 10 minutes
export const DEFAULT_MAX_INVALIDATION_KEYS = 250;
export const MAX_INVALIDATION_KEYS_CAP = 1_000;

export interface BoundedCacheInvalidationOptions {
  /** Exact keys to invalidate (bounded by `maxKeys`). */
  keys?: readonly string[];
  /** Glob-style pattern (with `*`) to invalidate (bounded by `maxKeys`). */
  pattern?: string;
  /** Upper bound on keys invalidated in a single call (1..MAX_INVALIDATION_KEYS_CAP). */
  maxKeys?: number;
  /** Number of retry attempts for transient Redis delete failures (default 2). */
  maxRetries?: number;
  /** Delay between retry attempts in ms (default 25ms). */
  retryDelayMs?: number;
}

export interface BoundedCacheInvalidationReport {
  status: "completed" | "partial" | "failed";
  localInvalidated: number;
  remoteInvalidated: number;
  remoteSkipped: boolean;
  truncated: boolean;
  attempts: number;
  maxKeys: number;
  error?: string;
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

export async function cacheGet(key: string): Promise<string | null> {
  try {
    const c = await getClient();
    if (!c)
      return canUseLocalFallback(key) ? (localCache.get(key) ?? null) : null;
    const value = await c.get(key);
    if (value !== null && canUseLocalFallback(key)) {
      localCache.set(key, value);
    }
    return value;
  } catch (err) {
    logger.debug("Cache get failed", { action: "cacheGet", key, error: err });
    return canUseLocalFallback(key) ? (localCache.get(key) ?? null) : null;
  }
}

/** Exposes stale state for metrics/debugging without ever serving stale data. */
export function inspectLocalCache(key: string): CacheLookup<string> {
  return localCache.inspect(key);
}

export async function cacheGetJson<T>(key: string): Promise<T | null> {
  try {
    const raw = await cacheGet(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch (err) {
    logger.debug("Cache get JSON failed or parse error", {
      action: "cacheGetJson",
      key,
      error: err,
    });
    return null;
  }
}

export async function cacheSet(
  key: string,
  value: string,
  ttlSeconds = DEFAULT_TTL_SECONDS,
): Promise<void> {
  try {
    if (canUseLocalFallback(key)) {
      const ttlMs =
        Number.isFinite(ttlSeconds) && ttlSeconds > 0
          ? ttlSeconds * 1_000
          : DEFAULT_TTL_SECONDS * 1_000;
      localCache.set(key, value, ttlMs, ttlMs * 0.8);
    }
    const c = await getClient();
    if (!c) return;
    await c.set(key, value, { EX: ttlSeconds });
  } catch (err) {
    logger.debug("Cache set failed", { action: "cacheSet", key, error: err });
  }
}

export async function cacheSetJson<T>(
  key: string,
  value: T,
  ttlSeconds = DEFAULT_TTL_SECONDS,
): Promise<void> {
  try {
    const serialized = JSON.stringify(value);
    await cacheSet(key, serialized, ttlSeconds);
  } catch (err) {
    logger.debug("Cache set JSON serialization failed", {
      action: "cacheSetJson",
      key,
      error: err,
    });
  }
}

export async function cacheDel(...keys: string[]): Promise<void> {
  try {
    if (!keys || keys.length === 0) return;
    for (const key of keys) localCache.invalidate(key);
    const c = await getClient();
    if (!c) return;
    await c.del(keys);
  } catch (err) {
    logger.debug("Cache delete failed", {
      action: "cacheDel",
      keys,
      error: err,
    });
  }
}

export async function cacheDelStrict(...keys: string[]): Promise<number> {
  if (!keys || keys.length === 0) return 0;
  for (const key of keys) localCache.invalidate(key);
  const c = await getClient();
  if (!c) return keys.length;
  const deleted = await c.del(keys);
  return typeof deleted === "number" ? deleted : keys.length;
}

export async function cacheDelPatternStrict(pattern: string): Promise<number> {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  const matcher = new RegExp(`^${escaped}$`);
  let removed = localCache.invalidateWhere((key) => matcher.test(key));
  const c = await getClient();
  if (!c) return removed;

  const clientWithScan = c as RedisClientType & {
    scanIterator?: (options: { MATCH: string; COUNT?: number }) => AsyncIterable<string | string[]>;
  };
  if (typeof clientWithScan.scanIterator === "function") {
    const batch: string[] = [];
    for await (const entry of clientWithScan.scanIterator({ MATCH: pattern, COUNT: 100 })) {
      if (Array.isArray(entry)) {
        batch.push(...entry);
      } else if (typeof entry === "string") {
        batch.push(entry);
      }
      if (batch.length >= 100) {
        const deleted = await c.del(batch.splice(0, batch.length));
        removed += typeof deleted === "number" ? deleted : 0;
      }
    }
    if (batch.length > 0) {
      const deleted = await c.del(batch);
      removed += typeof deleted === "number" ? deleted : 0;
    }
    return removed;
  }

  const keys = await c.keys(pattern);
  if (keys.length > 0) {
    const deleted = await c.del(keys);
    removed += typeof deleted === "number" ? deleted : keys.length;
  }
  return removed;
}

export async function cacheDelPattern(pattern: string): Promise<void> {
  try {
 feat/bilal-1356-1357-1359-1360
    const matcher = globToRegex(pattern);
    localCache.invalidateWhere((key) => matcher.test(key));
    const c = await getClient();
    if (!c) return;
    const keys = await c.keys(pattern);
    if (keys.length > 0) {
      await c.del(keys);
    }

    await cacheDelPatternStrict(pattern);
 main
  } catch (err) {
    logger.debug("Cache delete pattern failed", {
      action: "cacheDelPattern",
      pattern,
      error: err,
    });
  }
}

/**
 * Performs bounded cache invalidation across both the local LRU cache and
 * Redis (when connected). Enforces an explicit upper bound on keys evicted per
 * call, retries transient Redis failures, and always clears local entries first
 * so stale values are never served after a partial remote failure (#1356).
 */
export async function invalidateCacheBounded(
  options: BoundedCacheInvalidationOptions,
): Promise<BoundedCacheInvalidationReport> {
  const maxKeys = options.maxKeys ?? DEFAULT_MAX_INVALIDATION_KEYS;
  if (!Number.isSafeInteger(maxKeys) || maxKeys < 1 || maxKeys > MAX_INVALIDATION_KEYS_CAP) {
    throw new RangeError(
      `maxKeys must be an integer between 1 and ${MAX_INVALIDATION_KEYS_CAP}`,
    );
  }

  const maxRetries = options.maxRetries ?? 2;
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) {
    throw new RangeError("maxRetries must be an integer between 0 and 5");
  }
  const retryDelayMs = options.retryDelayMs ?? 25;

  const uniqueKeys = Array.from(
    new Set((options.keys ?? []).filter((k) => typeof k === "string" && k.trim().length > 0)),
  );
  const pattern = typeof options.pattern === "string" && options.pattern.trim().length > 0
    ? options.pattern.trim()
    : undefined;

  if (uniqueKeys.length === 0 && !pattern) {
    throw new TypeError("Either non-empty keys or a non-empty pattern is required");
  }

  let localInvalidated = 0;
  let truncated = false;

  if (uniqueKeys.length > 0) {
    const localResult = localCache.invalidateKeysBounded(uniqueKeys, { maxKeys });
    localInvalidated += localResult.invalidated;
    truncated = truncated || localResult.truncated;
  }

  if (pattern) {
    const remainingBudget = Math.max(1, maxKeys - localInvalidated);
    const matcher = globToRegex(pattern);
    const localPatternResult = localCache.invalidateBounded(
      (key) => matcher.test(key),
      { maxInvalidations: remainingBudget },
    );
    localInvalidated += localPatternResult.invalidated;
    truncated = truncated || localPatternResult.truncated;
  }

  const c = await getClient();
  if (!c) {
    return {
      status: truncated ? "partial" : "completed",
      localInvalidated,
      remoteInvalidated: 0,
      remoteSkipped: true,
      truncated,
      attempts: 0,
      maxKeys,
    };
  }

  let attempts = 0;
  let lastError: unknown = null;

  while (attempts <= maxRetries) {
    attempts += 1;
    try {
      const targetKeys = new Set<string>(uniqueKeys.slice(0, maxKeys));
      if (uniqueKeys.length > maxKeys) {
        truncated = true;
      }

      if (pattern && targetKeys.size < maxKeys) {
        const remoteMatched = await collectBoundedRemoteKeys(c, pattern, maxKeys - targetKeys.size);
        for (const k of remoteMatched.keys) {
          targetKeys.add(k);
        }
        if (remoteMatched.truncated) {
          truncated = true;
        }
      }

      const toDelete = Array.from(targetKeys).slice(0, maxKeys);
      let remoteInvalidated = 0;
      if (toDelete.length > 0) {
        const deleted = await c.del(toDelete);
        remoteInvalidated = typeof deleted === "number" ? deleted : toDelete.length;
      }

      return {
        status: truncated ? "partial" : "completed",
        localInvalidated,
        remoteInvalidated,
        remoteSkipped: false,
        truncated,
        attempts,
        maxKeys,
      };
    } catch (err) {
      lastError = err;
      logger.warn("Bounded cache invalidation attempt failed", {
        action: "invalidateCacheBounded",
        attempt: attempts,
        maxRetries,
        pattern,
        error: err,
      });
      if (attempts <= maxRetries) {
        await sleep(retryDelayMs * attempts);
      }
    }
  }

  return {
    status: "failed",
    localInvalidated,
    remoteInvalidated: 0,
    remoteSkipped: false,
    truncated,
    attempts,
    maxKeys,
    error: lastError instanceof Error ? lastError.message : String(lastError),
  };
}

async function collectBoundedRemoteKeys(
  c: RedisClientType,
  pattern: string,
  limit: number,
): Promise<{ keys: string[]; truncated: boolean }> {
  const scanFn = (c as unknown as {
    scan?: (
      cursor: string | number,
      opts: { MATCH: string; COUNT: number },
    ) => Promise<{ cursor: string | number; keys: string[] }>;
  }).scan;

  if (typeof scanFn === "function") {
    const collected: string[] = [];
    let cursor: string | number = "0";
    let truncated = false;
    const maxScanIterations = 25;

    for (let i = 0; i < maxScanIterations; i++) {
      const page = await scanFn.call(c, cursor, {
        MATCH: pattern,
        COUNT: Math.min(100, Math.max(10, limit)),
      });
      for (const key of page.keys) {
        if (collected.length >= limit) {
          truncated = true;
          return { keys: collected, truncated };
        }
        collected.push(key);
      }
      cursor = page.cursor;
      if (String(cursor) === "0") {
        return { keys: collected, truncated };
      }
    }
    return { keys: collected, truncated: true };
  }

  const allKeys = await c.keys(pattern);
  if (allKeys.length > limit) {
    return { keys: allKeys.slice(0, limit), truncated: true };
  }
  return { keys: allKeys, truncated: false };
}

export const CACHE_KEYS = {
  promptList: (query: string) => `prompts:list:${query}`,
  allPrompts: (query: string) => `prompts:all:${query}`,
  promptDetail: (id: string) => `prompts:detail:${id}`,
  promptMetadata: (id: string) => `prompts:metadata:${id}`,
  categories: () => "prompts:categories",
  featuredPrompts: (limit: number) => `prompts:featured:${limit}`,
  searchSuggestions: (query: string) => `search:suggestions:${query}`,
  searchResults: (filterKey: string) => `search:signals:${filterKey}`,
  entitlementDecision: (promptId: string, walletAddress: string) =>
    `entitlement:${promptId}:${walletAddress.toLowerCase()}`,
  entitlementDecisionPattern: (promptId: string) => `entitlement:${promptId}:*`,
  entitlementUserPattern: (walletAddress: string) =>
    `entitlement:*:${walletAddress.toLowerCase()}`,
  permissionDecision: (subject: string, resource: string, action = "*") =>
    `permission:${subject.toLowerCase()}:${resource}:${action}`,
  subjectPermissionsPattern: (subject: string) =>
    `permission:${subject.toLowerCase()}:*`,
  resourcePermissionsPattern: (resource: string) =>
    `permission:*:${resource}:*`,
  grantDecision: (grantType: string, grantId: string) =>
    `grant:${grantType}:${grantId}`,
  grantSubjectPattern: (subject: string) =>
    `grant:*:subject:${subject.toLowerCase()}:*`,
};

/**
 * Invalidates all read and indexing caches related to a prompt listing.
 * Cleans individual prompt detail/metadata, global/filtered listings,
 * and entitlement decision records.
 */
export async function invalidatePromptCaches(promptId: string): Promise<void> {
  try {
    await Promise.all([
      cacheDel(
        CACHE_KEYS.promptDetail(promptId),
        CACHE_KEYS.promptMetadata(promptId),
      ),
      cacheDelPattern("prompts:list:*"),
      cacheDelPattern("prompts:all:*"),
      cacheDelPattern("prompts:featured:*"),
      cacheDelPattern("search:signals:*"),
      cacheDelPattern("search:suggestions:*"),
      cacheDel(CACHE_KEYS.categories()),
      cacheDelPattern(CACHE_KEYS.entitlementDecisionPattern(promptId)),
    ]);
  } catch (err) {
    logger.error("Failed to invalidate prompt caches", {
      action: "invalidatePromptCaches",
      promptId,
      error: err,
    });
  }
}
