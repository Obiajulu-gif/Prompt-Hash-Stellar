export type CacheLookup<T> =
  | { status: "hit"; value: T; ageMs: number }
  | { status: "stale"; value: T; ageMs: number }
  | { status: "miss" };

interface CacheEntry<T> {
  value: T;
  writtenAt: number;
  staleAt: number;
  expiresAt: number;
}

export interface BoundedCacheOptions {
  maxEntries: number;
  defaultTtlMs: number;
  defaultStaleMs?: number;
  now?: () => number;
}

export interface BoundedInvalidationOptions {
  /** Maximum number of matching entries/in-flight loads to invalidate per call. */
  maxInvalidations?: number;
  /** Maximum number of candidate keys inspected in a single pass. */
  maxScanned?: number;
}

export interface BoundedInvalidationResult {
  invalidated: number;
  invalidatedKeys: string[];
  scanned: number;
  truncated: boolean;
}

/**
 * Small LRU cache with an entry bound, separate stale/expiry timestamps, and
 * explicit invalidation. `get()` never returns stale data; `inspect()` lets
 * callers observe it for metrics or an intentional stale-while-revalidate flow.
 */
export class BoundedCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly pending = new Map<string, Promise<T>>();
  private readonly now: () => number;

  constructor(private readonly options: BoundedCacheOptions) {
    if (!Number.isSafeInteger(options.maxEntries) || options.maxEntries < 1) {
      throw new RangeError("maxEntries must be a positive safe integer");
    }
    if (!Number.isFinite(options.defaultTtlMs) || options.defaultTtlMs <= 0) {
      throw new RangeError("defaultTtlMs must be positive");
    }
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  set(
    key: string,
    value: T,
    ttlMs = this.options.defaultTtlMs,
    staleMs = this.options.defaultStaleMs ?? ttlMs,
  ): void {
    if (!key) throw new TypeError("cache key must not be empty");
    if (
      !Number.isFinite(ttlMs) ||
      ttlMs <= 0 ||
      !Number.isFinite(staleMs) ||
      staleMs < 0
    ) {
      throw new RangeError(
        "cache lifetimes must be finite and ttlMs must be positive",
      );
    }
    this.pending.delete(key);
    const writtenAt = this.now();
    this.entries.delete(key);
    this.entries.set(key, {
      value,
      writtenAt,
      staleAt: writtenAt + Math.min(staleMs, ttlMs),
      expiresAt: writtenAt + ttlMs,
    });
    while (this.entries.size > this.options.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  inspect(key: string): CacheLookup<T> {
    const entry = this.entries.get(key);
    if (!entry) return { status: "miss" };
    const current = this.now();
    if (current >= entry.expiresAt) {
      this.entries.delete(key);
      return { status: "miss" };
    }
    const ageMs = Math.max(0, current - entry.writtenAt);
    if (current >= entry.staleAt)
      return { status: "stale", value: entry.value, ageMs };
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { status: "hit", value: entry.value, ageMs };
  }

  get(key: string): T | undefined {
    const lookup = this.inspect(key);
    return lookup.status === "hit" ? lookup.value : undefined;
  }

  invalidate(key: string): boolean {
    const pending = this.pending.delete(key);
    return this.entries.delete(key) || pending;
  }

  invalidateWhere(predicate: (key: string) => boolean): number {
    let removed = 0;
    for (const key of new Set([...this.entries.keys(), ...this.pending.keys()])) {
      if (predicate(key) && this.invalidate(key)) removed++;
    }
    return removed;
  }

  /**
   * Invalidates entries matching `predicate` within explicit scan and eviction
   * budgets so a single invalidation pass cannot stall the event loop or drop
   * unbounded state at once. Callers can inspect `truncated` to schedule a
   * follow-up pass.
   */
  invalidateBounded(
    predicate: (key: string) => boolean,
    options: BoundedInvalidationOptions = {},
  ): BoundedInvalidationResult {
    const maxInvalidations = options.maxInvalidations ?? this.options.maxEntries;
    const maxScanned = options.maxScanned ?? Math.max(this.options.maxEntries, maxInvalidations);
    if (!Number.isSafeInteger(maxInvalidations) || maxInvalidations < 1) {
      throw new RangeError("maxInvalidations must be a positive safe integer");
    }
    if (!Number.isSafeInteger(maxScanned) || maxScanned < 1) {
      throw new RangeError("maxScanned must be a positive safe integer");
    }

    const candidates = Array.from(new Set([...this.entries.keys(), ...this.pending.keys()]));
    const invalidatedKeys: string[] = [];
    let scanned = 0;
    let truncated = false;

    for (let i = 0; i < candidates.length; i++) {
      if (scanned >= maxScanned) {
        truncated = true;
        break;
      }
      const key = candidates[i];
      scanned += 1;
      if (!predicate(key)) continue;

      if (invalidatedKeys.length >= maxInvalidations) {
        truncated = true;
        break;
      }
      if (this.invalidate(key)) {
        invalidatedKeys.push(key);
      }
    }

    return {
      invalidated: invalidatedKeys.length,
      invalidatedKeys,
      scanned,
      truncated,
    };
  }

  /**
   * Invalidates an explicit list of keys up to `maxKeys`. Duplicate keys are
   * deduplicated before applying the bound.
   */
  invalidateKeysBounded(
    keys: readonly string[],
    options: { maxKeys?: number } = {},
  ): BoundedInvalidationResult {
    const maxKeys = options.maxKeys ?? this.options.maxEntries;
    if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) {
      throw new RangeError("maxKeys must be a positive safe integer");
    }

    const uniqueKeys = Array.from(new Set(keys.filter((k) => typeof k === "string" && k.length > 0)));
    const truncated = uniqueKeys.length > maxKeys;
    const batch = uniqueKeys.slice(0, maxKeys);
    const invalidatedKeys: string[] = [];

    for (const key of batch) {
      if (this.invalidate(key)) {
        invalidatedKeys.push(key);
      }
    }

    return {
      invalidated: invalidatedKeys.length,
      invalidatedKeys,
      scanned: batch.length,
      truncated,
    };
  }

  clear(): void {
    this.entries.clear();
    this.pending.clear();
  }

  async getOrLoad(
    key: string,
    load: () => Promise<T>,
    ttlMs = this.options.defaultTtlMs,
  ): Promise<T> {
    const cached = this.get(key);
    if (cached !== undefined) return cached;
    const existing = this.pending.get(key);
    if (existing) return existing;
    if (this.pending.size >= this.options.maxEntries) return load();

    const pending = Promise.resolve().then(load);
    this.pending.set(key, pending);
    try {
      const value = await pending;
      if (this.pending.get(key) === pending) this.set(key, value, ttlMs);
      return value;
    } finally {
      if (this.pending.get(key) === pending) this.pending.delete(key);
    }
  }
}
