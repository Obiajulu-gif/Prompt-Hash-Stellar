/**
 * Dependency-aware public health (#1027).
 *
 * The legacy `/health` route always answers `"ok"`, even when MongoDB is
 * unreachable, so load balancers and status pages cannot tell a healthy
 * replica from a broken one. This module evaluates each dependency with a
 * timeout and a bounded retry, folds the results into one status, and
 * publishes a redacted view safe for unauthenticated callers.
 *
 * Status rules:
 *   down     — at least one CRITICAL dependency is down (HTTP 503)
 *   degraded — a non-critical dependency is down, or any dependency is slow
 *              or partially available (HTTP 200: the API still serves)
 *   ok       — everything is up
 *
 * Results are cached for a short TTL and evaluated single-flight, so a burst
 * of health checks (or an attacker hammering the public endpoint) produces at
 * most one probe round per TTL against the dependencies.
 *
 * Public dependency details (#1411): every published dependency also carries
 * its retry `attempts`, when it was checked, how long it has held its current
 * status (`since`, `lastHealthyAt`, `consecutiveFailures`), and a fixed,
 * user-facing `impact` message with the features it affects. History is
 * tracked by the monitor across probe rounds; impact text comes from a static
 * table and is never derived from raw error detail.
 *
 * See docs/operations/public-health-endpoint.md.
 */

import mongoose from "mongoose";
import { IndexerState } from "../models/IndexerState";
import { toPublicReason, type PublicReasonCode } from "./publicStatus";

export type DependencyStatus = "up" | "degraded" | "down";
export type OverallHealth = "ok" | "degraded" | "down";

export interface CheckResult {
  status: DependencyStatus;
  /** Internal detail (raw error text, hostnames). Never published. */
  detail?: string;
  /** Public reason code; derived from `detail` when omitted. */
  reason?: PublicReasonCode;
  observed?: Record<string, unknown>;
}

export interface HealthCheckDefinition {
  name: string;
  /** A critical dependency being down makes the whole service `down`. */
  critical: boolean;
  run: () => Promise<CheckResult>;
}

/**
 * How long a dependency has held its current status, as observed by this
 * process (#1411). Reset on restart, so `since` is a lower bound.
 */
export interface DependencyHistory {
  /** First check (ISO time) at which the current status was observed. */
  since: string;
  /** Most recent check at which the dependency was `up`; null if never seen up. */
  lastHealthyAt: string | null;
  /** Probe rounds in a row (including this one) that were not `up`. */
  consecutiveFailures: number;
}

export interface CheckOutcome {
  name: string;
  critical: boolean;
  status: DependencyStatus;
  latencyMs: number;
  attempts: number;
  detail?: string;
  reason?: PublicReasonCode;
  observed?: Record<string, unknown>;
  checkedAt: string;
  /** Attached by `createHealthMonitor`; absent for a one-off evaluation. */
  history?: DependencyHistory;
}

export interface HealthReport {
  status: OverallHealth;
  checkedAt: string;
  dependencies: CheckOutcome[];
}

export interface PublicDependency {
  name: string;
  status: DependencyStatus;
  critical: boolean;
  latencyMs: number;
  reason?: PublicReasonCode;
  // --- Additive public details (#1411). Older clients ignore them. ---
  /** Attempts used in the last round: 1 = first try, 2+ = it was retried. */
  attempts?: number;
  checkedAt?: string;
  since?: string;
  lastHealthyAt?: string | null;
  consecutiveFailures?: number;
  /** Fixed user-facing impact text; only present when not `up`. */
  impact?: string;
  /** Product areas this dependency backs (fixed list, never derived from errors). */
  affectedFeatures?: string[];
}

export interface PublicDependencyImpact {
  affectedFeatures: string[];
  degraded: string;
  down: string;
}

/**
 * Static, reviewed public impact copy (#1411). The text is written for end
 * users and must never contain hostnames, error text, or configuration.
 * Unknown dependencies fall back to `GENERIC_DEPENDENCY_IMPACT`.
 */
export const PUBLIC_DEPENDENCY_IMPACT: Readonly<Record<string, PublicDependencyImpact>> = {
  database: {
    affectedFeatures: ["marketplace", "library", "unlock"],
    degraded: "Marketplace pages, your library and prompt unlocks may be slow.",
    down: "Marketplace pages, your library and prompt unlocks are temporarily unavailable.",
  },
  indexer: {
    affectedFeatures: ["marketplace", "search"],
    degraded: "New listings and purchases may take a few minutes to appear.",
    down: "Marketplace listings and purchase history may be out of date.",
  },
  stellar_rpc: {
    affectedFeatures: ["purchase", "listing", "unlock"],
    degraded: "Purchases, new listings and unlock verification may be slow.",
    down: "Purchases, new listings and unlock verification may fail. Please retry shortly.",
  },
};

export const GENERIC_DEPENDENCY_IMPACT: PublicDependencyImpact = {
  affectedFeatures: [],
  degraded: "Features that rely on this service may be slow.",
  down: "Features that rely on this service may be unavailable.",
};

export function publicImpactFor(name: string): PublicDependencyImpact {
  return Object.prototype.hasOwnProperty.call(PUBLIC_DEPENDENCY_IMPACT, name)
    ? PUBLIC_DEPENDENCY_IMPACT[name]
    : GENERIC_DEPENDENCY_IMPACT;
}

export interface PublicHealth {
  status: OverallHealth;
  checkedAt: string;
  cached: boolean;
  dependencies: PublicDependency[];
}

export interface RunCheckOptions {
  timeoutMs: number;
  /** Extra attempts after the first one fails. */
  retries: number;
  retryDelayMs: number;
}

export const DEFAULT_RUN_OPTIONS: RunCheckOptions = {
  timeoutMs: 2_000,
  retries: 1,
  retryDelayMs: 150,
};

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Run one check with a timeout. A `down` result or a thrown error is retried
 * up to `retries` times so a single dropped packet does not flip the
 * service to `down`; `degraded` is a real answer and is not retried.
 */
export async function runCheck(
  check: HealthCheckDefinition,
  options: RunCheckOptions = DEFAULT_RUN_OPTIONS,
): Promise<CheckOutcome> {
  const start = Date.now();
  let attempts = 0;
  let result: CheckResult = { status: "down", detail: "not run" };

  while (attempts <= options.retries) {
    attempts += 1;
    try {
      result = await withTimeout(check.run(), options.timeoutMs);
    } catch (err) {
      result = { status: "down", detail: err instanceof Error ? err.message : String(err) };
    }
    if (result.status !== "down" || attempts > options.retries) break;
    await delay(options.retryDelayMs);
  }

  return {
    name: check.name,
    critical: check.critical,
    status: result.status,
    latencyMs: Date.now() - start,
    attempts,
    detail: result.detail,
    reason: result.reason,
    observed: result.observed,
    checkedAt: new Date().toISOString(),
  };
}

export function aggregateHealth(outcomes: CheckOutcome[]): OverallHealth {
  if (outcomes.some((o) => o.critical && o.status === "down")) return "down";
  if (outcomes.some((o) => o.status !== "up")) return "degraded";
  return "ok";
}

export async function evaluateHealth(
  checks: HealthCheckDefinition[],
  options: RunCheckOptions = DEFAULT_RUN_OPTIONS,
): Promise<HealthReport> {
  const dependencies = await Promise.all(checks.map((check) => runCheck(check, options)));
  return {
    status: aggregateHealth(dependencies),
    checkedAt: new Date().toISOString(),
    dependencies,
  };
}

/**
 * Fold one probe round into the per-dependency history (#1411). Pure: returns
 * a new map holding only the dependencies present in `outcomes`, so a check
 * that is removed from the configuration cannot leave stale history behind
 * (the map is bounded by the number of configured checks).
 *
 * Time O(n), space O(n) for n dependencies.
 */
export function advanceDependencyHistory(
  previous: ReadonlyMap<string, DependencyHistory & { status: DependencyStatus }>,
  outcomes: CheckOutcome[],
): Map<string, DependencyHistory & { status: DependencyStatus }> {
  const next = new Map<string, DependencyHistory & { status: DependencyStatus }>();
  for (const outcome of outcomes) {
    const prior = previous.get(outcome.name);
    const isUp = outcome.status === "up";
    next.set(outcome.name, {
      status: outcome.status,
      since: prior && prior.status === outcome.status ? prior.since : outcome.checkedAt,
      lastHealthyAt: isUp ? outcome.checkedAt : (prior?.lastHealthyAt ?? null),
      consecutiveFailures: isUp ? 0 : (prior?.consecutiveFailures ?? 0) + 1,
    });
  }
  return next;
}

/** Strip everything an unauthenticated caller must not see. */
export function toPublicHealth(report: HealthReport, cached: boolean): PublicHealth {
  return {
    status: report.status,
    checkedAt: report.checkedAt,
    cached,
    dependencies: report.dependencies.map((dep) => {
      const impact = publicImpactFor(dep.name);
      const base: PublicDependency = {
        name: dep.name,
        status: dep.status,
        critical: dep.critical,
        latencyMs: dep.latencyMs,
      };
      if (dep.status !== "up") {
        base.reason = dep.reason ?? toPublicReason(dep.detail ?? "");
      }
      // Only allow-listed fields are copied: `detail` and `observed` stay internal.
      base.attempts = dep.attempts;
      if (dep.checkedAt) base.checkedAt = dep.checkedAt;
      if (dep.history) {
        base.since = dep.history.since;
        base.lastHealthyAt = dep.history.lastHealthyAt;
        base.consecutiveFailures = dep.history.consecutiveFailures;
      }
      base.affectedFeatures = [...impact.affectedFeatures];
      if (dep.status !== "up") base.impact = impact[dep.status];
      return base;
    }),
  };
}

export function httpStatusFor(status: OverallHealth): number {
  return status === "down" ? 503 : 200;
}

export interface HealthMonitorOptions {
  checks: () => HealthCheckDefinition[];
  cacheTtlMs: number;
  runOptions?: RunCheckOptions;
  now?: () => number;
}

/**
 * Caches the last report for `cacheTtlMs` and collapses concurrent
 * evaluations into one in-flight probe round.
 */
export function createHealthMonitor(options: HealthMonitorOptions) {
  const now = options.now ?? Date.now;
  let last: { report: HealthReport; at: number } | null = null;
  let inFlight: Promise<HealthReport> | null = null;
  let history = new Map<string, DependencyHistory & { status: DependencyStatus }>();

  async function evaluate(force = false): Promise<{ report: HealthReport; cached: boolean }> {
    if (!force && last && now() - last.at < options.cacheTtlMs) {
      return { report: last.report, cached: true };
    }
    if (!inFlight) {
      inFlight = evaluateHealth(options.checks(), options.runOptions)
        .then((report) => {
          history = advanceDependencyHistory(history, report.dependencies);
          const withHistory: HealthReport = {
            ...report,
            dependencies: report.dependencies.map((dep) => {
              const entry = history.get(dep.name);
              return entry
                ? {
                    ...dep,
                    history: {
                      since: entry.since,
                      lastHealthyAt: entry.lastHealthyAt,
                      consecutiveFailures: entry.consecutiveFailures,
                    },
                  }
                : dep;
            }),
          };
          last = { report: withHistory, at: now() };
          return withHistory;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return { report: await inFlight, cached: false };
  }

  return {
    evaluate,
    /** Drop the cached report. History is kept so `since` stays accurate. */
    reset() {
      last = null;
    },
    /** Drop the cached report and all dependency history (tests, rollback). */
    resetHistory() {
      last = null;
      history = new Map();
    },
  };
}

// ---------------------------------------------------------------------------
// Production checks
// ---------------------------------------------------------------------------

const INDEXER_DEGRADED_AFTER_MS = Number(process.env.HEALTH_INDEXER_DEGRADED_AFTER_MS ?? 60_000);
const INDEXER_DOWN_AFTER_MS = Number(process.env.HEALTH_INDEXER_DOWN_AFTER_MS ?? 600_000);

export const databaseCheck: HealthCheckDefinition = {
  name: "database",
  critical: true,
  run: async () => {
    const connection = mongoose.connection;
    if (connection.readyState !== 1 || !connection.db) {
      return { status: "down", detail: `mongoose readyState=${connection.readyState}`, reason: "unreachable" };
    }
    await connection.db.admin().ping();
    return { status: "up" };
  },
};

/**
 * The indexer renews its lease (and so bumps `updatedAt`) every poll, so the
 * checkpoint's age is a liveness signal even when no new events arrive. A
 * stale indexer serves stale marketplace data but does not stop the API, so
 * it is non-critical.
 */
export function indexerCheck(nowMs: () => number = Date.now): HealthCheckDefinition {
  return {
    name: "indexer",
    critical: false,
    run: async () => {
      const state: any = await IndexerState.findOne({ key: "prompt_hash_contract" }).lean();
      if (!state?.updatedAt) {
        return { status: "degraded", detail: "no indexer checkpoint", reason: "unhealthy" };
      }
      const ageMs = nowMs() - new Date(state.updatedAt).getTime();
      const observed = { lastIndexedLedger: state.lastIndexedLedger ?? 0, checkpointAgeMs: ageMs };
      if (ageMs > INDEXER_DOWN_AFTER_MS) {
        return { status: "down", detail: `checkpoint stale for ${ageMs}ms`, reason: "unhealthy", observed };
      }
      if (ageMs > INDEXER_DEGRADED_AFTER_MS) {
        return { status: "degraded", detail: `checkpoint lagging ${ageMs}ms`, reason: "unhealthy", observed };
      }
      return { status: "up", observed };
    },
  };
}

export function stellarRpcCheck(
  rpcUrl: string,
  fetchImpl: typeof fetch = fetch,
): HealthCheckDefinition {
  return {
    name: "stellar_rpc",
    critical: false,
    run: async () => {
      const resp = await fetchImpl(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
      });
      if (!resp.ok) return { status: "down", detail: `HTTP ${resp.status}` };
      const body = (await resp.json()) as { result?: { status?: string; latestLedger?: number } };
      if (body?.result?.status !== "healthy") {
        return {
          status: "degraded",
          detail: `rpc reported ${body?.result?.status ?? "unknown"}`,
          reason: "unhealthy",
        };
      }
      return { status: "up", observed: { latestLedger: body.result.latestLedger } };
    },
  };
}

export function defaultHealthChecks(): HealthCheckDefinition[] {
  const checks = [databaseCheck, indexerCheck()];
  const rpcUrl = process.env.STELLAR_RPC_URL || process.env.PUBLIC_STELLAR_RPC_URL;
  if (rpcUrl) checks.push(stellarRpcCheck(rpcUrl));
  return checks;
}

export const healthMonitor = createHealthMonitor({
  checks: defaultHealthChecks,
  cacheTtlMs: Number(process.env.HEALTH_CACHE_TTL_MS ?? 10_000),
});
