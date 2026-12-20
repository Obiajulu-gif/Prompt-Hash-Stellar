/**
 * Express guard for suspicious high-impact privileged actions (#1408).
 *
 * Mount it *after* `requireAdminScope(...)` (it needs `req.admin.sub`):
 *
 *   router.post("/entry", requireAdminScope("payouts:write"),
 *     privilegedAnomalyGuard({ action: "payout_ledger_entry", target: (req) => req.body?.creatorAddress }),
 *     handler);
 *
 * Decisions:
 *   allow → next()
 *   alert → next(); an alert is queued for review (never blocks)
 *   hold  → shadow: next() + alert. enforce: 403 PRIVILEGED_ACTION_HELD with
 *           `alertId`. A *different* admin approves it via
 *           POST /api/admin/privileged-anomalies/alerts/:id/resolve, then the
 *           caller retries once with `X-Anomaly-Approval: <alertId>`.
 *
 * Mode comes from PRIVILEGED_ANOMALY_MODE (`off` | `shadow` | `enforce`,
 * default `shadow`). `off` is the instant rollback: no scoring, no recording.
 *
 * Failure policy: the guard fails OPEN. A bug or exception in scoring must not
 * lock operators out of incident tooling (payout corrections, revocations)
 * during an emergency; authentication and authorization are already enforced
 * by `requireAdminScope`. Errors are logged and the request continues.
 */

import type { NextFunction, Request, Response } from "express";
import type { AdminRequest } from "./adminAuth";
import {
  anomalyAlertStore,
  AnomalyAlertStore,
  AnomalyMode,
  AnomalyThresholds,
  normalizeIp,
  parseAnomalyMode,
  privilegedActivityLedger,
  PrivilegedActivityLedger,
  PrivilegedAction,
  PrivilegedActionContext,
  scorePrivilegedAction,
  thresholdsFromEnv,
} from "../services/privilegedActionAnomaly";
import { recordAuditEvent } from "../services/auditTrail";
import { logger } from "../services/structuredLogger";

export const ANOMALY_APPROVAL_HEADER = "x-anomaly-approval";

export interface PrivilegedAnomalyGuardOptions {
  action: PrivilegedAction;
  /** Stable id of what is acted on. Keep it short; it is shown to reviewers. */
  target?: (req: Request) => string | undefined;
  /** Overrides for tests. */
  mode?: () => AnomalyMode;
  thresholds?: () => AnomalyThresholds;
  ledger?: PrivilegedActivityLedger;
  alerts?: AnomalyAlertStore;
  now?: () => number;
}

function safeTarget(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value).trim();
  return text ? text.slice(0, 128) : undefined;
}

export function privilegedAnomalyGuard(options: PrivilegedAnomalyGuardOptions) {
  const resolveMode =
    options.mode ??
    (() => parseAnomalyMode(process.env.PRIVILEGED_ANOMALY_MODE));
  const resolveThresholds = options.thresholds ?? (() => thresholdsFromEnv());
  const ledger = options.ledger ?? privilegedActivityLedger;
  const alerts = options.alerts ?? anomalyAlertStore;
  const now = options.now ?? Date.now;

  function middleware(
    req: AdminRequest,
    res: Response,
    next: NextFunction,
  ): void {
    const mode = resolveMode();
    if (mode === "off") {
      next();
      return;
    }

    const actor = req.admin?.sub;
    if (!actor) {
      // Mis-mounted (no requireAdminScope before it). Never guess an actor.
      logger.warn(
        "privilegedAnomalyGuard mounted without an authenticated admin",
        {
          action: options.action,
        },
      );
      next();
      return;
    }

    // `evaluate` decides; `next()` is only ever called once, outside the try,
    // so an exception thrown by a downstream handler is never swallowed here.
    let proceed = true;
    try {
      proceed = evaluate(req, res, actor, mode);
    } catch (err) {
      logger.error("privilegedAnomalyGuard failed open", {
        action: options.action,
        error: err instanceof Error ? err.message : String(err),
      });
      proceed = true;
    }
    if (proceed) next();
  }

  /** Returns true to continue to the handler, false when a response was sent. */
  function evaluate(
    req: AdminRequest,
    res: Response,
    actor: string,
    mode: AnomalyMode,
  ): boolean {
    const ctx: PrivilegedActionContext = {
      actor,
      action: options.action,
      target: safeTarget(options.target?.(req)),
      ip:
        normalizeIp(req.headers["x-forwarded-for"] as string | undefined) ??
        normalizeIp(req.socket?.remoteAddress),
      now: now(),
    };

    // Retry path: an approved hold is presented with the retried request.
    const approvalId = req.headers[ANOMALY_APPROVAL_HEADER];
    if (typeof approvalId === "string" && approvalId.trim()) {
      const check = alerts.consumeApproval(approvalId.trim(), ctx);
      if (!check.ok) {
        void recordAuditEvent({
          action: "privileged_anomaly_approval_refused",
          result: "blocked",
          actor,
          target: ctx.target ?? null,
          targetType: options.action,
          clientIp: ctx.ip ?? null,
          requestId: req.requestId ?? null,
          reason: `alert=${approvalId.trim().slice(0, 64)} code=${check.code}`,
        });
        res.status(403).json({
          error:
            "The anomaly approval presented with this request is not usable.",
          code: check.code,
        });
        return false;
      }
      ledger.recordAttempt(ctx, resolveThresholds());
      trackOutcome(res, ledger, actor);
      void recordAuditEvent({
        action: "privileged_anomaly_approval_used",
        result: "success",
        actor,
        target: ctx.target ?? null,
        targetType: options.action,
        clientIp: ctx.ip ?? null,
        requestId: req.requestId ?? null,
        metadata: {
          alertId: check.alert.id,
          approvedBy: check.alert.resolvedBy ?? null,
        },
        reason: `alert=${check.alert.id}`,
      });
      return true;
    }

    const thresholds = resolveThresholds();
    const assessment = scorePrivilegedAction(
      ctx,
      ledger.observe(ctx, thresholds),
      thresholds,
    );
    const enforced = mode === "enforce" && assessment.decision === "hold";
    ledger.recordAttempt(ctx, thresholds);

    if (assessment.decision !== "allow") {
      const alert = alerts.raise(ctx, assessment, enforced);
      void recordAuditEvent({
        action: "privileged_anomaly_detected",
        result: enforced ? "blocked" : "success",
        actor,
        target: ctx.target ?? null,
        targetType: options.action,
        clientIp: ctx.ip ?? null,
        requestId: req.requestId ?? null,
        metadata: {
          alertId: alert.id,
          mode,
          decision: assessment.decision,
          score: assessment.score,
          signals: assessment.signals.map((signal) => signal.code),
          occurrences: alert.occurrences,
        },
        reason: assessment.summary,
      });
      logger.warn("Privileged action anomaly", {
        alertId: alert.id,
        action: options.action,
        mode,
        decision: assessment.decision,
        score: assessment.score,
      });

      if (enforced) {
        res.setHeader("Cache-Control", "no-store");
        res.status(403).json({
          error:
            "This privileged action looks unusual and is held until another admin approves it.",
          code: "PRIVILEGED_ACTION_HELD",
          alertId: alert.id,
          score: assessment.score,
          reasons: assessment.signals.map(({ code, explanation }) => ({
            code,
            explanation,
          })),
          remedy: `Ask a different admin to approve alert ${alert.id}, then retry with the ${ANOMALY_APPROVAL_HEADER} header set to that id.`,
        });
        return false;
      }
    }

    trackOutcome(res, ledger, actor);
    return true;
  }

  return middleware;
}

function trackOutcome(
  res: Response,
  ledger: PrivilegedActivityLedger,
  actor: string,
): void {
  if (typeof res.once !== "function") return;
  res.once("finish", () => {
    ledger.recordOutcome(actor, res.statusCode < 400);
  });
}
