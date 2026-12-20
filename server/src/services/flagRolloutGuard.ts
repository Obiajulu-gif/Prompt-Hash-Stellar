/**
 * Feature-flag rollout guard with automatic rollback verification — Issue #988.
 *
 * Pure, dependency-free policy layer on top of `featureFlagService.ts`
 * (which owns persistence and per-user hashing). Keeping this module pure
 * (no Mongo, no network) means rollout/rollback decisions are unit-testable
 * and safe to call from routes, jobs, or CI without side effects.
 *
 * - Scoped: each rollout declares a blast radius (`RolloutScope`).
 * - Monitored: caller passes observed health (`GuardSignals`); the guard
 *   blocks or orders a rollback when thresholds are breached.
 * - Verified: `verifyRollback` asserts the flag is disabled everywhere and
 *   no partial-write/ledger drift remains, so a rollback never leaves
 *   inconsistent state behind.
 *
 * Runbook: docs/flag-rollout-guard.md
 */

export type RolloutScope =
  | "marketplace"
  | "settlement"
  | "payouts"
  | "auth"
  | "indexer"
  | "global";

export type RolloutEnvironment = "development" | "staging" | "production";

export interface RolloutRequest {
  flag: string;
  scope: RolloutScope;
  environment: RolloutEnvironment;
  rolloutPercentage: number;
  /** Optional current rollout percentage to enforce ramp step-size guardrails. */
  previousRolloutPercentage?: number;
  /** Whether the change has completed a staging soak (allows safe production ramp). */
  stagingSoaked?: boolean;
  /** Epoch ms of the most recent rollback for cooldown enforcement. */
  lastRollbackAtMs?: number;
  /** Reference clock in epoch ms (defaults to Date.now()). */
  nowMs?: number;
}

export interface GuardSignals {
  /** Observed error rate 0..1 (unlock failures, settlement errors, 5xx). */
  errorRate: number;
  /** Active P1 incident (funds at risk, outage, exploit). */
  p1Incident: boolean;
  /** Domain invariant violations detected (entitlement/ledger drift). */
  invariantViolations: number;
  /** Optional sample size supporting the observed error rate. */
  sampleSize?: number;
}

export interface GuardDecision {
  allow: boolean;
  requireRollback: boolean;
  reasons: string[];
  recommendedAction?: "proceed" | "hold" | "rollback";
}

export interface GuardThresholds {
  maxErrorRate: number;
  /** Settlement/payout scopes may only ramp this far without staging soak. */
  maxDirectProductionPercent: number;
  /** Maximum single-step percentage increase in production when previousRolloutPercentage is provided. */
  maxProductionStepIncrease?: number;
  /** Minimum sample size required when stagingSoaked is used to ramp past maxDirectProductionPercent. */
  minSampleSize?: number;
  /** Cooldown window (ms) after a rollback before re-enabling in production. */
  rollbackCooldownMs?: number;
}

export const DEFAULT_GUARD_THRESHOLDS: GuardThresholds = {
  maxErrorRate: 0.05,
  maxDirectProductionPercent: 10,
  maxProductionStepIncrease: 25,
  minSampleSize: 50,
  rollbackCooldownMs: 15 * 60 * 1_000,
};

export function evaluateRolloutGuard(
  req: RolloutRequest,
  signals: GuardSignals,
  thresholds: GuardThresholds = DEFAULT_GUARD_THRESHOLDS,
): GuardDecision {
  const reasons: string[] = [];
  let allow = true;
  let requireRollback = false;

  if (!Number.isInteger(req.rolloutPercentage) || req.rolloutPercentage < 0 || req.rolloutPercentage > 100) {
    allow = false;
    reasons.push("rolloutPercentage must be within 0..100");
  }
  if (!Number.isFinite(signals.errorRate) || signals.errorRate < 0 || signals.errorRate > 1 ||
      typeof signals.p1Incident !== "boolean" ||
      !Number.isSafeInteger(signals.invariantViolations) || signals.invariantViolations < 0) {
    return { allow: false, requireRollback: false, reasons: ["Invalid rollout health signals"] };
  }
  if (
    signals.sampleSize !== undefined &&
    (!Number.isSafeInteger(signals.sampleSize) || signals.sampleSize < 0)
  ) {
    return {
      allow: false,
      requireRollback: false,
      reasons: ["Invalid rollout health signals"],
      recommendedAction: "hold",
    };
  }
  if (
    req.previousRolloutPercentage !== undefined &&
    (!Number.isInteger(req.previousRolloutPercentage) ||
      req.previousRolloutPercentage < 0 ||
      req.previousRolloutPercentage > 100)
  ) {
    return {
      allow: false,
      requireRollback: false,
      reasons: ["previousRolloutPercentage must be within 0..100"],
      recommendedAction: "hold",
    };
  }
  if (signals.errorRate > thresholds.maxErrorRate) {
    allow = false;
    requireRollback = req.rolloutPercentage > 0;
    reasons.push(
      `errorRate ${(signals.errorRate * 100).toFixed(2)}% exceeds ${(thresholds.maxErrorRate * 100).toFixed(2)}% ceiling`,
    );
  }
  if (signals.p1Incident) {
    allow = false;
    requireRollback = req.rolloutPercentage > 0;
    reasons.push("active P1 incident — rollout blocked, rollback required");
  }
  if (signals.invariantViolations > 0) {
    allow = false;
    requireRollback = req.rolloutPercentage > 0;
    reasons.push(`${signals.invariantViolations} invariant violation(s) — rollback required`);
  }

  // Cooldown check after a recent rollback in production (decreases/0% are always allowed).
  if (
    req.environment === "production" &&
    req.rolloutPercentage > 0 &&
    typeof req.lastRollbackAtMs === "number" &&
    Number.isFinite(req.lastRollbackAtMs)
  ) {
    const nowMs = req.nowMs ?? Date.now();
    const cooldownMs = thresholds.rollbackCooldownMs ?? DEFAULT_GUARD_THRESHOLDS.rollbackCooldownMs!;
    const elapsedMs = nowMs - req.lastRollbackAtMs;
    if (elapsedMs < cooldownMs) {
      allow = false;
      reasons.push(
        `rollback cooldown active (${Math.max(0, Math.ceil((cooldownMs - elapsedMs) / 1000))}s remaining)`,
      );
    }
  }

  // Ramp velocity guardrail in production when increasing percentage.
  if (
    req.environment === "production" &&
    typeof req.previousRolloutPercentage === "number" &&
    req.rolloutPercentage > req.previousRolloutPercentage
  ) {
    const maxStep =
      thresholds.maxProductionStepIncrease ?? DEFAULT_GUARD_THRESHOLDS.maxProductionStepIncrease!;
    const delta = req.rolloutPercentage - req.previousRolloutPercentage;
    if (delta > maxStep) {
      allow = false;
      reasons.push(
        `rollout step increase of ${delta}% exceeds maximum production step of ${maxStep}%`,
      );
    }
  }

  const isHighRiskScope =
    req.scope === "settlement" || req.scope === "payouts" || req.scope === "global";
  if (
    req.environment === "production" &&
    isHighRiskScope &&
    req.rolloutPercentage > thresholds.maxDirectProductionPercent
  ) {
    const minSampleSize = thresholds.minSampleSize ?? DEFAULT_GUARD_THRESHOLDS.minSampleSize!;
    if (req.stagingSoaked !== true) {
      allow = false;
      reasons.push(
        `${req.scope} scope may not exceed ${thresholds.maxDirectProductionPercent}% in production without staging soak`,
      );
    } else if (signals.sampleSize !== undefined && signals.sampleSize < minSampleSize) {
      allow = false;
      reasons.push(
        `sampleSize ${signals.sampleSize} is below minimum ${minSampleSize} required for high-risk production ramp`,
      );
    }
  }
  if (allow) reasons.push("guard passed: scoped, monitored, within thresholds");

  const recommendedAction: GuardDecision["recommendedAction"] = allow
    ? "proceed"
    : requireRollback
      ? "rollback"
      : "hold";

  return { allow, requireRollback, reasons, recommendedAction };
}

export interface RollbackEvidence {
  /** Flag reads disabled in every environment (dev/staging/production). */
  flagDisabledEverywhere: boolean;
  /** No partial writes: indexer, outbox, and entitlement cache agree. */
  noPartialWrites: boolean;
  /** Domain invariants pass after rollback (entitlement/ledger zero-drift). */
  invariantsPass: boolean;
  /** No ledger/settlement drift vs. on-chain state. */
  noLedgerDrift: boolean;
}

export interface RollbackVerification {
  verified: boolean;
  failures: string[];
}

export function verifyRollback(evidence: RollbackEvidence): RollbackVerification {
  const failures: string[] = [];
  if (evidence.flagDisabledEverywhere !== true) failures.push("flag still enabled in at least one environment");
  if (evidence.noPartialWrites !== true) failures.push("partial writes detected (indexer/outbox/entitlement disagree)");
  if (evidence.invariantsPass !== true) failures.push("domain invariants failing after rollback");
  if (evidence.noLedgerDrift !== true) failures.push("ledger/settlement drift vs. on-chain state");
  return { verified: failures.length === 0, failures };
}
