/**
 * Anomaly detection for suspicious high-impact privileged actions (#1408).
 *
 * `abuseRiskScoring.ts` (#1046) scores what *wallets* do. This module scores
 * what *admin principals* do: a leaked or misused admin token can write payout
 * ledger entries, revoke entitlements, open support sessions on user wallets,
 * or override URL allow-lists, and every one of those requests passes
 * `requireAdminScope` because the token itself is valid. The signal is the
 * behaviour, not the credential.
 *
 * Each guarded action is scored 0..100 from explainable signals:
 *
 *   allow → proceed untouched (the normal path)
 *   alert → proceed, but raise an alert for review
 *   hold  → in `enforce` mode, refuse until a *different* admin approves;
 *           the original caller then retries once with the approval id
 *
 * Design rules (mirroring #1046 so operators have one mental model):
 *   - Every signal carries code, observed value, threshold and a plain
 *     explanation, so a reviewer can see exactly why an alert fired.
 *   - One signal alone can never exceed `alert`; `hold` needs at least two.
 *   - Per-action impact weights dampen lower-impact actions.
 *   - Scoring is pure and deterministic: same input → same decision.
 *   - Stores are in-memory and bounded (per process, like the rate limiter
 *     and the abuse-risk ledger); nothing here is a migration.
 *
 * Runbook: docs/privileged-action-anomaly-detection.md
 */

import { randomUUID } from "crypto";

export type PrivilegedAction =
  | "payout_ledger_entry"
  | "entitlement_revoke"
  | "support_access_grant"
  | "allowlist_override"
  | "allowlist_override_clear";

export const PRIVILEGED_ACTIONS: readonly PrivilegedAction[] = [
  "payout_ledger_entry",
  "entitlement_revoke",
  "support_access_grant",
  "allowlist_override",
  "allowlist_override_clear",
];

/** Multiplier applied to the raw signal points. Money and user access weigh most. */
export const PRIVILEGED_ACTION_WEIGHT: Readonly<
  Record<PrivilegedAction, number>
> = {
  payout_ledger_entry: 1.3,
  entitlement_revoke: 1.2,
  support_access_grant: 1.2,
  allowlist_override: 1.1,
  allowlist_override_clear: 0.8,
};

export type AnomalyDecision = "allow" | "alert" | "hold";
export type AnomalyMode = "off" | "shadow" | "enforce";

export type AnomalySignalCode =
  | "action_burst"
  | "target_fanout"
  | "new_source_ip"
  | "recent_auth_denials"
  | "failure_streak"
  | "first_use_of_action"
  | "off_hours";

export interface AnomalySignal {
  code: AnomalySignalCode;
  points: number;
  observed: number | string | boolean;
  threshold: number | string | boolean;
  explanation: string;
}

export interface PrivilegedActionContext {
  /** Admin token subject (`req.admin.sub`). */
  actor: string;
  action: PrivilegedAction;
  /** Stable id of what is acted on (wallet, prompt, config key). */
  target?: string;
  ip?: string;
  now?: number;
}

export interface AnomalyThresholds {
  alertAt: number;
  holdAt: number;
  windowMs: number;
  maxActionsInWindow: number;
  maxDistinctTargets: number;
  /** Prior actions an actor needs before "new IP" / "first use" can fire. */
  minHistory: number;
  authDenialLimit: number;
  failureStreakLimit: number;
  /** UTC business hours `[start, end)`; null disables the off-hours signal. */
  businessHoursUtc: { start: number; end: number } | null;
}

export const DEFAULT_ANOMALY_THRESHOLDS: AnomalyThresholds = {
  alertAt: 30,
  holdAt: 60,
  windowMs: 10 * 60 * 1000,
  maxActionsInWindow: 10,
  maxDistinctTargets: 5,
  minHistory: 3,
  authDenialLimit: 3,
  failureStreakLimit: 3,
  businessHoursUtc: null,
};

/** Observations about one actor, gathered by the ledger before scoring. */
export interface ActorObservation {
  actionsInWindow: number;
  /** Distinct targets for this action (including this one) in the window. */
  distinctTargetsInWindow: number;
  /** Total actions the actor has ever performed (in this process). */
  priorActions: number;
  ipSeenBefore: boolean;
  actionSeenBefore: boolean;
  /** Admin-auth denials from the request's IP inside the window. */
  authDenialsFromIp: number;
  failureStreak: number;
}

export interface AnomalyAssessment {
  action: PrivilegedAction;
  score: number;
  rawScore: number;
  impactWeight: number;
  decision: AnomalyDecision;
  signals: AnomalySignal[];
  summary: string;
}

// ---------------------------------------------------------------------------
// Pure scoring
// ---------------------------------------------------------------------------

/** First IP of an `X-Forwarded-For` chain; the same key for denial and action. */
export function normalizeIp(
  raw: string | string[] | undefined | null,
): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  const first = value?.split(",")[0]?.trim();
  return first ? first.slice(0, 64) : undefined;
}

export function parseAnomalyMode(value: string | undefined): AnomalyMode {
  const v = (value ?? "").trim().toLowerCase();
  return v === "off" || v === "enforce" || v === "shadow" ? v : "shadow";
}

/** Parse `"7-20"` (UTC hours, end exclusive). Anything malformed disables the signal. */
export function parseBusinessHours(
  value: string | undefined,
): { start: number; end: number } | null {
  const match = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(value ?? "");
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (start > 23 || end > 24 || start === end) return null;
  return { start, end };
}

function isWithinBusinessHours(
  hour: number,
  hours: { start: number; end: number },
): boolean {
  // Supports windows that wrap midnight, e.g. 22-6.
  return hours.start < hours.end
    ? hour >= hours.start && hour < hours.end
    : hour >= hours.start || hour < hours.end;
}

/**
 * Score one privileged action. Pure: no I/O, no clock reads beyond `ctx.now`.
 * Time O(1), space O(1) (fixed signal set).
 */
export function scorePrivilegedAction(
  ctx: PrivilegedActionContext,
  obs: ActorObservation,
  thresholds: AnomalyThresholds = DEFAULT_ANOMALY_THRESHOLDS,
): AnomalyAssessment {
  const signals: AnomalySignal[] = [];
  const windowMin = Math.round(thresholds.windowMs / 60000);
  const established = obs.priorActions >= thresholds.minHistory;

  if (obs.actionsInWindow > thresholds.maxActionsInWindow) {
    signals.push({
      code: "action_burst",
      points: 30,
      observed: obs.actionsInWindow,
      threshold: thresholds.maxActionsInWindow,
      explanation: `${obs.actionsInWindow} privileged actions in ${windowMin} min (normal ≤ ${thresholds.maxActionsInWindow}).`,
    });
  }
  if (obs.distinctTargetsInWindow > thresholds.maxDistinctTargets) {
    signals.push({
      code: "target_fanout",
      points: 30,
      observed: obs.distinctTargetsInWindow,
      threshold: thresholds.maxDistinctTargets,
      explanation: `${ctx.action} applied to ${obs.distinctTargetsInWindow} different targets in ${windowMin} min (normal ≤ ${thresholds.maxDistinctTargets}).`,
    });
  }
  if (ctx.ip && established && !obs.ipSeenBefore) {
    signals.push({
      code: "new_source_ip",
      points: 25,
      observed: true,
      threshold: false,
      explanation:
        "Request comes from an address this admin has not used before.",
    });
  }
  if (obs.authDenialsFromIp >= thresholds.authDenialLimit) {
    signals.push({
      code: "recent_auth_denials",
      points: 30,
      observed: obs.authDenialsFromIp,
      threshold: thresholds.authDenialLimit,
      explanation: `${obs.authDenialsFromIp} rejected admin tokens from this address in ${windowMin} min.`,
    });
  }
  if (obs.failureStreak >= thresholds.failureStreakLimit) {
    signals.push({
      code: "failure_streak",
      points: 25,
      observed: obs.failureStreak,
      threshold: thresholds.failureStreakLimit,
      explanation: `${obs.failureStreak} privileged actions failed in a row (probing or misuse).`,
    });
  }
  if (established && !obs.actionSeenBefore) {
    signals.push({
      code: "first_use_of_action",
      points: 15,
      observed: ctx.action,
      threshold: "previously used",
      explanation: `First time this admin has performed ${ctx.action}.`,
    });
  }
  if (thresholds.businessHoursUtc && ctx.now !== undefined) {
    const hour = new Date(ctx.now).getUTCHours();
    if (!isWithinBusinessHours(hour, thresholds.businessHoursUtc)) {
      signals.push({
        code: "off_hours",
        points: 10,
        observed: hour,
        threshold: `${thresholds.businessHoursUtc.start}-${thresholds.businessHoursUtc.end} UTC`,
        explanation: `Performed at ${hour}:00 UTC, outside configured operating hours.`,
      });
    }
  }

  const rawScore = signals.reduce((sum, signal) => sum + signal.points, 0);
  const impactWeight = PRIVILEGED_ACTION_WEIGHT[ctx.action];
  const score = Math.min(100, Math.round(rawScore * impactWeight));

  let decision: AnomalyDecision = "allow";
  if (score >= thresholds.holdAt && signals.length >= 2) decision = "hold";
  else if (score >= thresholds.alertAt) decision = "alert";

  const summary =
    signals.length === 0
      ? `${ctx.action}: no anomalies.`
      : `${ctx.action}: ${decision} (score ${score}/100) — ${signals.map((s) => s.code).join(", ")}.`;

  return {
    action: ctx.action,
    score,
    rawScore,
    impactWeight,
    decision,
    signals,
    summary,
  };
}

// ---------------------------------------------------------------------------
// Activity ledger (bounded, in-memory)
// ---------------------------------------------------------------------------

interface ActionEvent {
  at: number;
  action: PrivilegedAction;
  target?: string;
}

interface ActorState {
  events: ActionEvent[];
  ips: Set<string>;
  actions: Set<PrivilegedAction>;
  totalActions: number;
  failureStreak: number;
}

export interface LedgerLimits {
  maxActors: number;
  maxEventsPerActor: number;
  maxIpsPerActor: number;
  maxDenialIps: number;
  maxDenialsPerIp: number;
}

export const DEFAULT_LEDGER_LIMITS: LedgerLimits = {
  maxActors: 1_000,
  maxEventsPerActor: 200,
  maxIpsPerActor: 50,
  maxDenialIps: 5_000,
  maxDenialsPerIp: 50,
};

/**
 * Per-actor history used to build an `ActorObservation`. Every collection is
 * capped (oldest evicted first) so a flood of distinct actors, IPs or denials
 * cannot grow memory without bound.
 */
export class PrivilegedActivityLedger {
  private readonly actors = new Map<string, ActorState>();
  private readonly denials = new Map<string, number[]>();

  constructor(private readonly limits: LedgerLimits = DEFAULT_LEDGER_LIMITS) {}

  private touchActor(actor: string): ActorState {
    let state = this.actors.get(actor);
    if (state) {
      // Re-insert to keep Map order as LRU.
      this.actors.delete(actor);
    } else {
      state = {
        events: [],
        ips: new Set(),
        actions: new Set(),
        totalActions: 0,
        failureStreak: 0,
      };
      if (this.actors.size >= this.limits.maxActors) {
        const oldest = this.actors.keys().next().value;
        if (oldest !== undefined) this.actors.delete(oldest);
      }
    }
    this.actors.set(actor, state);
    return state;
  }

  /** Read-only snapshot for scoring; does not record anything. */
  observe(
    ctx: PrivilegedActionContext,
    thresholds: AnomalyThresholds = DEFAULT_ANOMALY_THRESHOLDS,
  ): ActorObservation {
    const now = ctx.now ?? Date.now();
    const since = now - thresholds.windowMs;
    const state = this.actors.get(ctx.actor);
    const recent = state?.events.filter((event) => event.at >= since) ?? [];
    const targets = new Set(
      recent
        .filter((event) => event.action === ctx.action && event.target)
        .map((event) => event.target),
    );
    if (ctx.target) targets.add(ctx.target);
    const ip = ctx.ip;
    return {
      // +1: the action being evaluated counts toward its own burst.
      actionsInWindow: recent.length + 1,
      distinctTargetsInWindow: targets.size,
      priorActions: state?.totalActions ?? 0,
      ipSeenBefore: ip ? Boolean(state?.ips.has(ip)) : true,
      actionSeenBefore: Boolean(state?.actions.has(ctx.action)),
      authDenialsFromIp: ip
        ? (this.denials.get(ip) ?? []).filter((at) => at >= since).length
        : 0,
      failureStreak: state?.failureStreak ?? 0,
    };
  }

  /** Record an attempted privileged action (after scoring). */
  recordAttempt(
    ctx: PrivilegedActionContext,
    thresholds: AnomalyThresholds = DEFAULT_ANOMALY_THRESHOLDS,
  ): void {
    const now = ctx.now ?? Date.now();
    const state = this.touchActor(ctx.actor);
    const since = now - thresholds.windowMs;
    state.events = state.events.filter((event) => event.at >= since);
    state.events.push({ at: now, action: ctx.action, target: ctx.target });
    if (state.events.length > this.limits.maxEventsPerActor) {
      state.events.splice(
        0,
        state.events.length - this.limits.maxEventsPerActor,
      );
    }
    state.totalActions += 1;
    state.actions.add(ctx.action);
    if (ctx.ip && !state.ips.has(ctx.ip)) {
      if (state.ips.size >= this.limits.maxIpsPerActor) {
        const oldest = state.ips.values().next().value;
        if (oldest !== undefined) state.ips.delete(oldest);
      }
      state.ips.add(ctx.ip);
    }
  }

  /** Record how the guarded handler finished (2xx/3xx = success). */
  recordOutcome(actor: string, success: boolean): void {
    const state = this.actors.get(actor);
    if (!state) return;
    state.failureStreak = success ? 0 : state.failureStreak + 1;
  }

  /** Called by `requireAdminScope` for every rejected admin token. */
  recordAuthDenial(ip: string | undefined, now: number = Date.now()): void {
    if (!ip) return;
    let list = this.denials.get(ip);
    if (list) {
      this.denials.delete(ip);
    } else {
      list = [];
      if (this.denials.size >= this.limits.maxDenialIps) {
        const oldest = this.denials.keys().next().value;
        if (oldest !== undefined) this.denials.delete(oldest);
      }
    }
    list.push(now);
    if (list.length > this.limits.maxDenialsPerIp)
      list.splice(0, list.length - this.limits.maxDenialsPerIp);
    this.denials.set(ip, list);
  }

  /** Forget an actor's baseline (false-positive recovery). */
  resetActor(actor: string): boolean {
    return this.actors.delete(actor);
  }

  reset(): void {
    this.actors.clear();
    this.denials.clear();
  }

  get size(): { actors: number; denialIps: number } {
    return { actors: this.actors.size, denialIps: this.denials.size };
  }
}

// ---------------------------------------------------------------------------
// Alert store with four-eyes approval
// ---------------------------------------------------------------------------

export type AlertStatus =
  "open" | "acknowledged" | "approved" | "rejected" | "consumed";
export const ALERT_STATUSES: readonly AlertStatus[] = [
  "open",
  "acknowledged",
  "approved",
  "rejected",
  "consumed",
];

export interface AnomalyAlert {
  id: string;
  actor: string;
  action: PrivilegedAction;
  target?: string;
  ip?: string;
  decision: AnomalyDecision;
  /** True when the action was actually refused (enforce + hold). */
  enforced: boolean;
  score: number;
  signals: AnomalySignal[];
  summary: string;
  status: AlertStatus;
  /** Times the same held action was retried while waiting for approval. */
  occurrences: number;
  createdAt: string;
  updatedAt: string;
  resolvedBy?: string;
  resolutionNote?: string;
  /** Approved holds must be used before this time. */
  approvalExpiresAt?: string;
}

export type ApprovalCheck =
  | { ok: true; alert: AnomalyAlert }
  | {
      ok: false;
      code:
        | "APPROVAL_NOT_FOUND"
        | "APPROVAL_PENDING"
        | "APPROVAL_REJECTED"
        | "APPROVAL_CONSUMED"
        | "APPROVAL_EXPIRED"
        | "APPROVAL_MISMATCH";
    };

export class AlertResolutionError extends Error {
  constructor(
    public readonly code:
      | "NOT_FOUND"
      | "SELF_APPROVAL_FORBIDDEN"
      | "NOT_RESOLVABLE"
      | "INVALID_DECISION",
    message: string,
  ) {
    super(message);
    this.name = "AlertResolutionError";
  }
}

export interface AlertStoreOptions {
  maxAlerts: number;
  approvalTtlMs: number;
  now?: () => number;
}

const fingerprintOf = (
  actor: string,
  action: PrivilegedAction,
  target?: string,
) => `${actor}\u0000${action}\u0000${target ?? ""}`;

/**
 * Bounded alert store. Held actions are deduplicated by actor+action+target,
 * so a client that blindly retries a held request updates one alert instead
 * of filling the queue. When full, the oldest *resolved* alert is evicted
 * first; an open hold is only evicted if every stored alert is open.
 */
export class AnomalyAlertStore {
  private readonly alerts = new Map<string, AnomalyAlert>();
  private readonly openHolds = new Map<string, string>();
  private readonly now: () => number;

  constructor(
    private readonly options: AlertStoreOptions = {
      maxAlerts: 1_000,
      approvalTtlMs: 15 * 60 * 1000,
    },
  ) {
    this.now = options.now ?? Date.now;
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private evictIfFull(): void {
    if (this.alerts.size < this.options.maxAlerts) return;
    let victim: string | undefined;
    for (const [id, alert] of this.alerts) {
      if (alert.status !== "open") {
        victim = id;
        break;
      }
    }
    victim ??= this.alerts.keys().next().value;
    if (victim === undefined) return;
    const evicted = this.alerts.get(victim);
    this.alerts.delete(victim);
    if (evicted) {
      const key = fingerprintOf(evicted.actor, evicted.action, evicted.target);
      if (this.openHolds.get(key) === victim) this.openHolds.delete(key);
    }
  }

  /** Record a non-allow assessment. Returns the (possibly existing) alert. */
  raise(
    ctx: PrivilegedActionContext,
    assessment: AnomalyAssessment,
    enforced: boolean,
  ): AnomalyAlert {
    const key = fingerprintOf(ctx.actor, ctx.action, ctx.target);
    if (assessment.decision === "hold") {
      const existingId = this.openHolds.get(key);
      const existing = existingId ? this.alerts.get(existingId) : undefined;
      if (existing && existing.status === "open") {
        existing.occurrences += 1;
        existing.score = Math.max(existing.score, assessment.score);
        existing.signals = assessment.signals;
        existing.summary = assessment.summary;
        existing.enforced = existing.enforced || enforced;
        existing.updatedAt = this.iso();
        return existing;
      }
    }

    this.evictIfFull();
    const createdAt = this.iso();
    const alert: AnomalyAlert = {
      id: randomUUID(),
      actor: ctx.actor,
      action: ctx.action,
      target: ctx.target,
      ip: ctx.ip,
      decision: assessment.decision,
      enforced,
      score: assessment.score,
      signals: assessment.signals,
      summary: assessment.summary,
      status: "open",
      occurrences: 1,
      createdAt,
      updatedAt: createdAt,
    };
    this.alerts.set(alert.id, alert);
    if (assessment.decision === "hold") this.openHolds.set(key, alert.id);
    return alert;
  }

  get(id: string): AnomalyAlert | undefined {
    return this.alerts.get(id);
  }

  list(status?: AlertStatus): AnomalyAlert[] {
    const all = [...this.alerts.values()];
    return (status ? all.filter((alert) => alert.status === status) : all).sort(
      (a, b) =>
        a.createdAt < b.createdAt
          ? 1
          : a.createdAt > b.createdAt
            ? -1
            : a.id.localeCompare(b.id),
    );
  }

  /**
   * Resolve an open alert. Holds can be approved or rejected; alerts (which
   * did not block anything) can only be acknowledged. The actor who
   * triggered an alert can never resolve it.
   */
  resolve(
    id: string,
    resolver: string,
    decision: "approved" | "rejected" | "acknowledged",
    note?: string,
  ): AnomalyAlert {
    const alert = this.alerts.get(id);
    if (!alert)
      throw new AlertResolutionError(
        "NOT_FOUND",
        "No alert found with that id.",
      );
    if (alert.actor === resolver) {
      throw new AlertResolutionError(
        "SELF_APPROVAL_FORBIDDEN",
        "An alert must be resolved by a different admin than the one who triggered it.",
      );
    }
    if (alert.status !== "open") {
      throw new AlertResolutionError(
        "NOT_RESOLVABLE",
        `Alert is already ${alert.status}.`,
      );
    }
    if (alert.decision === "hold" && decision === "acknowledged") {
      throw new AlertResolutionError(
        "INVALID_DECISION",
        "A held action must be approved or rejected.",
      );
    }
    if (alert.decision !== "hold" && decision !== "acknowledged") {
      throw new AlertResolutionError(
        "INVALID_DECISION",
        "A non-blocking alert can only be acknowledged.",
      );
    }

    alert.status = decision;
    alert.resolvedBy = resolver;
    alert.resolutionNote = note?.slice(0, 500);
    alert.updatedAt = this.iso();
    if (decision === "approved") {
      alert.approvalExpiresAt = new Date(
        this.now() + this.options.approvalTtlMs,
      ).toISOString();
    }
    if (decision !== "approved") {
      const key = fingerprintOf(alert.actor, alert.action, alert.target);
      if (this.openHolds.get(key) === id) this.openHolds.delete(key);
    }
    return alert;
  }

  /**
   * Validate and, on success, consume (one-shot) an approval presented with a
   * retried request. The approval is bound to the exact actor, action and
   * target that were held, so it cannot be replayed for anything else.
   */
  consumeApproval(id: string, ctx: PrivilegedActionContext): ApprovalCheck {
    const alert = this.alerts.get(id);
    if (!alert || alert.decision !== "hold")
      return { ok: false, code: "APPROVAL_NOT_FOUND" };
    if (
      fingerprintOf(alert.actor, alert.action, alert.target) !==
      fingerprintOf(ctx.actor, ctx.action, ctx.target)
    ) {
      return { ok: false, code: "APPROVAL_MISMATCH" };
    }
    if (alert.status === "open") return { ok: false, code: "APPROVAL_PENDING" };
    if (alert.status === "rejected")
      return { ok: false, code: "APPROVAL_REJECTED" };
    if (alert.status === "consumed")
      return { ok: false, code: "APPROVAL_CONSUMED" };
    if (
      alert.approvalExpiresAt &&
      Date.parse(alert.approvalExpiresAt) <= this.now()
    ) {
      return { ok: false, code: "APPROVAL_EXPIRED" };
    }
    alert.status = "consumed";
    alert.updatedAt = this.iso();
    this.openHolds.delete(
      fingerprintOf(alert.actor, alert.action, alert.target),
    );
    return { ok: true, alert };
  }

  clear(): void {
    this.alerts.clear();
    this.openHolds.clear();
  }

  get size(): number {
    return this.alerts.size;
  }
}

/** Thresholds resolved from the environment (only business hours is tunable). */
export function thresholdsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): AnomalyThresholds {
  return {
    ...DEFAULT_ANOMALY_THRESHOLDS,
    businessHoursUtc: parseBusinessHours(
      env.PRIVILEGED_ANOMALY_BUSINESS_HOURS_UTC,
    ),
  };
}

export const privilegedActivityLedger = new PrivilegedActivityLedger();
export const anomalyAlertStore = new AnomalyAlertStore();
