import { Router, type Response } from "express";
import { type AdminRequest, requireAdminScope } from "../middleware/adminAuth";
import {
  ALERT_STATUSES,
  AlertResolutionError,
  anomalyAlertStore,
  normalizeIp,
  PRIVILEGED_ACTIONS,
  privilegedActivityLedger,
  scorePrivilegedAction,
  thresholdsFromEnv,
  type AlertStatus,
  type PrivilegedAction,
} from "../services/privilegedActionAnomaly";
import { recordAuditEvent } from "../services/auditTrail";

/**
 * Admin review surface for privileged-action anomaly detection (#1408).
 *
 * GET  /api/admin/privileged-anomalies/alerts?status=open        anomaly:read
 * GET  /api/admin/privileged-anomalies/alerts/:id                anomaly:read
 * POST /api/admin/privileged-anomalies/explain                   anomaly:read   (dry run, no side effects)
 * POST /api/admin/privileged-anomalies/alerts/:id/resolve        anomaly:write
 *        { decision: "approved" | "rejected" | "acknowledged", note? }
 * POST /api/admin/privileged-anomalies/baselines/reset { actor } anomaly:write
 *
 * The actor who triggered an alert can never resolve it (four-eyes rule),
 * even when their token carries `anomaly:write`.
 */
export const privilegedAnomalyRouter = Router();

const RESOLUTIONS = ["approved", "rejected", "acknowledged"] as const;
type Resolution = (typeof RESOLUTIONS)[number];

const RESOLUTION_ERROR_STATUS: Record<AlertResolutionError["code"], number> = {
  NOT_FOUND: 404,
  SELF_APPROVAL_FORBIDDEN: 403,
  NOT_RESOLVABLE: 409,
  INVALID_DECISION: 400,
};

privilegedAnomalyRouter.get(
  "/alerts",
  requireAdminScope("anomaly:read"),
  (req: AdminRequest, res: Response) => {
    const status = req.query.status ? String(req.query.status) : undefined;
    if (status && !ALERT_STATUSES.includes(status as AlertStatus)) {
      res.status(400).json({ error: `status must be one of: ${ALERT_STATUSES.join(", ")}` });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ items: anomalyAlertStore.list(status as AlertStatus | undefined) });
  },
);

privilegedAnomalyRouter.get(
  "/alerts/:id",
  requireAdminScope("anomaly:read"),
  (req: AdminRequest, res: Response) => {
    const alert = anomalyAlertStore.get(String(req.params.id));
    if (!alert) {
      res.status(404).json({ error: "No alert found with that id." });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json(alert);
  },
);

privilegedAnomalyRouter.post(
  "/explain",
  requireAdminScope("anomaly:read"),
  (req: AdminRequest, res: Response) => {
    const { actor, action, target, ip } = req.body ?? {};
    if (typeof actor !== "string" || !actor.trim()) {
      res.status(400).json({ error: "actor is required" });
      return;
    }
    if (!PRIVILEGED_ACTIONS.includes(action as PrivilegedAction)) {
      res.status(400).json({ error: `action must be one of: ${PRIVILEGED_ACTIONS.join(", ")}` });
      return;
    }
    const thresholds = thresholdsFromEnv();
    const ctx = {
      actor: actor.trim(),
      action: action as PrivilegedAction,
      target: typeof target === "string" ? target.slice(0, 128) : undefined,
      ip: typeof ip === "string" ? normalizeIp(ip) : undefined,
      now: Date.now(),
    };
    // Read-only: observe() never records, so a dry run cannot shift a baseline.
    res.json(scorePrivilegedAction(ctx, privilegedActivityLedger.observe(ctx, thresholds), thresholds));
  },
);

privilegedAnomalyRouter.post(
  "/alerts/:id/resolve",
  requireAdminScope("anomaly:write"),
  (req: AdminRequest, res: Response) => {
    const { decision, note } = req.body ?? {};
    if (!RESOLUTIONS.includes(decision as Resolution)) {
      res.status(400).json({ error: `decision must be one of: ${RESOLUTIONS.join(", ")}` });
      return;
    }
    const resolver = req.admin!.sub;
    const id = String(req.params.id);
    try {
      const alert = anomalyAlertStore.resolve(
        id,
        resolver,
        decision as Resolution,
        typeof note === "string" ? note : undefined,
      );
      void recordAuditEvent({
        action: "privileged_anomaly_resolved",
        result: "success",
        actor: resolver,
        target: alert.target ?? null,
        targetType: alert.action,
        requestId: req.requestId ?? null,
        metadata: { alertId: alert.id, decision, triggeredBy: alert.actor },
        reason: typeof note === "string" ? note.slice(0, 500) : null,
      });
      res.json(alert);
    } catch (err) {
      if (err instanceof AlertResolutionError) {
        if (err.code === "SELF_APPROVAL_FORBIDDEN") {
          void recordAuditEvent({
            action: "privileged_anomaly_resolved",
            result: "blocked",
            actor: resolver,
            requestId: req.requestId ?? null,
            metadata: { alertId: id, decision },
            reason: "self-approval refused",
          });
        }
        res.status(RESOLUTION_ERROR_STATUS[err.code]).json({ error: err.message, code: err.code });
        return;
      }
      throw err;
    }
  },
);

privilegedAnomalyRouter.post(
  "/baselines/reset",
  requireAdminScope("anomaly:write"),
  (req: AdminRequest, res: Response) => {
    const actor = req.body?.actor;
    if (typeof actor !== "string" || !actor.trim()) {
      res.status(400).json({ error: "actor is required" });
      return;
    }
    const cleared = privilegedActivityLedger.resetActor(actor.trim());
    void recordAuditEvent({
      action: "privileged_anomaly_baseline_reset",
      result: "success",
      actor: req.admin!.sub,
      target: actor.trim(),
      targetType: "admin_principal",
      requestId: req.requestId ?? null,
      reason: cleared ? "baseline cleared" : "no baseline recorded",
    });
    res.json({ actor: actor.trim(), cleared });
  },
);
