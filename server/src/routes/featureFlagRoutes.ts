import express, { type Response } from "express";
import {
  featureFlagService,
  KNOWN_FEATURE_FLAGS,
  snapshotFlag,
  type UpdateFlagInput,
} from "../services/featureFlagService.js";
import { requireAdminScope, type AdminRequest } from "../middleware/adminAuth.js";
import {
  applyAuditedConfigChange,
  AuditEvidenceUnavailableError,
} from "../services/adminConfigAudit.js";
import {
  buildConfigDiffPreview,
  FEATURE_FLAG_UPDATE_SCHEMA,
  validateConfigInput,
} from "../services/adminConfigSchema.js";
import { evaluateRolloutGuard, verifyRollback, type RolloutScope } from "../services/flagRolloutGuard.js";

export const featureFlagRouter = express.Router();

// List known system flag definitions and safe defaults
featureFlagRouter.get("/definitions", (_req, res) => {
  res.json({
    flags: KNOWN_FEATURE_FLAGS,
  });
});

// Admin routes. Every mutation is applied through `applyAuditedConfigChange`
// so it leaves hash-chained audit evidence or is rolled back (#1026).

function auditContext(req: AdminRequest) {
  const idempotencyKey = req.headers["idempotency-key"];
  return {
    actor: req.admin?.sub ?? "unknown-admin",
    requestId: req.correlationId ?? req.requestId ?? null,
    clientIp: String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "") || null,
    changeId: typeof idempotencyKey === "string" && idempotencyKey ? idempotencyKey : null,
    reason: typeof req.body?.reason === "string" ? req.body.reason.slice(0, 500) : null,
  };
}

function sendChangeError(res: Response, err: any, fallbackStatus: number) {
  if (err instanceof AuditEvidenceUnavailableError) {
    res.setHeader("Retry-After", "30");
    return res.status(503).json({
      error: err.code,
      message: err.message,
      rolledBack: err.rolledBack,
    });
  }
  return res.status(fallbackStatus).json({ error: err.message });
}

featureFlagRouter.post(
  "/",
  requireAdminScope("flags:write"),
  async (req: AdminRequest, res: Response) => {
    const { name, description, status, environments, rolloutPercentage } = req.body ?? {};
    if (typeof name !== "string" || !name.trim()) {
      return res.status(400).json({ error: "name is required." });
    }
    const ctx = auditContext(req);
    try {
      const result = await applyAuditedConfigChange({
        ...ctx,
        configType: "feature_flag",
        configKey: name.toLowerCase(),
        operation: "create",
        load: () => featureFlagService.getFlag(name),
        apply: () =>
          featureFlagService.createFlag({
            name,
            description,
            status,
            environments,
            rolloutPercentage,
            // The authenticated admin, never a client-supplied value.
            createdBy: ctx.actor,
          }),
        restore: (before) =>
          featureFlagService.restoreFlag(name, before ? snapshotFlag(before) : null),
        snapshot: snapshotFlag,
      });
      res.setHeader("X-Config-Change-Id", result.changeId);
      return res.json(result.value);
    } catch (err: any) {
      return sendChangeError(res, err, 400);
    }
  }
);

featureFlagRouter.get(
  "/",
  requireAdminScope("flags:read"),
  async (req, res) => {
    try {
      const flags = await featureFlagService.getAllFlags();
      res.json(flags);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

featureFlagRouter.get(
  "/:name",
  requireAdminScope("flags:read"),
  async (req, res) => {
    try {
      const flag = await featureFlagService.getFlag(String(req.params.name));
      if (!flag) {
        return res.status(404).json({ error: "Flag not found" });
      }
      res.json(flag);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

// Dry run for a flag change (#909): validates the proposed patch against the
// update schema and returns the field-level diff plus a rollback patch. Nothing
// is written and no audit record is created.
featureFlagRouter.post(
  "/:name/preview",
  requireAdminScope("flags:write"),
  async (req: AdminRequest, res: Response) => {
    const name = String(req.params.name);
    const validation = validateConfigInput(FEATURE_FLAG_UPDATE_SCHEMA, req.body ?? {});
    if (!validation.ok) {
      return res.status(400).json({ valid: false, issues: validation.issues });
    }
    try {
      const flag = await featureFlagService.getFlag(name);
      if (!flag) {
        return res.status(404).json({ error: "Flag not found" });
      }
      const diff = buildConfigDiffPreview(snapshotFlag(flag), validation.value);
      return res.json({ valid: true, applied: false, name: name.toLowerCase(), diff });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  }
);

featureFlagRouter.patch(
  "/:name",
  requireAdminScope("flags:write"),
  async (req: AdminRequest, res: Response) => {
    const name = String(req.params.name);
    const {
      rolloutHealth,
      rolloutEnvironment,
      stagingSoaked,
      lastRollbackAtMs,
      ...patch
    } = req.body ?? {};
    // Invalid configuration is rejected before anything is written (#909).
    const validation = validateConfigInput(FEATURE_FLAG_UPDATE_SCHEMA, patch);
    if (!validation.ok) {
      return res.status(400).json({
        error: "Invalid configuration.",
        issues: validation.issues,
      });
    }
    try {
      if (rolloutHealth !== undefined && validation.value.status !== "disabled") {
        if (!rolloutHealth || typeof rolloutHealth !== "object" ||
            typeof validation.value.rolloutPercentage !== "number") {
          return res.status(400).json({ error: "Rollout health requires a rollout percentage." });
        }
        const scope: RolloutScope = name.includes("settlement") || name.includes("purchase_atomic")
          ? "settlement"
          : name.includes("payout")
            ? "payouts"
            : name.includes("auth")
              ? "auth"
              : name.includes("indexer")
                ? "indexer"
                : name.includes("prompt")
                  ? "marketplace"
                  : "global";
        const env =
          rolloutEnvironment === "development" ||
          rolloutEnvironment === "staging" ||
          rolloutEnvironment === "production"
            ? rolloutEnvironment
            : "production";
        const currentFlag = await featureFlagService.getFlag(name);
        const decision = evaluateRolloutGuard(
          {
            flag: name,
            scope,
            environment: env,
            rolloutPercentage: validation.value.rolloutPercentage,
            previousRolloutPercentage:
              typeof currentFlag?.rolloutPercentage === "number"
                ? currentFlag.rolloutPercentage
                : undefined,
            stagingSoaked: stagingSoaked === true,
            lastRollbackAtMs:
              typeof lastRollbackAtMs === "number" ? lastRollbackAtMs : undefined,
          },
          rolloutHealth,
        );
        if (!decision.allow) return res.status(409).json({ error: "Rollout blocked.", ...decision });
      }
      const result = await applyAuditedConfigChange({
        ...auditContext(req),
        configType: "feature_flag",
        configKey: name.toLowerCase(),
        operation: "update",
        load: () => featureFlagService.getFlag(name),
        apply: () =>
          featureFlagService.updateFlag(name, validation.value as UpdateFlagInput),
        restore: (before) =>
          featureFlagService.restoreFlag(name, before ? snapshotFlag(before) : null),
        snapshot: snapshotFlag,
      });
      res.setHeader("X-Config-Change-Id", result.changeId);
      return res.json(result.value);
    } catch (err: any) {
      return sendChangeError(res, err, 400);
    }
  }
);

// Issue #1043: a one-call kill switch. The pure rollout-guard logic in
// flagRolloutGuard.ts already existed but was never wired to anything —
// disabling a flag still required a human to PATCH every environment by
// hand mid-incident. This forces `disabled` globally and in every known
// environment in one request, then runs `verifyRollback` so the response
// says plainly whether the disable actually took. Domain checks this
// route can't itself observe (indexer/outbox/ledger drift) are accepted
// as caller-supplied evidence, remaining unverified when omitted. Wiring
// those to the real indexer/ledger services is follow-up work, not part
// of this flag-service-local slice.
featureFlagRouter.post(
  "/:name/emergency-disable",
  requireAdminScope("flags:write"),
  async (req: AdminRequest, res: Response) => {
    const name = String(req.params.name);
    try {
      const { reason, noPartialWrites, invariantsPass, noLedgerDrift } = req.body ?? {};
      // Audited like any config change (#1026), but a kill switch must not be
      // blocked by an audit-store outage: evidence is best effort here.
      const result = await applyAuditedConfigChange({
        ...auditContext(req),
        configType: "feature_flag",
        configKey: name.toLowerCase(),
        operation: "emergency_disable",
        requireEvidence: false,
        load: () => featureFlagService.getFlag(name),
        apply: () =>
          featureFlagService.updateFlag(name, {
            status: "disabled",
            environments: { development: false, staging: false, production: false },
          }),
        restore: (before) =>
          featureFlagService.restoreFlag(name, before ? snapshotFlag(before) : null),
        snapshot: snapshotFlag,
      });
      const flag = result.value;

      const verification = verifyRollback({
        flagDisabledEverywhere: flag?.status === "disabled" &&
          (["development", "staging", "production"] as const).every((env) => flag.environments?.[env] === false),
        noPartialWrites: noPartialWrites === true,
        invariantsPass: invariantsPass === true,
        noLedgerDrift: noLedgerDrift === true,
      });

      res.setHeader("X-Config-Change-Id", result.changeId);
      return res.json({
        flag,
        reason: reason ?? null,
        verification,
        auditRecorded: result.auditRecorded,
      });
    } catch (err: any) {
      return sendChangeError(res, err, 400);
    }
  }
);

featureFlagRouter.delete(
  "/:name",
  requireAdminScope("flags:write"),
  async (req: AdminRequest, res: Response) => {
    const name = String(req.params.name);
    try {
      const result = await applyAuditedConfigChange({
        ...auditContext(req),
        configType: "feature_flag",
        configKey: name.toLowerCase(),
        operation: "delete",
        load: () => featureFlagService.getFlag(name),
        apply: async () => {
          await featureFlagService.deleteFlag(name);
          return null;
        },
        restore: (before) =>
          featureFlagService.restoreFlag(name, before ? snapshotFlag(before) : null),
        snapshot: snapshotFlag,
      });
      res.setHeader("X-Config-Change-Id", result.changeId);
      return res.json({ success: true });
    } catch (err: any) {
      return sendChangeError(res, err, 400);
    }
  }
);

// Public route to check if a feature is enabled (for client-side)
featureFlagRouter.post(
  "/check/:name",
  async (req, res) => {
    try {
      const { userId, environment } = req.body;
      const evaluation = await featureFlagService.evaluateFlag(
        req.params.name,
        environment,
        userId
      );
      res.json(evaluation);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

