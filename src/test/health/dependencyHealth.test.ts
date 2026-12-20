import { describe, expect, it } from "vitest";
import {
  DEFAULT_RETRY_AFTER_MS,
  MAX_IMPACT_LENGTH,
  describeDependencyDetails,
  formatRetryDelay,
  hasCriticalOutage,
  normalizeDependencyHealth,
  retryAfterDelayMs,
} from "../../lib/health/dependencyHealth";

describe("normalizeDependencyHealth", () => {
  it("maps a healthy readiness payload", () => {
    const view = normalizeDependencyHealth(
      {
        status: "ok",
        checkedAt: "2026-11-21T10:00:00.000Z",
        cached: false,
        dependencies: [
          { name: "database", status: "up", critical: true, latencyMs: 3 },
          { name: "stellar_rpc", status: "up", critical: false, latencyMs: 41.6 },
        ],
      },
      200,
    );

    expect(view.reported).toBe(true);
    expect(view.status).toBe("ok");
    expect(view.dependencies).toEqual([
      { name: "database", status: "up", critical: true, latencyMs: 3 },
      { name: "stellar_rpc", status: "up", critical: false, latencyMs: 42 },
    ]);
    expect(hasCriticalOutage(view)).toBe(false);
  });

  it("keeps documented reason codes but drops everything else", () => {
    const view = normalizeDependencyHealth(
      {
        status: "degraded",
        dependencies: [
          {
            name: "indexer",
            status: "degraded",
            critical: false,
            latencyMs: 4,
            reason: "unhealthy",
            detail: "mongo-primary.internal:27017",
            observed: { host: "mongo-primary.internal" },
          },
          {
            name: "stellar_rpc",
            status: "down",
            critical: false,
            latencyMs: 2003,
            reason: "connect ECONNREFUSED 10.0.0.7:8000",
          },
        ],
      },
      200,
    );

    expect(view.dependencies[0]).toEqual({
      name: "indexer",
      status: "degraded",
      critical: false,
      latencyMs: 4,
      reason: "unhealthy",
    });
    expect(view.dependencies[1].reason).toBeUndefined();
    expect(JSON.stringify(view)).not.toContain("mongo-primary");
    expect(JSON.stringify(view)).not.toContain("10.0.0.7");
  });

  it("drops malformed dependency entries instead of rendering them", () => {
    const view = normalizeDependencyHealth(
      {
        status: "degraded",
        dependencies: [
          { name: "", status: "up", critical: true, latencyMs: 1 },
          { name: "database", status: "exploded", critical: true, latencyMs: 1 },
          { status: "up", critical: false, latencyMs: 1 },
          null,
          "not-a-dependency",
          { name: "indexer", status: "down", critical: false, latencyMs: -5 },
        ],
      },
      200,
    );

    expect(view.dependencies).toEqual([
      { name: "indexer", status: "down", critical: false, latencyMs: 0 },
    ]);
  });

  it("treats the legacy {status:'ok'} payload as not reporting dependencies", () => {
    const view = normalizeDependencyHealth(
      { status: "ok", timestamp: "2026-11-21T10:00:00.000Z", uptime: 10 },
      200,
    );

    expect(view).toMatchObject({ status: "ok", reported: false, dependencies: [] });
  });

  it("classifies an unparsable 5xx body as an outage", () => {
    expect(normalizeDependencyHealth(null, 503)).toMatchObject({
      status: "down",
      reported: false,
    });
  });

  it("flags a critical outage only for a critical dependency", () => {
    const down = (critical: boolean) =>
      normalizeDependencyHealth(
        {
          status: "down",
          dependencies: [{ name: "database", status: "down", critical, latencyMs: 2 }],
        },
        503,
      );

    expect(hasCriticalOutage(down(true))).toBe(true);
    expect(hasCriticalOutage(down(false))).toBe(false);
  });
});

describe("retryAfterDelayMs", () => {
  const now = Date.parse("2026-11-21T10:00:00.000Z");

  it("parses delta-seconds", () => {
    expect(retryAfterDelayMs("5", now)).toBe(5_000);
    expect(retryAfterDelayMs(" 0 ", now)).toBe(0);
  });

  it("parses an HTTP date and never returns a negative delay", () => {
    expect(retryAfterDelayMs("Sat, 21 Nov 2026 10:00:10 GMT", now)).toBe(10_000);
    expect(retryAfterDelayMs("Sat, 21 Nov 2026 09:59:00 GMT", now)).toBe(0);
  });

  it("clamps to a minute and falls back when unusable", () => {
    expect(retryAfterDelayMs("600", now)).toBe(60_000);
    expect(retryAfterDelayMs("soon", now)).toBe(DEFAULT_RETRY_AFTER_MS);
    expect(retryAfterDelayMs(null, now)).toBe(DEFAULT_RETRY_AFTER_MS);
    expect(retryAfterDelayMs(undefined, now)).toBe(DEFAULT_RETRY_AFTER_MS);
  });
});

describe("formatRetryDelay", () => {
  it("renders seconds and minutes", () => {
    expect(formatRetryDelay(5_000)).toBe("5s");
    expect(formatRetryDelay(60_000)).toBe("1m");
    expect(formatRetryDelay(90_000)).toBe("1m 30s");
  });
});

describe("public dependency details (#1411)", () => {
  const base = { name: "stellar_rpc", critical: false, latencyMs: 2003 };

  it("copies valid details and keeps impact only for unhealthy dependencies", () => {
    const view = normalizeDependencyHealth(
      {
        status: "degraded",
        dependencies: [
          {
            ...base,
            status: "down",
            reason: "timeout",
            attempts: 3,
            checkedAt: "2026-11-21T10:05:00.000Z",
            since: "2026-11-21T10:00:00.000Z",
            lastHealthyAt: "2026-11-21T09:59:30.000Z",
            consecutiveFailures: 4,
            impact: "Purchases may fail. Please retry shortly.",
            affectedFeatures: ["purchase", "unlock"],
          },
          {
            name: "database",
            status: "up",
            critical: true,
            latencyMs: 3,
            attempts: 1,
            impact: "should be dropped while up",
            affectedFeatures: ["marketplace"],
          },
        ],
      },
      200,
    );

    expect(view.dependencies[0]).toEqual({
      ...base,
      status: "down",
      reason: "timeout",
      attempts: 3,
      checkedAt: "2026-11-21T10:05:00.000Z",
      since: "2026-11-21T10:00:00.000Z",
      lastHealthyAt: "2026-11-21T09:59:30.000Z",
      consecutiveFailures: 4,
      impact: "Purchases may fail. Please retry shortly.",
      affectedFeatures: ["purchase", "unlock"],
    });
    expect(view.dependencies[1].impact).toBeUndefined();
    expect(view.dependencies[1].affectedFeatures).toEqual(["marketplace"]);
  });

  it("drops each malformed field on its own without dropping the dependency", () => {
    const view = normalizeDependencyHealth(
      {
        status: "degraded",
        dependencies: [
          {
            ...base,
            status: "degraded",
            attempts: 999,
            checkedAt: "yesterday-ish",
            since: 12345,
            lastHealthyAt: "not a date",
            consecutiveFailures: -1,
            impact: "x".repeat(MAX_IMPACT_LENGTH + 1),
            affectedFeatures: ["purchase", "<script>", "Mongo Primary", 7],
          },
        ],
      },
      200,
    );

    expect(view.dependencies).toHaveLength(1);
    expect(view.dependencies[0]).toEqual({
      ...base,
      status: "degraded",
      affectedFeatures: ["purchase"],
    });
  });

  it("older servers without details still normalise exactly as before", () => {
    const view = normalizeDependencyHealth(
      { status: "ok", dependencies: [{ name: "database", status: "up", critical: true, latencyMs: 3 }] },
      200,
    );
    expect(view.dependencies[0]).toEqual({ name: "database", status: "up", critical: true, latencyMs: 3 });
  });

  it("describes outage duration, failure streak and retries", () => {
    const now = Date.parse("2026-11-21T10:05:00.000Z");
    expect(
      describeDependencyDetails(
        {
          ...base,
          status: "down",
          since: "2026-11-21T10:00:00.000Z",
          consecutiveFailures: 3,
          attempts: 2,
          lastHealthyAt: null,
        },
        now,
      ),
    ).toBe("Unavailable for 5m · 3 failed checks in a row · retried 1× · not yet seen healthy");

    expect(describeDependencyDetails({ ...base, status: "up", attempts: 2 }, now)).toBe(
      "recovered after 2 attempts",
    );
    expect(describeDependencyDetails({ ...base, status: "up", attempts: 1 }, now)).toBeNull();
    // A future `since` (clock skew) is ignored rather than shown as negative time.
    expect(
      describeDependencyDetails({ ...base, status: "degraded", since: "2026-11-21T11:00:00.000Z" }, now),
    ).toBeNull();
  });
});
