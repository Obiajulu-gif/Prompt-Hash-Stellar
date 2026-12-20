import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_GUARD_THRESHOLDS,
  evaluateRolloutGuard,
  verifyRollback,
} from "../services/flagRolloutGuard";

const flagStore = vi.hoisted(() => {
  const flags = new Map<string, any>();
  const auditBehavior = { failAudit: false };
  return { flags, auditBehavior };
});

vi.mock("../services/featureFlagService.js", () => {
  const getFlag = vi.fn(async (name: string) => flagStore.flags.get(name.toLowerCase()) ?? null);
  const updateFlag = vi.fn(async (name: string, patch: Record<string, unknown>) => {
    const key = name.toLowerCase();
    const existing = flagStore.flags.get(key) ?? {
      name: key,
      status: "disabled",
      rolloutPercentage: 0,
      environments: { development: false, staging: false, production: false },
    };
    const updated = { ...existing, ...patch };
    flagStore.flags.set(key, updated);
    return updated;
  });
  const restoreFlag = vi.fn(async (name: string, snapshot: any) => {
    const key = name.toLowerCase();
    if (snapshot) flagStore.flags.set(key, snapshot);
    else flagStore.flags.delete(key);
  });
  return {
    KNOWN_FEATURE_FLAGS: {},
    snapshotFlag: (f: any) => (f ? { ...f } : null),
    featureFlagService: {
      getFlag,
      updateFlag,
      restoreFlag,
      getAllFlags: vi.fn(async () => Array.from(flagStore.flags.values())),
      createFlag: vi.fn(),
      deleteFlag: vi.fn(),
      evaluateFlag: vi.fn(),
    },
  };
});

vi.mock("../services/adminConfigAudit.js", () => {
  class AuditEvidenceUnavailableError extends Error {
    code = "AUDIT_EVIDENCE_UNAVAILABLE";
    rolledBack = true;
    constructor(message: string) {
      super(message);
    }
  }
  return {
    AuditEvidenceUnavailableError,
    applyAuditedConfigChange: vi.fn(async (opts: any) => {
      const before = await opts.load();
      const value = await opts.apply();
      if (flagStore.auditBehavior.failAudit && opts.requireEvidence !== false) {
        await opts.restore(before);
        throw new AuditEvidenceUnavailableError("Audit store unavailable; config rolled back.");
      }
      return {
        value,
        changeId: "chg-test-1359",
        auditRecorded: !flagStore.auditBehavior.failAudit,
      };
    }),
  };
});

vi.mock("../services/auditTrail", () => ({
  recordAuditEvent: vi.fn().mockResolvedValue(undefined),
}));

import { featureFlagRouter } from "../routes/featureFlagRoutes";
import { createAdminToken } from "../services/adminToken";
import { jsonCall, startHttpServer, type HttpTestServer } from "./helpers/httpApp";

const ADMIN_SECRET = "test-admin-secret-for-feature-rollout-guardrails-1359";
const healthy = { errorRate: 0.01, p1Incident: false, invariantViolations: 0, sampleSize: 120 };

describe("feature rollout guardrails unit policy (#1359)", () => {
  it("normal path: allows safe production step increase and staging-soaked high-risk ramp", () => {
    const stepOk = evaluateRolloutGuard(
      {
        flag: "prompt_preview_v2",
        scope: "marketplace",
        environment: "production",
        previousRolloutPercentage: 25,
        rolloutPercentage: 50,
      },
      healthy,
    );
    expect(stepOk.allow).toBe(true);
    expect(stepOk.recommendedAction).toBe("proceed");

    const soakedOk = evaluateRolloutGuard(
      {
        flag: "stellar_atomic_settlement",
        scope: "settlement",
        environment: "production",
        previousRolloutPercentage: 10,
        rolloutPercentage: 25,
        stagingSoaked: true,
      },
      healthy,
    );
    expect(soakedOk.allow).toBe(true);
    expect(soakedOk.recommendedAction).toBe("proceed");
  });

  it("failure path: blocks excessive production ramp jump and insufficient sample size", () => {
    const tooFast = evaluateRolloutGuard(
      {
        flag: "prompt_preview_v2",
        scope: "marketplace",
        environment: "production",
        previousRolloutPercentage: 10,
        rolloutPercentage: 80,
      },
      healthy,
    );
    expect(tooFast.allow).toBe(false);
    expect(tooFast.recommendedAction).toBe("hold");
    expect(tooFast.reasons.join(" ")).toMatch(/exceeds maximum production step/i);

    const lowSample = evaluateRolloutGuard(
      {
        flag: "stellar_atomic_settlement",
        scope: "settlement",
        environment: "production",
        previousRolloutPercentage: 10,
        rolloutPercentage: 25,
        stagingSoaked: true,
      },
      { ...healthy, sampleSize: 12 },
    );
    expect(lowSample.allow).toBe(false);
    expect(lowSample.reasons.join(" ")).toMatch(/below minimum/i);
  });

  it("retry & rollback path: enforces cooldown after rollback and always permits decreasing blast radius", () => {
    const now = 1_700_000_000_000;
    const blockedDuringCooldown = evaluateRolloutGuard(
      {
        flag: "prompt_preview_v2",
        scope: "marketplace",
        environment: "production",
        rolloutPercentage: 10,
        lastRollbackAtMs: now - 60_000,
        nowMs: now,
      },
      healthy,
    );
    expect(blockedDuringCooldown.allow).toBe(false);
    expect(blockedDuringCooldown.reasons.join(" ")).toMatch(/cooldown active/i);

    // Decreasing to 0% is always allowed during cooldown
    const decreaseAllowed = evaluateRolloutGuard(
      {
        flag: "prompt_preview_v2",
        scope: "marketplace",
        environment: "production",
        previousRolloutPercentage: 50,
        rolloutPercentage: 0,
        lastRollbackAtMs: now - 60_000,
        nowMs: now,
      },
      healthy,
    );
    expect(decreaseAllowed.allow).toBe(true);

    // Retrying after cooldown window expires succeeds
    const afterCooldown = evaluateRolloutGuard(
      {
        flag: "prompt_preview_v2",
        scope: "marketplace",
        environment: "production",
        rolloutPercentage: 10,
        lastRollbackAtMs: now - DEFAULT_GUARD_THRESHOLDS.rollbackCooldownMs! - 1_000,
        nowMs: now,
      },
      healthy,
    );
    expect(afterCooldown.allow).toBe(true);
  });

  it("verifies rollback evidence strictly", () => {
    expect(
      verifyRollback({
        flagDisabledEverywhere: true,
        noPartialWrites: true,
        invariantsPass: true,
        noLedgerDrift: true,
      }).verified,
    ).toBe(true);
  });
});

describe("featureFlagRoutes guardrail enforcement & kill-switch (#1359)", () => {
  let server: HttpTestServer;
  const prevSecret = process.env.ADMIN_TOKEN_SECRET;

  beforeAll(async () => {
    process.env.ADMIN_TOKEN_SECRET = ADMIN_SECRET;
    server = await startHttpServer((app) => {
      app.use("/api/flags", featureFlagRouter);
    });
  });

  afterAll(async () => {
    await server?.close();
    process.env.ADMIN_TOKEN_SECRET = prevSecret;
  });

  beforeEach(() => {
    flagStore.flags.clear();
    flagStore.auditBehavior.failAudit = false;
    flagStore.flags.set("prompt_search_v2", {
      name: "prompt_search_v2",
      status: "enabled",
      rolloutPercentage: 10,
      environments: { development: true, staging: true, production: true },
    });
  });

  function tokenWith(scope: string[]) {
    return createAdminToken(ADMIN_SECRET, {
      sub: "ops-flag-admin",
      scope,
      iss: "test",
      aud: "prompt-hash-admin",
    }).token;
  }

  it("authorization path: blocks unauthenticated and flags:read tokens from mutating or emergency-disabling flags", async () => {
    const noAuth = await jsonCall(server.baseUrl, "/api/flags/prompt_search_v2", {
      method: "PATCH",
      body: JSON.stringify({ rolloutPercentage: 20, rolloutHealth: healthy }),
    });
    expect(noAuth.status).toBe(401);

    const readOnly = tokenWith(["flags:read"]);
    const deniedPatch = await jsonCall(server.baseUrl, "/api/flags/prompt_search_v2", {
      method: "PATCH",
      headers: { Authorization: `Bearer ${readOnly}` },
      body: JSON.stringify({ rolloutPercentage: 20, rolloutHealth: healthy }),
    });
    expect(deniedPatch.status).toBe(401);

    const deniedKillSwitch = await jsonCall(
      server.baseUrl,
      "/api/flags/prompt_search_v2/emergency-disable",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${readOnly}` },
        body: JSON.stringify({ reason: "incident" }),
      },
    );
    expect(deniedKillSwitch.status).toBe(401);
  });

  it("normal, failure, and retry paths: enforces step guardrail, supports emergency kill-switch, and retries cleanly after audit outage", async () => {
    const writeToken = tokenWith(["flags:write"]);

    // Failure: 10% -> 90% jump in production is blocked with 409
    const blockedJump = await jsonCall(server.baseUrl, "/api/flags/prompt_search_v2", {
      method: "PATCH",
      headers: { Authorization: `Bearer ${writeToken}` },
      body: JSON.stringify({ rolloutPercentage: 90, rolloutHealth: healthy }),
    });
    expect(blockedJump.status).toBe(409);
    expect(blockedJump.body.allow).toBe(false);
    expect(blockedJump.body.recommendedAction).toBe("hold");

    // Normal: 10% -> 25% step succeeds
    const safeRamp = await jsonCall(server.baseUrl, "/api/flags/prompt_search_v2", {
      method: "PATCH",
      headers: { Authorization: `Bearer ${writeToken}` },
      body: JSON.stringify({ rolloutPercentage: 25, rolloutHealth: healthy }),
    });
    expect(safeRamp.status).toBe(200);
    expect(safeRamp.body.rolloutPercentage).toBe(25);

    // Audit store transient outage rolls back and returns 503 + Retry-After
    flagStore.auditBehavior.failAudit = true;
    const auditDown = await jsonCall(server.baseUrl, "/api/flags/prompt_search_v2", {
      method: "PATCH",
      headers: { Authorization: `Bearer ${writeToken}` },
      body: JSON.stringify({ rolloutPercentage: 35, rolloutHealth: healthy }),
    });
    expect(auditDown.status).toBe(503);
    expect(auditDown.headers.get("retry-after")).toBe("30");
    expect(auditDown.body.rolledBack).toBe(true);
    expect(flagStore.flags.get("prompt_search_v2").rolloutPercentage).toBe(25);

    // Retry succeeds once audit store recovers
    flagStore.auditBehavior.failAudit = false;
    const retryOk = await jsonCall(server.baseUrl, "/api/flags/prompt_search_v2", {
      method: "PATCH",
      headers: { Authorization: `Bearer ${writeToken}` },
      body: JSON.stringify({ rolloutPercentage: 35, rolloutHealth: healthy }),
    });
    expect(retryOk.status).toBe(200);
    expect(retryOk.body.rolloutPercentage).toBe(35);

    // Emergency kill-switch succeeds even if audit store is degraded
    flagStore.auditBehavior.failAudit = true;
    const kill = await jsonCall(
      server.baseUrl,
      "/api/flags/prompt_search_v2/emergency-disable",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${writeToken}` },
        body: JSON.stringify({
          reason: "P1 error spike",
          noPartialWrites: true,
          invariantsPass: true,
          noLedgerDrift: true,
        }),
      },
    );
    expect(kill.status).toBe(200);
    expect(kill.body.flag.status).toBe("disabled");
    expect(kill.body.verification.verified).toBe(true);
    expect(kill.body.auditRecorded).toBe(false);
  });
});
