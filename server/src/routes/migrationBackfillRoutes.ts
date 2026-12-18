/**
 * Admin routes for Migration Backfill Checkpoints & Resume (Issue #1407).
 *
 * GET  /api/admin/migration-backfills                           migration:backfill:read
 * POST /api/admin/migration-backfills                           migration:backfill:write
 * GET  /api/admin/migration-backfills/:checkpointId             migration:backfill:read
 * POST /api/admin/migration-backfills/:checkpointId/resume      migration:backfill:write
 * POST /api/admin/migration-backfills/:checkpointId/retry       migration:backfill:write
 * POST /api/admin/migration-backfills/:checkpointId/pause       migration:backfill:write
 * POST /api/admin/migration-backfills/:checkpointId/rollback    migration:backfill:rollback
 * POST /api/admin/migration-backfills/:checkpointId/reclaim-lease migration:backfill:rollback
 */

import path from "node:path";
import express from "express";
import Prompt from "../models/Prompt";
import { requireAdminScope } from "../middleware/adminAuth";
import { rateLimit } from "../middleware/rateLimiter";
import {
  FileMigrationBackfillCheckpointStore,
  MigrationBackfillCheckpointManager,
  type MigrationBackfillJob,
} from "../services/migrationBackfillCheckpoints";
import {
  promptReadFillsJob,
  type PromptCollection,
} from "../services/backfillJobs";
import {
  createMigrationBackfillControllers,
  type BackfillJobResolver,
} from "../controllers/migrationBackfillControllers";

const readLimiter = rateLimit({
  actionName: "migration-backfill-read",
  windowMs: 60 * 1000,
  maxRequests: 60,
  message: "Too many migration backfill read requests.",
});

const writeLimiter = rateLimit({
  actionName: "migration-backfill-write",
  windowMs: 60 * 1000,
  maxRequests: 30,
  message: "Too many migration backfill write requests.",
});

function buildPromptReadFillsMigrationJob(): MigrationBackfillJob {
  const collection = Prompt as unknown as PromptCollection & {
    findById?: (id: string) => { lean: () => Promise<Record<string, unknown> | null> };
  };
  const base = promptReadFillsJob(collection);
  return {
    ...base,
    async fetchById(id) {
      if (typeof collection.findById === "function") {
        const doc = await collection.findById(id).lean();
        return doc ? { id: String(doc._id), data: doc } : null;
      }
      const docs = (await collection.find({ _id: id }).limit(1).lean()) as Array<
        Record<string, unknown>
      >;
      return docs[0] ? { id: String(docs[0]._id), data: docs[0] } : null;
    },
    async revert(recordId, before) {
      const setFields: Record<string, unknown> = {};
      const unsetFields: Record<string, "" > = {};
      for (const [key, value] of Object.entries(before)) {
        if (value === null || value === undefined) {
          unsetFields[key] = "";
        } else {
          setFields[key] = value;
        }
      }
      const update: Record<string, unknown> = {};
      if (Object.keys(setFields).length > 0) update.$set = setFields;
      if (Object.keys(unsetFields).length > 0) update.$unset = unsetFields;
      if (Object.keys(update).length > 0) {
        await collection.updateOne({ _id: recordId }, update);
      }
    },
  };
}

export const defaultBackfillJobResolver: BackfillJobResolver = (jobName) => {
  if (jobName === "prompt-read-fills") {
    return buildPromptReadFillsMigrationJob();
  }
  return null;
};

export function createMigrationBackfillRouter(
  manager: MigrationBackfillCheckpointManager,
  resolveJob: BackfillJobResolver = defaultBackfillJobResolver,
): express.Router {
  const router = express.Router();
  const controllers = createMigrationBackfillControllers(manager, resolveJob);

  router.get(
    "/",
    readLimiter,
    requireAdminScope("migration:backfill:read"),
    controllers.listCheckpoints,
  );

  router.post(
    "/",
    writeLimiter,
    requireAdminScope("migration:backfill:write"),
    controllers.createCheckpoint,
  );

  router.get(
    "/:checkpointId",
    readLimiter,
    requireAdminScope("migration:backfill:read"),
    controllers.getCheckpoint,
  );

  router.post(
    "/:checkpointId/resume",
    writeLimiter,
    requireAdminScope("migration:backfill:write"),
    controllers.resumeCheckpoint,
  );

  router.post(
    "/:checkpointId/retry",
    writeLimiter,
    requireAdminScope("migration:backfill:write"),
    controllers.retryCheckpoint,
  );

  router.post(
    "/:checkpointId/pause",
    writeLimiter,
    requireAdminScope("migration:backfill:write"),
    controllers.pauseCheckpoint,
  );

  router.post(
    "/:checkpointId/rollback",
    writeLimiter,
    requireAdminScope("migration:backfill:rollback"),
    controllers.rollbackCheckpoint,
  );

  router.post(
    "/:checkpointId/reclaim-lease",
    writeLimiter,
    requireAdminScope("migration:backfill:rollback"),
    controllers.reclaimLease,
  );

  return router;
}

const defaultCheckpointDir =
  process.env.MIGRATION_BACKFILL_CHECKPOINT_DIR ||
  path.resolve(process.cwd(), "backfill-checkpoints", "migrations");

const defaultManager = new MigrationBackfillCheckpointManager(
  new FileMigrationBackfillCheckpointStore(defaultCheckpointDir),
);

export const migrationBackfillRouter = createMigrationBackfillRouter(
  defaultManager,
  defaultBackfillJobResolver,
);
