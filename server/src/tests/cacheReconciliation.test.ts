import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  CACHE_RECONCILE_READ_SCOPE,
  CACHE_RECONCILE_WRITE_SCOPE,
  CacheReconciliationError,
  computeSourceChecksum,
  reconcileSourceAndCache,
  type CacheAdapter,
  type CachedStateEnvelope,
  type SourceStateSnapshot,
} from "../services/cacheReconciliationService";

vi.mock("../services/structuredLogger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

function createInMemoryCache(
  initial: Record<string, CachedStateEnvelope> = {},
): CacheAdapter & { store: Map<string, CachedStateEnvelope> } {
  const store = new Map<string, CachedStateEnvelope>(Object.entries(initial));
  return {
    store,
    async getJson<T>(key: string): Promise<T | null> {
      return (store.get(key) as T | undefined) ?? null;
    },
    async setJson<T>(key: string, value: T): Promise<void> {
      store.set(key, value as unknown as CachedStateEnvelope);
    },
    async del(...keys: string[]): Promise<void> {
      for (const k of keys) store.delete(k);
    },
  };
}

const adminReconciler = {
  actorId: "ops-admin-1",
  scopes: [CACHE_RECONCILE_READ_SCOPE, CACHE_RECONCILE_WRITE_SCOPE],
};

const readOnlyOperator = {
  actorId: "ops-reader-1",
  scopes: [CACHE_RECONCILE_READ_SCOPE],
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Source-to-Cache State Reconciliation (Issue #1118)", () => {
  describe("normal reconciliation & drift detection", () => {
    it("reconciles version_mismatch, checksum_mismatch, missing_cache, orphan_cache, and skips healthy", async () => {
      const healthyPayload = { title: "Healthy Prompt", price: 10 };
      const cache = createInMemoryCache({
        "prompts:detail:healthy": {
          version: "3",
          checksum: computeSourceChecksum(healthyPayload),
          payload: healthyPayload,
        },
        "prompts:detail:stale-ver": {
          version: "1",
          checksum: computeSourceChecksum({ title: "Old" }),
          payload: { title: "Old" },
        },
        "prompts:detail:stale-digest": {
          version: "2",
          checksum: computeSourceChecksum({ title: "Corrupted" }),
          payload: { title: "Corrupted" },
        },
        "entitlement:prompt-deleted:GUSER1": {
          version: "1",
          payload: { granted: true },
        },
      });

      const snapshots: SourceStateSnapshot[] = [
        {
          key: "prompts:detail:healthy",
          exists: true,
          version: "3",
          payload: healthyPayload,
        },
        {
          key: "prompts:detail:stale-ver",
          exists: true,
          version: "2",
          payload: { title: "Updated" },
        },
        {
          key: "prompts:detail:stale-digest",
          exists: true,
          version: "2",
          payload: { title: "Authoritative" },
        },
        {
          key: "prompts:metadata:missing-1",
          exists: true,
          version: "1",
          payload: { category: "coding" },
        },
        {
          key: "entitlement:prompt-deleted:GUSER1",
          exists: false,
        },
      ];

      const report = await reconcileSourceAndCache(snapshots, {
        actor: adminReconciler,
        cache,
      });

      expect(report.totalInspected).toBe(5);
      expect(report.healthy).toBe(1);
      expect(report.refreshed).toBe(3);
      expect(report.evicted).toBe(1);
      expect(report.failed).toBe(0);

      // Verify cache was actually updated & orphan evicted
      expect(cache.store.get("prompts:detail:stale-ver")?.version).toBe("2");
      expect(cache.store.get("prompts:detail:stale-digest")?.payload).toEqual({
        title: "Authoritative",
      });
      expect(cache.store.has("prompts:metadata:missing-1")).toBe(true);
      expect(cache.store.has("entitlement:prompt-deleted:GUSER1")).toBe(false);

      // Re-running reconciliation is idempotent (all entries now healthy)
      const secondRun = await reconcileSourceAndCache(snapshots, {
        actor: adminReconciler,
        cache,
      });
      expect(secondRun.healthy).toBe(5);
      expect(secondRun.refreshed).toBe(0);
      expect(secondRun.evicted).toBe(0);
    });

    it("supports dryRun mode without mutating cache state", async () => {
      const cache = createInMemoryCache({
        "prompts:detail:abc": { version: "1", payload: { title: "Old" } },
        "prompts:detail:deleted": { version: "1", payload: { title: "Gone" } },
      });

      const report = await reconcileSourceAndCache(
        [
          { key: "prompts:detail:abc", exists: true, version: "2", payload: { title: "New" } },
          { key: "prompts:detail:deleted", exists: false },
        ],
        {
          actor: readOnlyOperator,
          dryRun: true,
          cache,
        },
      );

      expect(report.dryRun).toBe(true);
      expect(report.refreshed).toBe(1);
      expect(report.evicted).toBe(1);
      // Cache remains completely untouched in dryRun
      expect(cache.store.get("prompts:detail:abc")?.version).toBe("1");
      expect(cache.store.has("prompts:detail:deleted")).toBe(true);
    });
  });

  describe("retry and fail-closed rollback paths", () => {
    it("retries transient cache write errors and succeeds within maxRetries", async () => {
      const base = createInMemoryCache({
        "prompts:detail:retry-1": { version: "1", payload: { title: "Old" } },
      });
      let setCalls = 0;
      const flakyCache: CacheAdapter = {
        getJson: (k) => base.getJson(k),
        setJson: async (k, v, ttl) => {
          setCalls += 1;
          if (setCalls === 1) {
            throw new Error("Redis ECONNRESET");
          }
          await base.setJson(k, v, ttl);
        },
        del: (...ks) => base.del(...ks),
      };

      const report = await reconcileSourceAndCache(
        [{ key: "prompts:detail:retry-1", exists: true, version: "2", payload: { title: "New" } }],
        { actor: adminReconciler, maxRetries: 2, cache: flakyCache },
      );

      expect(report.refreshed).toBe(1);
      expect(report.failed).toBe(0);
      expect(report.entries[0].attempts).toBe(2);
      expect(base.store.get("prompts:detail:retry-1")?.version).toBe("2");
    });

    it("fails closed by evicting stale entry when refresh exhausts retries", async () => {
      const base = createInMemoryCache({
        "entitlement:prompt-9:GUSER1": { version: "1", payload: { granted: true } },
      });
      const failingWriteCache: CacheAdapter = {
        getJson: (k) => base.getJson(k),
        setJson: async () => {
          throw new Error("Redis READONLY");
        },
        del: (...ks) => base.del(...ks),
      };

      const report = await reconcileSourceAndCache(
        [
          {
            key: "entitlement:prompt-9:GUSER1",
            exists: true,
            version: "2",
            payload: { granted: false },
          },
        ],
        { actor: adminReconciler, maxRetries: 1, cache: failingWriteCache },
      );

      expect(report.failed).toBe(1);
      expect(report.entries[0].action).toBe("failed");
      expect(report.entries[0].attempts).toBe(2);
      expect(report.entries[0].rolledBackByEviction).toBe(true);
      // Stale entitlement was evicted rather than left granting access!
      expect(base.store.has("entitlement:prompt-9:GUSER1")).toBe(false);
    });
  });

  describe("authorization & key allow-list enforcement", () => {
    it("denies mutating reconciliation for read-only operator", async () => {
      const cache = createInMemoryCache();
      await expect(
        reconcileSourceAndCache(
          [{ key: "prompts:detail:1", exists: true, version: "1" }],
          { actor: readOnlyOperator, dryRun: false, cache },
        ),
      ).rejects.toMatchObject({
        code: "RECONCILE_UNAUTHORIZED",
        status: 403,
      });
    });

    it("denies dry-run reconciliation when caller lacks both read and write scopes", async () => {
      const cache = createInMemoryCache();
      await expect(
        reconcileSourceAndCache([], {
          actor: { actorId: "unprivileged", scopes: [] },
          dryRun: true,
          cache,
        }),
      ).rejects.toThrowError(CacheReconciliationError);
    });

    it("rejects cache keys outside the reconciliation allow-list before touching cache", async () => {
      const cache = createInMemoryCache();
      const getSpy = vi.spyOn(cache, "getJson");

      await expect(
        reconcileSourceAndCache(
          [{ key: "admin:session:secret-token", exists: false }],
          { actor: adminReconciler, cache },
        ),
      ).rejects.toMatchObject({
        code: "RECONCILE_INVALID_KEY",
        status: 400,
      });
      expect(getSpy).not.toHaveBeenCalled();
    });
  });
});
