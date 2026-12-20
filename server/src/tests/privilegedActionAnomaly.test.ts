import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Anomaly detection for suspicious high-impact privileged actions (#1408).
 *
 * Pure scoring, the bounded ledger and the alert store are exercised directly.
 * The HTTP surface runs the real `requireAdminScope` (real HMAC admin tokens),
 * the real guard and the real review router on an ephemeral port; only the
 * audit sink is mocked so assertions can inspect what would be persisted.
 */

vi.mock("../services/auditTrail", () => ({
  recordAuditEvent: vi.fn().mockResolvedValue(undefined),
}));

import type { Request, Response } from "express";
import { recordAuditEvent } from "../services/auditTrail";
import { requireAdminScope, type AdminRequest } from "../middleware/adminAuth";
import { createAdminToken } from "../services/adminToken";
import { privilegedAnomalyGuard, ANOMALY_APPROVAL_HEADER } from "../middleware/privilegedAnomalyGuard";
import { privilegedAnomalyRouter } from "../routes/privilegedAnomalyRoutes";
import {
  AlertResolutionError,
  AnomalyAlertStore,
  anomalyAlertStore,
  DEFAULT_ANOMALY_THRESHOLDS,
  normalizeIp,
  parseAnomalyMode,
  parseBusinessHours,
  PrivilegedActivityLedger,
  privilegedActivityLedger,
  scorePrivilegedAction,
  type ActorObservation,
  type AnomalyMode,
  type PrivilegedActionContext,
} from "../services/privilegedActionAnomaly";
import { jsonCall, startHttpServer, type HttpTestServer } from "./helpers/httpApp";

/** `jsonCall` with an object body serialized for us. */
const call = (
  baseUrl: string,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
) =>
  jsonCall(baseUrl, path, {
    method: init.method,
    headers: init.headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

const QUIET: ActorObservation = {
  actionsInWindow: 1,
  distinctTargetsInWindow: 1,
  priorActions: 0,
  ipSeenBefore: true,
  actionSeenBefore: false,
  authDenialsFromIp: 0,
  failureStreak: 0,
};

const ctx = (overrides: Partial<PrivilegedActionContext> = {}): PrivilegedActionContext => ({
  actor: "ops-alice",
  action: "payout_ledger_entry",
  target: "GCREATOR1",
  ip: "203.0.113.5",
  now: Date.UTC(2026, 11, 19, 12, 0, 0),
  ...overrides,
});

const auditActions = () =>
  vi.mocked(recordAuditEvent).mock.calls.map(([event]) => (event as { action: string }).action);

// ---------------------------------------------------------------------------
// Pure scoring
// ---------------------------------------------------------------------------

describe("scorePrivilegedAction", () => {
  it("normal path: a quiet first action is allowed with no signals", () => {
    const result = scorePrivilegedAction(ctx(), QUIET);
    expect(result).toMatchObject({ decision: "allow", score: 0, signals: [] });
  });

  it("a single signal can raise an alert but never a hold", () => {
    const result = scorePrivilegedAction(ctx(), { ...QUIET, actionsInWindow: 40 });
    expect(result.signals.map((s) => s.code)).toEqual(["action_burst"]);
    expect(result.decision).toBe("alert");
  });

  it("holds only with corroborating signals, and explains each one", () => {
    const result = scorePrivilegedAction(ctx(), {
      ...QUIET,
      actionsInWindow: 25,
      distinctTargetsInWindow: 12,
    });
    expect(result.decision).toBe("hold");
    expect(result.score).toBe(78); // (30 + 30) × 1.3
    for (const signal of result.signals) {
      expect(signal.explanation.length).toBeGreaterThan(10);
      expect(signal).toHaveProperty("observed");
      expect(signal).toHaveProperty("threshold");
    }
  });

  it("dampens lower-impact actions with the impact weight", () => {
    const obs = { ...QUIET, actionsInWindow: 25, distinctTargetsInWindow: 12 };
    const payout = scorePrivilegedAction(ctx(), obs);
    const clear = scorePrivilegedAction(ctx({ action: "allowlist_override_clear" }), obs);
    expect(clear.score).toBeLessThan(payout.score);
    expect(clear.decision).toBe("alert"); // 60 × 0.8 = 48 < holdAt
  });

  it("new IP and first-use signals need an established baseline", () => {
    const fresh = scorePrivilegedAction(ctx(), { ...QUIET, ipSeenBefore: false });
    expect(fresh.signals).toEqual([]);

    const established = scorePrivilegedAction(ctx(), {
      ...QUIET,
      priorActions: 10,
      ipSeenBefore: false,
      actionSeenBefore: false,
    });
    expect(established.signals.map((s) => s.code)).toEqual(["new_source_ip", "first_use_of_action"]);
    expect(established.decision).toBe("alert"); // (25 + 15) × 1.3 = 52 < 60
  });

  it("is deterministic for the same input", () => {
    const obs = { ...QUIET, authDenialsFromIp: 5, failureStreak: 4 };
    expect(scorePrivilegedAction(ctx(), obs)).toEqual(scorePrivilegedAction(ctx(), obs));
  });

  it("off-hours fires only when business hours are configured, including windows that wrap midnight", () => {
    const at3am = ctx({ now: Date.UTC(2026, 11, 19, 3, 0, 0) });
    expect(scorePrivilegedAction(at3am, QUIET).signals).toEqual([]);

    const day = { ...DEFAULT_ANOMALY_THRESHOLDS, businessHoursUtc: { start: 7, end: 20 } };
    expect(scorePrivilegedAction(at3am, QUIET, day).signals.map((s) => s.code)).toEqual(["off_hours"]);

    const night = { ...DEFAULT_ANOMALY_THRESHOLDS, businessHoursUtc: { start: 22, end: 6 } };
    expect(scorePrivilegedAction(at3am, QUIET, night).signals).toEqual([]);
  });
});

describe("config parsing", () => {
  it("defaults to shadow mode for missing or unknown values", () => {
    expect(parseAnomalyMode(undefined)).toBe("shadow");
    expect(parseAnomalyMode("ENFORCE")).toBe("enforce");
    expect(parseAnomalyMode("yes")).toBe("shadow");
  });

  it("disables off-hours for malformed business hours", () => {
    expect(parseBusinessHours("7-20")).toEqual({ start: 7, end: 20 });
    expect(parseBusinessHours("22-6")).toEqual({ start: 22, end: 6 });
    expect(parseBusinessHours("9-9")).toBeNull();
    expect(parseBusinessHours("25-3")).toBeNull();
    expect(parseBusinessHours("nine to five")).toBeNull();
  });

  it("normalizes X-Forwarded-For to its first hop", () => {
    expect(normalizeIp("198.51.100.7, 10.0.0.1")).toBe("198.51.100.7");
    expect(normalizeIp(["198.51.100.8"])).toBe("198.51.100.8");
    expect(normalizeIp("")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

describe("PrivilegedActivityLedger", () => {
  it("builds observations from recorded attempts inside the window only", () => {
    const ledger = new PrivilegedActivityLedger();
    const t0 = Date.UTC(2026, 11, 19, 12, 0, 0);
    for (let i = 0; i < 4; i++) ledger.recordAttempt(ctx({ target: `G${i}`, now: t0 + i }));

    const inside = ledger.observe(ctx({ target: "G9", now: t0 + 1000 }));
    expect(inside).toMatchObject({
      actionsInWindow: 5,
      distinctTargetsInWindow: 5,
      priorActions: 4,
      ipSeenBefore: true,
      actionSeenBefore: true,
    });

    const later = ledger.observe(ctx({ now: t0 + DEFAULT_ANOMALY_THRESHOLDS.windowMs + 10 }));
    expect(later.actionsInWindow).toBe(1);
    expect(later.priorActions).toBe(4); // the baseline survives the window
  });

  it("observe() never records (dry runs cannot shift a baseline)", () => {
    const ledger = new PrivilegedActivityLedger();
    ledger.observe(ctx());
    ledger.observe(ctx());
    expect(ledger.size.actors).toBe(0);
  });

  it("tracks failure streaks from outcomes and resets on success", () => {
    const ledger = new PrivilegedActivityLedger();
    ledger.recordAttempt(ctx());
    ledger.recordOutcome("ops-alice", false);
    ledger.recordOutcome("ops-alice", false);
    expect(ledger.observe(ctx()).failureStreak).toBe(2);
    ledger.recordOutcome("ops-alice", true);
    expect(ledger.observe(ctx()).failureStreak).toBe(0);
  });

  it("stays bounded under a flood of actors, IPs and denials", () => {
    const ledger = new PrivilegedActivityLedger({
      maxActors: 5,
      maxEventsPerActor: 3,
      maxIpsPerActor: 2,
      maxDenialIps: 4,
      maxDenialsPerIp: 2,
    });
    for (let i = 0; i < 50; i++) {
      ledger.recordAttempt(ctx({ actor: `a${i}` }));
      ledger.recordAuthDenial(`198.51.100.${i}`);
    }
    expect(ledger.size).toEqual({ actors: 5, denialIps: 4 });

    for (let i = 0; i < 10; i++) {
      ledger.recordAttempt(ctx({ actor: "busy", ip: `192.0.2.${i}` }));
      ledger.recordAuthDenial("192.0.2.200");
    }
    const obs = ledger.observe(ctx({ actor: "busy", ip: "192.0.2.200" }));
    expect(obs.actionsInWindow).toBe(4); // 3 kept + the current one
    expect(obs.authDenialsFromIp).toBe(2);
    expect(ledger.observe(ctx({ actor: "busy", ip: "192.0.2.0" })).ipSeenBefore).toBe(false);
  });

  it("resetActor clears a false-positive baseline", () => {
    const ledger = new PrivilegedActivityLedger();
    ledger.recordAttempt(ctx());
    expect(ledger.resetActor("ops-alice")).toBe(true);
    expect(ledger.observe(ctx()).priorActions).toBe(0);
    expect(ledger.resetActor("ops-alice")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Alert store
// ---------------------------------------------------------------------------

describe("AnomalyAlertStore", () => {
  let clock = 0;
  const holdAssessment = scorePrivilegedAction(ctx(), {
    ...QUIET,
    actionsInWindow: 25,
    distinctTargetsInWindow: 12,
  });
  const alertAssessment = scorePrivilegedAction(ctx(), { ...QUIET, actionsInWindow: 40 });
  const store = () => new AnomalyAlertStore({ maxAlerts: 3, approvalTtlMs: 1_000, now: () => clock });

  beforeEach(() => {
    clock = Date.UTC(2026, 11, 19, 12, 0, 0);
  });

  it("deduplicates retried holds for the same actor, action and target", () => {
    const s = store();
    const first = s.raise(ctx(), holdAssessment, true);
    const second = s.raise(ctx(), holdAssessment, true);
    expect(second.id).toBe(first.id);
    expect(second.occurrences).toBe(2);
    expect(s.raise(ctx({ target: "OTHER" }), holdAssessment, true).id).not.toBe(first.id);
  });

  it("enforces four-eyes resolution and decision/kind compatibility", () => {
    const s = store();
    const hold = s.raise(ctx(), holdAssessment, true);
    const alert = s.raise(ctx({ target: "X" }), alertAssessment, false);

    expect(() => s.resolve(hold.id, "ops-alice", "approved")).toThrow(
      expect.objectContaining({ code: "SELF_APPROVAL_FORBIDDEN" }),
    );
    expect(() => s.resolve(hold.id, "ops-bob", "acknowledged")).toThrow(
      expect.objectContaining({ code: "INVALID_DECISION" }),
    );
    expect(() => s.resolve(alert.id, "ops-bob", "approved")).toThrow(
      expect.objectContaining({ code: "INVALID_DECISION" }),
    );
    expect(() => s.resolve("missing", "ops-bob", "approved")).toThrow(AlertResolutionError);

    expect(s.resolve(alert.id, "ops-bob", "acknowledged").status).toBe("acknowledged");
    expect(s.resolve(hold.id, "ops-bob", "approved", "verified on call")).toMatchObject({
      status: "approved",
      resolvedBy: "ops-bob",
    });
    expect(() => s.resolve(hold.id, "ops-carol", "rejected")).toThrow(
      expect.objectContaining({ code: "NOT_RESOLVABLE" }),
    );
  });

  it("retry path: an approval is bound, one-shot and expires", () => {
    const s = store();
    const hold = s.raise(ctx(), holdAssessment, true);
    expect(s.consumeApproval(hold.id, ctx())).toEqual({ ok: false, code: "APPROVAL_PENDING" });

    s.resolve(hold.id, "ops-bob", "approved");
    expect(s.consumeApproval(hold.id, ctx({ target: "SOMEONE_ELSE" }))).toEqual({
      ok: false,
      code: "APPROVAL_MISMATCH",
    });
    expect(s.consumeApproval(hold.id, ctx({ actor: "ops-mallory" }))).toEqual({
      ok: false,
      code: "APPROVAL_MISMATCH",
    });
    expect(s.consumeApproval(hold.id, ctx())).toMatchObject({ ok: true });
    expect(s.consumeApproval(hold.id, ctx())).toEqual({ ok: false, code: "APPROVAL_CONSUMED" });

    const late = s.raise(ctx({ target: "LATE" }), holdAssessment, true);
    s.resolve(late.id, "ops-bob", "approved");
    clock += 1_001;
    expect(s.consumeApproval(late.id, ctx({ target: "LATE" }))).toEqual({
      ok: false,
      code: "APPROVAL_EXPIRED",
    });

    const denied = s.raise(ctx({ target: "NO" }), holdAssessment, true);
    s.resolve(denied.id, "ops-bob", "rejected");
    expect(s.consumeApproval(denied.id, ctx({ target: "NO" }))).toEqual({
      ok: false,
      code: "APPROVAL_REJECTED",
    });
  });

  it("evicts resolved alerts before open ones when full", () => {
    const s = store();
    const a = s.raise(ctx({ target: "A" }), alertAssessment, false);
    s.raise(ctx({ target: "B" }), holdAssessment, true);
    s.raise(ctx({ target: "C" }), holdAssessment, true);
    s.resolve(a.id, "ops-bob", "acknowledged");
    s.raise(ctx({ target: "D" }), holdAssessment, true);
    expect(s.size).toBe(3);
    expect(s.get(a.id)).toBeUndefined();
    expect(s.list("open").map((x) => x.target).sort()).toEqual(["B", "C", "D"]);
  });
});

// ---------------------------------------------------------------------------
// Guard (unit)
// ---------------------------------------------------------------------------

function mockRes() {
  const listeners: Record<string, () => void> = {};
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json: vi.fn(() => res),
    setHeader(name: string, value: string) {
      res.headers[name] = value;
    },
    once(event: string, fn: () => void) {
      listeners[event] = fn;
    },
    finish() {
      listeners.finish?.();
    },
  };
  return res;
}

const adminReq = (sub = "ops-alice", headers: Record<string, string> = {}) =>
  ({ admin: { sub }, headers, socket: { remoteAddress: "203.0.113.5" }, body: { creatorAddress: "GCREATOR1" } }) as unknown as AdminRequest;

describe("privilegedAnomalyGuard (unit)", () => {
  const ledger = new PrivilegedActivityLedger();
  const alerts = new AnomalyAlertStore();
  const guard = (mode: AnomalyMode) =>
    privilegedAnomalyGuard({
      action: "payout_ledger_entry",
      target: (req) => req.body?.creatorAddress,
      mode: () => mode,
      ledger,
      alerts,
    });

  beforeEach(() => {
    ledger.reset();
    alerts.clear();
    vi.mocked(recordAuditEvent).mockClear();
  });

  it("is a complete no-op when mode is off", () => {
    const next = vi.fn();
    guard("off")(adminReq(), mockRes(), next);
    expect(next).toHaveBeenCalledOnce();
    expect(ledger.size.actors).toBe(0);
  });

  it("fails open when mounted without an authenticated admin", () => {
    const next = vi.fn();
    guard("enforce")({ headers: {}, body: {} } as unknown as AdminRequest, mockRes(), next);
    expect(next).toHaveBeenCalledOnce();
  });

  it("failure path: an internal error fails open and calls next exactly once", () => {
    const broken = new PrivilegedActivityLedger();
    vi.spyOn(broken, "observe").mockImplementation(() => {
      throw new Error("boom");
    });
    const next = vi.fn();
    privilegedAnomalyGuard({ action: "payout_ledger_entry", mode: () => "enforce", ledger: broken, alerts })(
      adminReq(),
      mockRes(),
      next,
    );
    expect(next).toHaveBeenCalledOnce();
  });

  it("does not call next twice when the downstream handler throws", () => {
    const next = vi.fn(() => {
      throw new Error("handler exploded");
    });
    expect(() => guard("enforce")(adminReq(), mockRes(), next)).toThrow("handler exploded");
    expect(next).toHaveBeenCalledOnce();
  });

  it("feeds handler outcomes back into the failure streak", () => {
    for (let i = 0; i < 3; i++) {
      const res = mockRes();
      guard("shadow")(adminReq(), res, vi.fn());
      res.statusCode = 500;
      res.finish();
    }
    expect(ledger.observe(ctx()).failureStreak).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// HTTP: real admin tokens, guard, and review routes
// ---------------------------------------------------------------------------

describe("privileged anomaly HTTP surface", () => {
  const SECRET = "privileged-anomaly-test-secret-32b";
  const AUD = "prompt-hash-admin";
  const saved = {
    secret: process.env.ADMIN_TOKEN_SECRET,
    aud: process.env.ADMIN_TOKEN_AUDIENCE,
    mode: process.env.PRIVILEGED_ANOMALY_MODE,
  };
  let http: HttpTestServer;
  let handlerCalls = 0;

  const token = (sub: string, scope: string[]) =>
    `Bearer ${createAdminToken(SECRET, { sub, scope, iss: "test", aud: AUD }).token}`;
  const ALICE = () => token("ops-alice", ["payouts:write"]);
  const BOB_REVIEW = () => token("ops-bob", ["anomaly:read", "anomaly:write"]);
  const ALICE_REVIEW = () => token("ops-alice", ["anomaly:read", "anomaly:write"]);
  const READER = () => token("ops-reader", ["anomaly:read"]);

  const payout = (creator: string, headers: Record<string, string> = {}) =>
    call(http.baseUrl, "/api/payouts/entry", {
      method: "POST",
      headers: { authorization: ALICE(), "x-forwarded-for": "203.0.113.5", ...headers },
      body: { creatorAddress: creator },
    });

  /** Drive alice past the burst and fan-out thresholds (corroborated → hold). */
  async function heat() {
    for (let i = 0; i < 12; i++) await payout(`GHEAT${i}`);
  }

  beforeAll(async () => {
    process.env.ADMIN_TOKEN_SECRET = SECRET;
    process.env.ADMIN_TOKEN_AUDIENCE = AUD;
    http = await startHttpServer((app) => {
      app.post(
        "/api/payouts/entry",
        requireAdminScope("payouts:write"),
        privilegedAnomalyGuard({
          action: "payout_ledger_entry",
          target: (req: Request) => req.body?.creatorAddress,
        }),
        (req: Request, res: Response) => {
          handlerCalls += 1;
          res.status(req.body?.creatorAddress === "GFAIL" ? 500 : 201).json({ ok: true });
        },
      );
      app.use("/api/admin/privileged-anomalies", privilegedAnomalyRouter);
    });
  });

  afterAll(async () => {
    await http.close();
    for (const [key, env] of [
      ["secret", "ADMIN_TOKEN_SECRET"],
      ["aud", "ADMIN_TOKEN_AUDIENCE"],
      ["mode", "PRIVILEGED_ANOMALY_MODE"],
    ] as const) {
      if (saved[key] === undefined) delete process.env[env];
      else process.env[env] = saved[key];
    }
  });

  beforeEach(() => {
    privilegedActivityLedger.reset();
    anomalyAlertStore.clear();
    handlerCalls = 0;
    vi.mocked(recordAuditEvent).mockClear();
    process.env.PRIVILEGED_ANOMALY_MODE = "enforce";
  });

  afterEach(() => {
    delete process.env.PRIVILEGED_ANOMALY_MODE;
  });

  it("normal path: ordinary privileged actions pass with no alert", async () => {
    const res = await payout("GCREATOR1");
    expect(res.status).toBe(201);
    expect(anomalyAlertStore.size).toBe(0);
  });

  it("shadow mode never blocks but records the hold for review", async () => {
    process.env.PRIVILEGED_ANOMALY_MODE = "shadow";
    await heat();
    const res = await payout("GTARGET");
    expect(res.status).toBe(201);
    const holds = anomalyAlertStore.list("open").filter((a) => a.decision === "hold");
    expect(holds.length).toBeGreaterThan(0);
    expect(holds.every((a) => a.enforced === false)).toBe(true);
    expect(auditActions()).toContain("privileged_anomaly_detected");
  });

  it("enforce + retry path: held, deduplicated on retry, approved by another admin, consumed once", async () => {
    await heat();
    const before = handlerCalls;

    const held = await payout("GTARGET");
    expect(held.status).toBe(403);
    expect(held.body).toMatchObject({ code: "PRIVILEGED_ACTION_HELD" });
    expect(held.body.reasons.map((r: any) => r.code)).toEqual(
      expect.arrayContaining(["action_burst", "target_fanout"]),
    );
    const alertId: string = held.body.alertId;

    // A blind retry does not create a second alert.
    const retried = await payout("GTARGET");
    expect(retried.status).toBe(403);
    expect(retried.body.alertId).toBe(alertId);
    expect(anomalyAlertStore.get(alertId)!.occurrences).toBe(2);

    // Retrying with the id before approval is refused.
    const early = await payout("GTARGET", { [ANOMALY_APPROVAL_HEADER]: alertId });
    expect(early.status).toBe(403);
    expect(early.body.code).toBe("APPROVAL_PENDING");

    // The triggering admin cannot approve their own hold.
    const self = await call(http.baseUrl, `/api/admin/privileged-anomalies/alerts/${alertId}/resolve`, {
      method: "POST",
      headers: { authorization: ALICE_REVIEW() },
      body: { decision: "approved" },
    });
    expect(self.status).toBe(403);
    expect(self.body.code).toBe("SELF_APPROVAL_FORBIDDEN");

    const approved = await call(http.baseUrl, `/api/admin/privileged-anomalies/alerts/${alertId}/resolve`, {
      method: "POST",
      headers: { authorization: BOB_REVIEW() },
      body: { decision: "approved", note: "confirmed with alice on call" },
    });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ status: "approved", resolvedBy: "ops-bob" });

    // The approval does not transfer to a different target.
    const wrongTarget = await payout("GOTHER", { [ANOMALY_APPROVAL_HEADER]: alertId });
    expect(wrongTarget.body.code).toBe("APPROVAL_MISMATCH");

    const ok = await payout("GTARGET", { [ANOMALY_APPROVAL_HEADER]: alertId });
    expect(ok.status).toBe(201);
    expect(handlerCalls).toBe(before + 1);

    const replay = await payout("GTARGET", { [ANOMALY_APPROVAL_HEADER]: alertId });
    expect(replay.status).toBe(403);
    expect(replay.body.code).toBe("APPROVAL_CONSUMED");

    expect(auditActions()).toEqual(
      expect.arrayContaining([
        "privileged_anomaly_detected",
        "privileged_anomaly_resolved",
        "privileged_anomaly_approval_used",
        "privileged_anomaly_approval_refused",
      ]),
    );
  });

  it("rejected holds stay blocked", async () => {
    await heat();
    const held = await payout("GTARGET");
    await call(http.baseUrl, `/api/admin/privileged-anomalies/alerts/${held.body.alertId}/resolve`, {
      method: "POST",
      headers: { authorization: BOB_REVIEW() },
      body: { decision: "rejected" },
    });
    const res = await payout("GTARGET", { [ANOMALY_APPROVAL_HEADER]: held.body.alertId });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("APPROVAL_REJECTED");
  });

  it("rejected admin tokens from an address feed the recent_auth_denials signal", async () => {
    for (let i = 0; i < 3; i++) {
      const denied = await call(http.baseUrl, "/api/payouts/entry", {
        method: "POST",
        headers: { authorization: "Bearer forged.token", "x-forwarded-for": "198.51.100.66" },
        body: { creatorAddress: "G1" },
      });
      expect(denied.status).toBe(401);
    }
    const res = await payout("GCREATOR1", { "x-forwarded-for": "198.51.100.66" });
    expect(res.status).toBe(201); // one signal alone is only an alert
    const [alert] = anomalyAlertStore.list("open");
    expect(alert.signals.map((s) => s.code)).toContain("recent_auth_denials");
  });

  it("failure path: repeated handler failures raise a failure_streak signal", async () => {
    for (let i = 0; i < 3; i++) expect((await payout("GFAIL")).status).toBe(500);
    await payout("GCREATOR1");
    const codes = anomalyAlertStore.list().flatMap((a) => a.signals.map((s) => s.code));
    expect(codes).toContain("failure_streak");
  });

  it("authorization path: review routes require anomaly scopes", async () => {
    const base = "/api/admin/privileged-anomalies";
    expect((await call(http.baseUrl, `${base}/alerts`)).status).toBe(401);
    expect((await call(http.baseUrl, `${base}/alerts`, { headers: { authorization: ALICE() } })).status).toBe(
      401,
    );
    expect((await call(http.baseUrl, `${base}/alerts`, { headers: { authorization: READER() } })).status).toBe(
      200,
    );
    const write = await call(http.baseUrl, `${base}/baselines/reset`, {
      method: "POST",
      headers: { authorization: READER() },
      body: { actor: "ops-alice" },
    });
    expect(write.status).toBe(401);
  });

  it("validates review input and reports missing or settled alerts", async () => {
    const base = "/api/admin/privileged-anomalies";
    const auth = { authorization: BOB_REVIEW() };
    expect((await call(http.baseUrl, `${base}/alerts?status=bogus`, { headers: auth })).status).toBe(400);
    expect((await call(http.baseUrl, `${base}/alerts/nope`, { headers: auth })).status).toBe(404);
    expect(
      (
        await call(http.baseUrl, `${base}/alerts/nope/resolve`, {
          method: "POST",
          headers: auth,
          body: { decision: "approved" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(http.baseUrl, `${base}/alerts/nope/resolve`, {
          method: "POST",
          headers: auth,
          body: { decision: "maybe" },
        })
      ).status,
    ).toBe(400);

    await heat();
    const held = await payout("GTARGET");
    const resolve = (decision: string) =>
      call(http.baseUrl, `${base}/alerts/${held.body.alertId}/resolve`, {
        method: "POST",
        headers: auth,
        body: { decision },
      });
    expect((await resolve("rejected")).status).toBe(200);
    expect((await resolve("approved")).status).toBe(409);
  });

  it("explain is a dry run and baseline reset is the false-positive recovery", async () => {
    const base = "/api/admin/privileged-anomalies";
    await heat();
    const explain = await call(http.baseUrl, `${base}/explain`, {
      method: "POST",
      headers: { authorization: READER() },
      body: { actor: "ops-alice", action: "payout_ledger_entry", target: "GNEW", ip: "203.0.113.5" },
    });
    expect(explain.status).toBe(200);
    expect(explain.body.decision).toBe("hold");
    const priorBefore = privilegedActivityLedger.observe(ctx()).priorActions;
    await call(http.baseUrl, `${base}/explain`, {
      method: "POST",
      headers: { authorization: READER() },
      body: { actor: "ops-alice", action: "payout_ledger_entry" },
    });
    expect(privilegedActivityLedger.observe(ctx()).priorActions).toBe(priorBefore);

    const bad = await call(http.baseUrl, `${base}/explain`, {
      method: "POST",
      headers: { authorization: READER() },
      body: { actor: "ops-alice", action: "drop_tables" },
    });
    expect(bad.status).toBe(400);

    const reset = await call(http.baseUrl, `${base}/baselines/reset`, {
      method: "POST",
      headers: { authorization: BOB_REVIEW() },
      body: { actor: "ops-alice" },
    });
    expect(reset.body).toEqual({ actor: "ops-alice", cleared: true });
    expect((await payout("GAFTER")).status).toBe(201);
    expect(auditActions()).toContain("privileged_anomaly_baseline_reset");
  });

  it("mode off is the instant rollback even with a hot baseline", async () => {
    await heat();
    process.env.PRIVILEGED_ANOMALY_MODE = "off";
    expect((await payout("GTARGET")).status).toBe(201);
  });
});

describe("route inventory: every guarded privileged route carries the anomaly guard (#1408)", () => {
  // The guard is returned as a function named `middleware`; requireAdminScope's
  // is `adminAuthMiddleware`. Order matters: the guard needs `req.admin`, and it
  // must run before requireIdempotency so a held 403 is never cached as a replay.
  const cases = [
    { load: async () => (await import("../routes/payoutLedgerRoutes")).payoutLedgerRouter, method: "post", path: "/entry" },
    { load: async () => (await import("../routes/entitlementRoutes")).entitlementRouter, method: "post", path: "/revoke" },
    { load: async () => (await import("../routes/supportAccessRoutes")).supportAccessRouter, method: "post", path: "/grants" },
    { load: async () => (await import("../routes/allowListRoutes")).allowListRouter, method: "put", path: "/override" },
    { load: async () => (await import("../routes/allowListRoutes")).allowListRouter, method: "delete", path: "/override" },
  ] as const;

  it.each(cases)("$method $path: admin auth → anomaly guard → idempotency → handler", async ({ load, method, path }) => {
    process.env.MONGODB_URI ||= "mongodb://127.0.0.1:27017/prompt-hash-stellar-test";
    const router = await load();
    const layer = (router as any).stack.find(
      (entry: any) => entry.route?.path === path && entry.route.methods[method],
    );
    expect(layer, `${method.toUpperCase()} ${path} should be registered`).toBeTruthy();
    const names: string[] = layer.route.stack.map((s: any) => s.name);
    const auth = names.indexOf("adminAuthMiddleware");
    const guard = names.indexOf("middleware");
    expect(auth, "admin auth must be mounted").toBeGreaterThanOrEqual(0);
    expect(guard, "anomaly guard must be mounted after admin auth").toBeGreaterThan(auth);
    const idempotency = names.indexOf("requireIdempotency");
    if (idempotency >= 0) expect(guard).toBeLessThan(idempotency);
  }, 20_000);
});
