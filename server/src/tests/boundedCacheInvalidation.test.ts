import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BoundedCache } from "../services/boundedCache";

const redisMocks = vi.hoisted(() => {
  const store = new Map<string, string>();
  const mockClient = {
    isOpen: true,
    on: vi.fn(),
    connect: vi.fn(async () => undefined),
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
      return "OK";
    }),
    del: vi.fn(async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      let removed = 0;
      for (const k of list) {
        if (store.delete(k)) removed += 1;
      }
      return removed;
    }),
    keys: vi.fn(async (pattern: string) => {
      const regex = new RegExp(
        `^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
      );
      return Array.from(store.keys()).filter((k) => regex.test(k));
    }),
    scan: vi.fn(async (cursor: string | number, opts: { MATCH: string; COUNT: number }) => {
      const regex = new RegExp(
        `^${opts.MATCH.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
      );
      const matched = Array.from(store.keys()).filter((k) => regex.test(k));
      const offset = Number(cursor) || 0;
      const slice = matched.slice(offset, offset + opts.COUNT);
      const nextCursor = offset + opts.COUNT < matched.length ? String(offset + opts.COUNT) : "0";
      return { cursor: nextCursor, keys: slice };
    }),
  };
  return {
    store,
    mockClient,
    createClient: vi.fn(() => mockClient),
  };
});

vi.mock("redis", () => ({
  createClient: redisMocks.createClient,
}));

vi.mock("../services/auditTrail", () => ({
  recordAuditEvent: vi.fn().mockResolvedValue(undefined),
}));

import {
  cacheGet,
  cacheSet,
  invalidateCacheBounded,
  MAX_INVALIDATION_KEYS_CAP,
} from "../services/cacheService";
import { staleCacheRouter } from "../routes/staleCacheRoutes";
import { createAdminToken } from "../services/adminToken";
import { jsonCall, startHttpServer, type HttpTestServer } from "./helpers/httpApp";

const ADMIN_SECRET = "test-admin-secret-for-bounded-cache-invalidation-1356";

describe("BoundedCache bounded invalidation (#1356)", () => {
  it("normal path: invalidates matching entries within explicit maxInvalidations bound", () => {
    const cache = new BoundedCache<string>({ maxEntries: 10, defaultTtlMs: 60_000 });
    for (let i = 1; i <= 5; i++) {
      cache.set(`prompts:detail:${i}`, `v${i}`);
    }
    cache.set("other:1", "keep");

    const firstPass = cache.invalidateBounded(
      (key) => key.startsWith("prompts:detail:"),
      { maxInvalidations: 3 },
    );
    expect(firstPass.invalidated).toBe(3);
    expect(firstPass.truncated).toBe(true);
    expect(cache.size).toBe(3);
    expect(cache.get("other:1")).toBe("keep");

    // Retry / follow-up pass drains the remaining matching entries cleanly
    const secondPass = cache.invalidateBounded(
      (key) => key.startsWith("prompts:detail:"),
      { maxInvalidations: 3 },
    );
    expect(secondPass.invalidated).toBe(2);
    expect(secondPass.truncated).toBe(false);
    expect(cache.size).toBe(1);
    expect(cache.get("other:1")).toBe("keep");
  });

  it("enforces maxScanned budget and deduplicates explicit key batches", () => {
    const cache = new BoundedCache<number>({ maxEntries: 10, defaultTtlMs: 60_000 });
    for (let i = 1; i <= 6; i++) cache.set(`k:${i}`, i);

    const scanLimited = cache.invalidateBounded(() => false, {
      maxInvalidations: 5,
      maxScanned: 2,
    });
    expect(scanLimited.scanned).toBe(2);
    expect(scanLimited.truncated).toBe(true);
    expect(scanLimited.invalidated).toBe(0);

    const batchResult = cache.invalidateKeysBounded(
      ["k:1", "k:1", "k:2", "k:3", "k:4"],
      { maxKeys: 2 },
    );
    expect(batchResult.invalidated).toBe(2);
    expect(batchResult.truncated).toBe(true);
    expect(cache.get("k:1")).toBeUndefined();
    expect(cache.get("k:2")).toBeUndefined();
    expect(cache.get("k:3")).toBe(3);
  });

  it("failure path: rejects unbounded or invalid limits", () => {
    const cache = new BoundedCache<string>({ maxEntries: 5, defaultTtlMs: 60_000 });
    expect(() => cache.invalidateBounded(() => true, { maxInvalidations: 0 })).toThrow(
      /maxInvalidations/,
    );
    expect(() => cache.invalidateBounded(() => true, { maxScanned: -1 })).toThrow(/maxScanned/);
    expect(() => cache.invalidateKeysBounded(["a"], { maxKeys: 0 })).toThrow(/maxKeys/);
  });

  it("prevents stale in-flight getOrLoad writes after bounded invalidation", async () => {
    const cache = new BoundedCache<string>({ maxEntries: 5, defaultTtlMs: 60_000 });
    let resolveLoad!: (v: string) => void;
    const inflight = cache.getOrLoad(
      "prompts:detail:race",
      () => new Promise<string>((r) => (resolveLoad = r)),
    );
    await Promise.resolve();

    const inv = cache.invalidateBounded((k) => k.startsWith("prompts:detail:"), {
      maxInvalidations: 2,
    });
    expect(inv.invalidated).toBe(1);

    resolveLoad("stale-value");
    await expect(inflight).resolves.toBe("stale-value");
    expect(cache.get("prompts:detail:race")).toBeUndefined();
  });
});

describe("cacheService.invalidateCacheBounded (#1356)", () => {
  const originalRedisUrl = process.env.REDIS_URL;

  beforeEach(() => {
    vi.clearAllMocks();
    redisMocks.store.clear();
    process.env.REDIS_URL = "redis://127.0.0.1:6379";
  });

  afterEach(() => {
    process.env.REDIS_URL = originalRedisUrl;
  });

  it("normal path: invalidates local and remote keys within maxKeys bound", async () => {
    await cacheSet("prompts:detail:1", "one");
    await cacheSet("prompts:detail:2", "two");
    await cacheSet("prompts:detail:3", "three");

    const first = await invalidateCacheBounded({
      pattern: "prompts:detail:*",
      maxKeys: 2,
      retryDelayMs: 0,
    });
    expect(first.status).toBe("partial");
    expect(first.truncated).toBe(true);
    expect(first.localInvalidated).toBe(2);
    expect(first.remoteInvalidated).toBe(2);
    expect(first.attempts).toBe(1);

    const second = await invalidateCacheBounded({
      pattern: "prompts:detail:*",
      maxKeys: 2,
      retryDelayMs: 0,
    });
    expect(second.status).toBe("completed");
    expect(second.truncated).toBe(false);
    expect(second.remoteInvalidated).toBe(1);
    expect(await cacheGet("prompts:detail:1")).toBeNull();
    expect(await cacheGet("prompts:detail:2")).toBeNull();
    expect(await cacheGet("prompts:detail:3")).toBeNull();
  });

  it("retry path: recovers from transient Redis del failure without serving stale local data", async () => {
    await cacheSet("prompts:metadata:retry", "v1");
    redisMocks.mockClient.del.mockRejectedValueOnce(new Error("ECONNRESET"));

    const report = await invalidateCacheBounded({
      keys: ["prompts:metadata:retry"],
      maxKeys: 10,
      maxRetries: 2,
      retryDelayMs: 0,
    });

    expect(report.status).toBe("completed");
    expect(report.attempts).toBe(2);
    expect(report.localInvalidated).toBe(1);
    expect(report.remoteInvalidated).toBe(1);
  });

  it("failure path: exhausts retries and returns structured failed report while keeping local cache cleared", async () => {
    await cacheSet("prompts:metadata:fail", "v1");
    redisMocks.mockClient.del.mockRejectedValue(new Error("redis unavailable"));

    const report = await invalidateCacheBounded({
      keys: ["prompts:metadata:fail"],
      maxKeys: 10,
      maxRetries: 1,
      retryDelayMs: 0,
    });

    expect(report.status).toBe("failed");
    expect(report.attempts).toBe(2);
    expect(report.localInvalidated).toBe(1);
    expect(report.error).toMatch(/redis unavailable/i);
  });

  it("rejects out-of-range bounds and missing targets", async () => {
    await expect(
      invalidateCacheBounded({ pattern: "prompts:detail:*", maxKeys: 0 }),
    ).rejects.toThrow(/maxKeys/);
    await expect(
      invalidateCacheBounded({
        pattern: "prompts:detail:*",
        maxKeys: MAX_INVALIDATION_KEYS_CAP + 1,
      }),
    ).rejects.toThrow(/maxKeys/);
    await expect(invalidateCacheBounded({})).rejects.toThrow(/required/i);
  });
});

describe("POST /api/stale-cache/invalidate route authorization & guardrails (#1356)", () => {
  let server: HttpTestServer;
  const prevSecret = process.env.ADMIN_TOKEN_SECRET;
  const prevRedis = process.env.REDIS_URL;

  beforeAll(async () => {
    process.env.ADMIN_TOKEN_SECRET = ADMIN_SECRET;
    process.env.REDIS_URL = "redis://127.0.0.1:6379";
    server = await startHttpServer((app) => {
      app.use("/api/stale-cache", staleCacheRouter);
    });
  });

  afterAll(async () => {
    await server?.close();
    process.env.ADMIN_TOKEN_SECRET = prevSecret;
    process.env.REDIS_URL = prevRedis;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    redisMocks.store.clear();
  });

  function tokenWith(scope: string[]) {
    return createAdminToken(ADMIN_SECRET, {
      sub: "ops-cache-admin",
      scope,
      iss: "test",
      aud: "prompt-hash-admin",
    }).token;
  }

  it("authorization path: denies unauthenticated and insufficient-scope callers", async () => {
    const noAuth = await jsonCall(server.baseUrl, "/api/stale-cache/invalidate", {
      method: "POST",
      body: JSON.stringify({ keys: ["prompts:detail:1"] }),
    });
    expect(noAuth.status).toBe(401);

    const readOnlyToken = tokenWith(["health:read"]);
    const wrongScope = await jsonCall(server.baseUrl, "/api/stale-cache/invalidate", {
      method: "POST",
      headers: { Authorization: `Bearer ${readOnlyToken}` },
      body: JSON.stringify({ keys: ["prompts:detail:1"] }),
    });
    expect(wrongScope.status).toBe(401);
  });

  it("normal path: allows cache:write admin to run bounded invalidation", async () => {
    await cacheSet("prompts:detail:ok", "cached");
    const writeToken = tokenWith(["cache:write"]);

    const res = await jsonCall(server.baseUrl, "/api/stale-cache/invalidate", {
      method: "POST",
      headers: { Authorization: `Bearer ${writeToken}` },
      body: JSON.stringify({ keys: ["prompts:detail:ok"], maxKeys: 10 }),
    });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.report.status).toBe("completed");
    expect(res.body.report.remoteInvalidated).toBe(1);
  });

  it("failure path: rejects disallowed wildcard/prefix and returns 503 with Retry-After on remote outage", async () => {
    const writeToken = tokenWith(["cache:write"]);

    const wildcard = await jsonCall(server.baseUrl, "/api/stale-cache/invalidate", {
      method: "POST",
      headers: { Authorization: `Bearer ${writeToken}` },
      body: JSON.stringify({ pattern: "*" }),
    });
    expect(wildcard.status).toBe(400);

    const badPrefix = await jsonCall(server.baseUrl, "/api/stale-cache/invalidate", {
      method: "POST",
      headers: { Authorization: `Bearer ${writeToken}` },
      body: JSON.stringify({ keys: ["admin:session:secret"] }),
    });
    expect(badPrefix.status).toBe(400);

    redisMocks.mockClient.del.mockRejectedValue(new Error("redis down"));
    const failed = await jsonCall(server.baseUrl, "/api/stale-cache/invalidate", {
      method: "POST",
      headers: { Authorization: `Bearer ${writeToken}` },
      body: JSON.stringify({ keys: ["prompts:detail:1"], maxRetries: 0 }),
    });
    expect(failed.status).toBe(503);
    expect(failed.headers.get("retry-after")).toBe("10");
    expect(failed.body.report.status).toBe("failed");
  });
});
