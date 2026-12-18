/**
 * Admin HTTP controllers for Migration Backfill Checkpoints & Resume (Issue #1407).
 *
 * Every handler extracts the authenticated admin actor from `req.admin` and
 * delegates authorization and execution to `MigrationBackfillCheckpointManager`
 * so direct controller calls and misconfigured route mounts both fail closed.
 */

import type { Response } from "express";
import type { AdminRequest } from "../middleware/adminAuth";
import {
  MigrationBackfillCheckpointManager,
  MigrationBackfillError,
  migrationBackfillErrorHttpStatus,
  migrationBackfillErrorRemedy,
  type MigrationBackfillActor,
  type MigrationBackfillJob,
  type MigrationBackfillStatus,
} from "../services/migrationBackfillCheckpoints";

export type BackfillJobResolver = (
  jobName: string,
) => MigrationBackfillJob | null | undefined;

const VALID_STATUSES: ReadonlySet<string> = new Set<MigrationBackfillStatus>([
  "created",
  "running",
  "paused",
  "completed",
  "failed",
  "rolled_back",
]);

function extractActor(req: AdminRequest): MigrationBackfillActor | null {
  const admin = req.admin;
  if (!admin) return null;
  const rawScopes = Array.isArray(admin.scope)
    ? admin.scope
    : Array.isArray((admin as unknown as { scopes?: string[] }).scopes)
      ? (admin as unknown as { scopes: string[] }).scopes
      : [];
  return {
    sub: admin.sub ?? "",
    role: admin.role ?? "",
    scopes: rawScopes,
  };
}

function sendError(res: Response, err: unknown): Response {
  if (err instanceof MigrationBackfillError) {
    return res.status(migrationBackfillErrorHttpStatus(err.code)).json({
      error: err.message,
      code: err.code,
      remedy: migrationBackfillErrorRemedy(err.code),
      ...(err.details ? { details: err.details } : {}),
    });
  }
  return res.status(500).json({
    error: "Failed to process migration backfill checkpoint request.",
    code: "INTERNAL_ERROR",
  });
}

function parseOptionalPositiveInt(
  value: unknown,
  fieldName: string,
): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new MigrationBackfillError(
      "INVALID_INPUT",
      `Field "${fieldName}" must be a positive integer.`,
    );
  }
  return parsed;
}

export interface MigrationBackfillControllers {
  listCheckpoints: (req: AdminRequest, res: Response) => Promise<Response>;
  getCheckpoint: (req: AdminRequest, res: Response) => Promise<Response>;
  createCheckpoint: (req: AdminRequest, res: Response) => Promise<Response>;
  resumeCheckpoint: (req: AdminRequest, res: Response) => Promise<Response>;
  retryCheckpoint: (req: AdminRequest, res: Response) => Promise<Response>;
  pauseCheckpoint: (req: AdminRequest, res: Response) => Promise<Response>;
  rollbackCheckpoint: (req: AdminRequest, res: Response) => Promise<Response>;
  reclaimLease: (req: AdminRequest, res: Response) => Promise<Response>;
}

export function createMigrationBackfillControllers(
  manager: MigrationBackfillCheckpointManager,
  resolveJob: BackfillJobResolver,
): MigrationBackfillControllers {
  const requireJob = (jobName: string): MigrationBackfillJob => {
    const job = resolveJob(jobName);
    if (!job) {
      throw new MigrationBackfillError(
        "INVALID_INPUT",
        `Unknown backfill job "${jobName}".`,
      );
    }
    return job;
  };

  return {
    async listCheckpoints(req, res) {
      try {
        const actor = extractActor(req);
        const migrationId =
          typeof req.query?.migrationId === "string"
            ? req.query.migrationId.trim() || undefined
            : undefined;
        const jobName =
          typeof req.query?.jobName === "string"
            ? req.query.jobName.trim() || undefined
            : undefined;
        const rawStatus =
          typeof req.query?.status === "string" ? req.query.status.trim() : "";

        if (rawStatus && !VALID_STATUSES.has(rawStatus)) {
          throw new MigrationBackfillError(
            "INVALID_INPUT",
            `Invalid status filter "${rawStatus}".`,
          );
        }

        const checkpoints = await manager.listCheckpoints(
          {
            migrationId,
            jobName,
            status: rawStatus ? (rawStatus as MigrationBackfillStatus) : undefined,
          },
          actor,
        );
        return res.status(200).json({ checkpoints, count: checkpoints.length });
      } catch (err) {
        return sendError(res, err);
      }
    },

    async getCheckpoint(req, res) {
      try {
        const actor = extractActor(req);
        const checkpointId = String(req.params?.checkpointId ?? "").trim();
        const checkpoint = await manager.getCheckpoint(checkpointId, actor);
        return res.status(200).json({ checkpoint });
      } catch (err) {
        return sendError(res, err);
      }
    },

    async createCheckpoint(req, res) {
      try {
        const actor = extractActor(req);
        const body = (req.body ?? {}) as Record<string, unknown>;
        const jobName = typeof body.jobName === "string" ? body.jobName.trim() : "";
        if (jobName) {
          requireJob(jobName);
        }

        const checkpoint = await manager.createCheckpoint(
          {
            checkpointId:
              typeof body.checkpointId === "string" ? body.checkpointId : undefined,
            migrationId:
              typeof body.migrationId === "string" ? body.migrationId : "",
            jobName,
            targetSchemaVersion: Number(body.targetSchemaVersion),
            batchSize: parseOptionalPositiveInt(body.batchSize, "batchSize"),
            maxRecordRetries:
              body.maxRecordRetries === undefined
                ? undefined
                : Number(body.maxRecordRetries),
          },
          actor,
        );
        return res.status(201).json({ checkpoint });
      } catch (err) {
        return sendError(res, err);
      }
    },

    async resumeCheckpoint(req, res) {
      try {
        const actor = extractActor(req);
        const checkpointId = String(req.params?.checkpointId ?? "").trim();
        const body = (req.body ?? {}) as Record<string, unknown>;

        const existing = await manager.getCheckpoint(checkpointId, actor);
        const job = requireJob(existing.jobName);

        const report = await manager.runOrResume(checkpointId, job, actor, {
          dryRun: typeof body.dryRun === "boolean" ? body.dryRun : false,
          maxRecords: parseOptionalPositiveInt(body.maxRecords, "maxRecords"),
          maxBatches: parseOptionalPositiveInt(body.maxBatches, "maxBatches"),
          diffLimit: parseOptionalPositiveInt(body.diffLimit, "diffLimit"),
          retryFailedFirst:
            typeof body.retryFailedFirst === "boolean"
              ? body.retryFailedFirst
              : true,
          allowChecksumMismatch: body.allowChecksumMismatch === true,
        });
        return res.status(200).json({ report });
      } catch (err) {
        return sendError(res, err);
      }
    },

    async retryCheckpoint(req, res) {
      try {
        const actor = extractActor(req);
        const checkpointId = String(req.params?.checkpointId ?? "").trim();
        const body = (req.body ?? {}) as Record<string, unknown>;

        const existing = await manager.getCheckpoint(checkpointId, actor);
        const job = requireJob(existing.jobName);

        const recordIds = Array.isArray(body.recordIds)
          ? body.recordIds.filter((id): id is string => typeof id === "string")
          : undefined;

        const report = await manager.retryFailedRecords(checkpointId, job, actor, {
          recordIds,
          forceResetAttempts: body.forceResetAttempts === true,
        });
        return res.status(200).json({ report });
      } catch (err) {
        return sendError(res, err);
      }
    },

    async pauseCheckpoint(req, res) {
      try {
        const actor = extractActor(req);
        const checkpointId = String(req.params?.checkpointId ?? "").trim();
        const body = (req.body ?? {}) as Record<string, unknown>;
        const reason =
          typeof body.reason === "string" ? body.reason.trim() || undefined : undefined;

        const checkpoint = await manager.pauseCheckpoint(checkpointId, actor, reason);
        return res.status(200).json({ checkpoint });
      } catch (err) {
        return sendError(res, err);
      }
    },

    async rollbackCheckpoint(req, res) {
      try {
        const actor = extractActor(req);
        const checkpointId = String(req.params?.checkpointId ?? "").trim();
        const body = (req.body ?? {}) as Record<string, unknown>;

        const existing = await manager.getCheckpoint(checkpointId, actor);
        const job = requireJob(existing.jobName);

        const report = await manager.rollbackCheckpoint(checkpointId, job, actor, {
          dryRun: typeof body.dryRun === "boolean" ? body.dryRun : false,
          maxRecords: parseOptionalPositiveInt(body.maxRecords, "maxRecords"),
        });
        return res.status(200).json({ report });
      } catch (err) {
        return sendError(res, err);
      }
    },

    async reclaimLease(req, res) {
      try {
        const actor = extractActor(req);
        const checkpointId = String(req.params?.checkpointId ?? "").trim();
        const body = (req.body ?? {}) as Record<string, unknown>;

        const checkpoint = await manager.reclaimLease(checkpointId, actor, {
          force: body.force === true,
        });
        return res.status(200).json({ checkpoint });
      } catch (err) {
        return sendError(res, err);
      }
    },
  };
}
