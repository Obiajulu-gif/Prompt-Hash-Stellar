import { Router, Response } from "express";
import { AdminRequest, requireAdminScope } from "../middleware/adminAuth";
import {
  abuseActivityLedger,
  abuseReviewQueue,
  buildRiskExplanation,
  explainOperation,
  HIGH_IMPACT_OPERATIONS,
  HighImpactOperation,
  OPERATION_IMPACT_WEIGHT,
  ReviewStatus,
} from "../services/abuseRiskScoring";
import { recordAuditEvent } from "../services/auditTrail";

/**
 * Admin review & explainability surface for risk-scored abuse detection.
 *
 * GET  /api/admin/abuse-risk/reviews?status=pending
 * GET  /api/admin/abuse-risk/reviews/:id               — inspect a review item + structured explanation
 * POST /api/admin/abuse-risk/explain                   — dry-run explainable risk scoring (no side effects)
 * POST /api/admin/abuse-risk/reviews/:id/resolve { decision: "approved"|"rejected", note? }
 * POST /api/admin/abuse-risk/subjects/reset { wallet }   — clear a false positive's counters
 */
export const abuseRiskRouter = Router();

const STATUSES: ReviewStatus[] = ["pending", "approved", "rejected", "consumed"];

abuseRiskRouter.get(
  "/reviews",
  requireAdminScope("abuse-risk:read"),
  (req: AdminRequest, res: Response) => {
    const status = req.query.status ? String(req.query.status) : undefined;
    if (status && !STATUSES.includes(status as ReviewStatus)) {
      res.status(400).json({ error: `status must be one of: ${STATUSES.join(", ")}` });
      return;
    }
    res.json({ items: abuseReviewQueue.list(status as ReviewStatus | undefined) });
  },
);

abuseRiskRouter.get(
  "/reviews/:id",
  requireAdminScope("abuse-risk:read"),
  (req: AdminRequest, res: Response) => {
    const item = abuseReviewQueue.get(String(req.params.id));
    if (!item) {
      res.status(404).json({ error: "No review found with that id." });
      return;
    }
    const rawScore = item.signals.reduce((sum, s) => sum + s.points, 0);
    const explanation = buildRiskExplanation({
      operation: item.operation,
      score: item.score,
      rawScore,
      trustCredit: 0,
      impactWeight: OPERATION_IMPACT_WEIGHT[item.operation],
      decision: item.decision,
      signals: item.signals,
      summary: `Review ${item.id} (${item.status}); decision ${item.decision}; score ${item.score}/100.`,
    });
    res.json({ item, explanation });
  },
);

abuseRiskRouter.post(
  "/explain",
  requireAdminScope("abuse-risk:read"),
  (req: AdminRequest, res: Response) => {
    const operation = req.body?.operation;
    const wallet = typeof req.body?.wallet === "string" ? req.body.wallet.trim() : "";
    if (!HIGH_IMPACT_OPERATIONS.includes(operation as HighImpactOperation)) {
      res.status(400).json({
        error: `operation must be one of: ${HIGH_IMPACT_OPERATIONS.join(", ")}`,
      });
      return;
    }
    if (!wallet) {
      res.status(400).json({ error: "wallet is required" });
      return;
    }
    const amount =
      req.body?.amount === undefined ? undefined : Number(req.body.amount);
    if (amount !== undefined && (!Number.isFinite(amount) || amount < 0)) {
      res.status(400).json({ error: "amount must be a non-negative finite number" });
      return;
    }
    const outcome = explainOperation({
      operation: operation as HighImpactOperation,
      wallet,
      target: typeof req.body?.target === "string" ? req.body.target : undefined,
      counterparty:
        typeof req.body?.counterparty === "string" ? req.body.counterparty : undefined,
      amount,
      ip: typeof req.body?.ip === "string" ? req.body.ip : undefined,
      now: Date.now(),
    });
    res.json(outcome);
  },
);

abuseRiskRouter.post(
  "/reviews/:id/resolve",
  requireAdminScope("abuse-risk:write"),
  (req: AdminRequest, res: Response) => {
    const decision = req.body?.decision;
    if (decision !== "approved" && decision !== "rejected") {
      res.status(400).json({ error: "decision must be 'approved' or 'rejected'" });
      return;
    }
    const actor = req.admin?.sub ?? "unknown";
    const note = typeof req.body?.note === "string" ? req.body.note.slice(0, 500) : undefined;
    const item = abuseReviewQueue.resolve(String(req.params.id), decision, actor, note);
    if (!item) {
      res.status(404).json({ error: "No pending review with that id." });
      return;
    }
    void recordAuditEvent({
      action: "abuse_risk_review_resolved",
      result: "success",
      promptId: null,
      walletAddress: null,
      actor,
      requestId: req.requestId ?? null,
      reason: `abuse-risk review ${item.id} ${decision} operation=${item.operation} score=${item.score}`,
    });
    res.json({ item });
  },
);

abuseRiskRouter.post(
  "/subjects/reset",
  requireAdminScope("abuse-risk:write"),
  (req: AdminRequest, res: Response) => {
    const wallet = typeof req.body?.wallet === "string" ? req.body.wallet : "";
    if (!wallet) {
      res.status(400).json({ error: "wallet is required" });
      return;
    }
    abuseActivityLedger.reset(wallet);
    void recordAuditEvent({
      action: "abuse_risk_subject_reset",
      result: "success",
      promptId: null,
      walletAddress: null,
      actor: req.admin?.sub ?? "unknown",
      requestId: req.requestId ?? null,
      reason: "abuse-risk subject counters reset",
    });
    res.json({ reset: true });
  },
);
