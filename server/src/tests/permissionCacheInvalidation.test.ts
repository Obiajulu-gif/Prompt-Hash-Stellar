import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  PermissionCacheInvalidationError,
  PermissionEpochRegistry,
  authorizePermissionCacheInvalidation,
  getCachedPermissionDecision,
  invalidatePermissionCaches,
  resolveAffectedPermissionCacheTargets,
  setCachedPermissionDecision,
  type PermissionCacheBackend,
} from "../services/permissionCacheInvalidation";
import { CACHE_KEYS } from "../services/cacheService";

vi.mock("../services/auditTrail", () => ({
  recordAuditEvent: vi.fn().mockResolvedValue(undefined),
}));

import { recordAuditEvent } from "../services/auditTrail";

function createInMemoryBackend() {
  const store = new Map<string, string>();
  const delCalls: string[][] = [];
  const patternCalls: string[] = [];

  const backend: PermissionCacheBackend = {
    del: async (...keys: string[]) => {
      delCalls.push(keys);
      let count = 0;
      for (const k of keys) {
        if (store.delete(k)) count += 1;
      }
      return count;
    },
    delPattern: async (pattern: string) => {
      patternCalls.push(pattern);
      const regex = new RegExp(
        `^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
      );
      let count = 0;
      for (const key of Array.from(store.keys())) {
        if (regex.test(key)) {
          store.delete(key);
          count += 1;
        }
      }
      return count;
    },
    getJson: async <T>(key: string): Promise<T | null> => {
      const raw = store.get(key);
      return raw ? (JSON.parse(raw) as T) : null;
    },
    setJson: async <T>(key: string, value: T): Promise<void> => {
      store.set(key, JSON.stringify(value));
    },
  };

  return { store, backend, delCalls, patternCalls };
}

describe("Permission Cache Invalidation (Issue #1404)", () => {
  let registry: PermissionEpochRegistry;
  const noSleep = async () => undefined;

  beforeEach(() => {
    registry = new PermissionEpochRegistry(100);
    vi.mocked(recordAuditEvent).mockClear();
  });

  describe("normal path", () => {
    it("evicts direct entitlement/permission keys and patterns and advances monotonic epoch", async () => {
      const { store, backend } = createInMemoryBackend();
      const subject = "GABCUSER1234567890";
      const resource = "prompt_42";
      const entitlementKey = CACHE_KEYS.entitlementDecision(resource, subject);
      const permissionKey = CACHE_KEYS.permissionDecision(subject, resource);

      await setCachedPermissionDecision(
        { key: entitlementKey, subject, resource },
        { hasAccess: true },
        { backend, epochRegistry: registry },
      );
      await setCachedPermissionDecision(
        { key: permissionKey, subject, resource },
        { allowed: true },
        { backend, epochRegistry: registry },
      );

      expect(
        await getCachedPermissionDecision(
          { key: entitlementKey, subject, resource },
          { backend, epochRegistry: registry },
        ),
      ).toEqual({ hasAccess: true });

      const result = await invalidatePermissionCaches(
        {
          changeType: "entitlement_revoked",
          subject,
          resource,
          actor: "admin_alice",
          callerType: "admin",
          callerScopes: ["entitlements:write"],
          reason: "Refund processed",
        },
        { backend, epochRegistry: registry, sleep: noSleep },
      );

      expect(result.ok).toBe(true);
      expect(result.degraded).toBe(false);
      expect(result.epoch).toBe(1);
      expect(result.attempts).toBe(1);
      expect(result.auditRecorded).toBe(true);
      expect(store.size).toBe(0);
      expect(recordAuditEvent).toHaveBeenCalledTimes(1);

      expect(
        await getCachedPermissionDecision(
          { key: entitlementKey, subject, resource },
          { backend, epochRegistry: registry },
        ),
      ).toBeNull();
    });

    it("resolves deduplicated grant, subject, and resource targets in O(1)", () => {
      const targets = resolveAffectedPermissionCacheTargets({
        changeType: "maintainer_grant_revoked",
        subject: "Maintainer_Bob",
        resource: "prompt_7",
        grantId: "mag_123",
        grantType: "maintainer",
        actor: "admin_1",
      });

      expect(targets.keys).toContain("entitlement:prompt_7:maintainer_bob");
      expect(targets.keys).toContain("permission:maintainer_bob:prompt_7:*");
      expect(targets.keys).toContain("grant:maintainer:mag_123");
      expect(targets.patterns).toContain("entitlement:*:maintainer_bob");
      expect(targets.patterns).toContain("permission:maintainer_bob:*");
      expect(targets.patterns).toContain("entitlement:prompt_7:*");
    });
  });

  describe("failure & stale-epoch fail-closed paths", () => {
    it("fails closed via monotonic epoch even when Redis deletion fails permanently", async () => {
      const { store, backend } = createInMemoryBackend();
      const subject = "GUSERFAILCLOSED";
      const resource = "prompt_99";
      const key = CACHE_KEYS.entitlementDecision(resource, subject);

      await setCachedPermissionDecision(
        { key, subject, resource },
        { hasAccess: true },
        { backend, epochRegistry: registry },
      );

      const failingBackend: PermissionCacheBackend = {
        ...backend,
        del: async () => {
          throw new Error("ECONNRESET: Redis unreachable");
        },
        delPattern: async () => {
          throw new Error("ECONNRESET: Redis unreachable");
        },
      };

      const res = await invalidatePermissionCaches(
        {
          changeType: "entitlement_revoked",
          subject,
          resource,
          actor: "system",
          callerType: "system",
        },
        {
          backend: failingBackend,
          epochRegistry: registry,
          maxRetries: 2,
          sleep: noSleep,
        },
      );

      expect(res.ok).toBe(false);
      expect(res.degraded).toBe(true);
      expect(res.attempts).toBe(2);
      expect(res.failedTargets.length).toBeGreaterThan(0);
      // Even though the stale entry physically remained in the backend store,
      // the bumped monotonic epoch causes getCachedPermissionDecision to fail closed!
      expect(store.has(key)).toBe(true);
      const decision = await getCachedPermissionDecision(
        { key, subject, resource },
        { backend, epochRegistry: registry },
      );
      expect(decision).toBeNull();
    });

    it("throws CACHE_INVALIDATION_FAILED when throwOnFailure is enabled", async () => {
      const failingBackend: PermissionCacheBackend = {
        del: async () => {
          throw new Error("Redis timeout");
        },
        delPattern: async () => {
          throw new Error("Redis timeout");
        },
      };

      await expect(
        invalidatePermissionCaches(
          {
            changeType: "role_changed",
            subject: "user_1",
            actor: "admin_1",
            callerType: "admin",
            callerScopes: ["permissions:write"],
          },
          {
            backend: failingBackend,
            epochRegistry: registry,
            maxRetries: 2,
            throwOnFailure: true,
            sleep: noSleep,
          },
        ),
      ).rejects.toMatchObject({
        name: "PermissionCacheInvalidationError",
        code: "CACHE_INVALIDATION_FAILED",
      });
    });

    it("enforces LRU memory bound on PermissionEpochRegistry and fails closed on evicted scopes", () => {
      const tinyRegistry = new PermissionEpochRegistry(2);
      tinyRegistry.bump(["subject:a"]); // epoch 1
      tinyRegistry.bump(["subject:b"]); // epoch 2
      tinyRegistry.bump(["subject:c"]); // epoch 3 -> evicts subject:a, floor becomes 1

      expect(tinyRegistry.size).toBe(2);
      // An entry cached at epoch 0 before eviction must be treated as stale (>= floor 1 required).
      expect(tinyRegistry.isFresh(0, ["subject:a"])).toBe(false);
      expect(tinyRegistry.isFresh(1, ["subject:a"])).toBe(true);
    });
  });

  describe("retry path", () => {
    it("retries transient backend failures with exponential backoff and succeeds cleanly", async () => {
      const { backend } = createInMemoryBackend();
      const sleepDelays: number[] = [];
      let delAttempts = 0;

      const flakyBackend: PermissionCacheBackend = {
        ...backend,
        del: async (...keys) => {
          delAttempts += 1;
          if (delAttempts < 3) {
            throw new Error("TRY_AGAIN: Redis cluster slot migrating");
          }
          return backend.del(...keys);
        },
      };

      const result = await invalidatePermissionCaches(
        {
          changeType: "capability_revoked",
          subject: "user_retry",
          resource: "prompt_retry",
          grantId: "capg_1",
          grantType: "capability",
          actor: "system",
          callerType: "system",
        },
        {
          backend: flakyBackend,
          epochRegistry: registry,
          maxRetries: 3,
          baseDelayMs: 10,
          sleep: async (ms) => {
            sleepDelays.push(ms);
          },
        },
      );

      expect(result.ok).toBe(true);
      expect(result.degraded).toBe(false);
      expect(result.attempts).toBe(3);
      expect(sleepDelays).toEqual([10, 20]);
    });
  });

  describe("authorization paths", () => {
    it("denies admin callers lacking required invalidation scopes without bumping epoch", async () => {
      const { backend } = createInMemoryBackend();

      await expect(
        invalidatePermissionCaches(
          {
            changeType: "manual_invalidation",
            subject: "user_target",
            actor: "admin_readonly",
            callerType: "admin",
            callerScopes: ["support:read"],
          },
          { backend, epochRegistry: registry },
        ),
      ).rejects.toThrow(PermissionCacheInvalidationError);

      expect(registry.currentGlobalEpoch).toBe(0);
    });

    it("allows users to invalidate only their own subject cache and denies cross-user invalidation", () => {
      expect(() =>
        authorizePermissionCacheInvalidation({
          changeType: "manual_invalidation",
          subject: "GUSERSELF",
          actor: "guserself",
          callerType: "user",
        }),
      ).not.toThrow();

      expect(() =>
        authorizePermissionCacheInvalidation({
          changeType: "manual_invalidation",
          subject: "GOTHERUSER",
          actor: "GUSERSELF",
          callerType: "user",
        }),
      ).toThrow(/Users may only invalidate their own permission caches/);
    });

    it("rejects events missing actor or target identifiers", () => {
      expect(() =>
        authorizePermissionCacheInvalidation({
          changeType: "manual_invalidation",
          subject: "user_1",
          actor: "   ",
          callerType: "system",
        }),
      ).toThrow(/Actor identity is required/);

      expect(() =>
        authorizePermissionCacheInvalidation({
          changeType: "manual_invalidation",
          actor: "admin_1",
          callerType: "system",
        }),
      ).toThrow(/At least one of subject, resource, or grantId is required/);
    });
  });
});
