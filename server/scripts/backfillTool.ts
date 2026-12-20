/**
 * Operator backfill tool (#966).
 *
 * Usage:
 *   ts-node scripts/backfillTool.ts --job <name> [options]
 *
 * Options:
 *   --job <name>            Required. One of the jobs listed by the tool.
 *   --confirm               Write changes. Without it the tool is a dry run.
 *   --batch-size <n>        Records per page (default 100).
 *   --max <n>               Stop after scanning n records in this run.
 *   --checkpoint <file>     Checkpoint file (default backfill-checkpoints/<job>.json)
 *                           or checkpoint directory when --migration-id is used.
 *   --restart               Ignore the existing checkpoint and start from the first record.
 *   --migration-id <id>     Enable migration-scoped checkpoints, leasing, retry & rollback (#1407).
 *   --schema-version <n>    Target schema version for migration checkpoints (default 2).
 *   --retry-failed          Retry previously failed records on a migration checkpoint.
 *   --rollback              Roll back applied changes recorded in the checkpoint undo log.
 *   --actor <id>            Operator identity recorded in audit trail (default cli-operator).
 *
 * Environment:
 *   MONGODB_URI           MongoDB connection string.
 *
 * Exit codes: 0 clean run, 1 at least one record failed or the run threw,
 * 2 bad arguments. A dry run never writes records or the checkpoint.
 *
 * Recovery steps are in docs/operations/stellar-wave-integrity-hardening.md.
 */

import path from "path";
import mongoose from "mongoose";
import Prompt from "../src/models/Prompt";
import {
  BackfillJob,
  fileCheckpointStore,
  runBackfill,
} from "../src/services/backfillEngine";
import {
  FileMigrationBackfillCheckpointStore,
  MigrationBackfillCheckpointManager,
  type MigrationBackfillActor,
  type MigrationBackfillJob,
} from "../src/services/migrationBackfillCheckpoints";
import { PromptCollection, promptReadFillsJob } from "../src/services/backfillJobs";

function buildPromptMigrationJob(): MigrationBackfillJob {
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
      const unsetFields: Record<string, ""> = {};
      for (const [key, value] of Object.entries(before)) {
        if (value === null || value === undefined) unsetFields[key] = "";
        else setFields[key] = value;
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

const JOBS: Record<string, () => MigrationBackfillJob> = {
  "prompt-read-fills": () => buildPromptMigrationJob(),
};

const args = process.argv.slice(2);
const hasFlag = (name: string) => args.includes(`--${name}`);
const readOption = (name: string): string | undefined => {
  const index = args.indexOf(`--${name}`);
  return index !== -1 ? args[index + 1] : undefined;
};

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new UsageError(`--${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

class UsageError extends Error {}

async function main(): Promise<number> {
  const jobName = readOption("job");
  if (!jobName || !JOBS[jobName]) {
    throw new UsageError(
      `--job is required. Available jobs: ${Object.keys(JOBS).join(", ")}`,
    );
  }

  const batchSize = parsePositiveInt(readOption("batch-size"), 100, "batch-size");
  const maxRecordsRaw = readOption("max");
  const maxRecords = maxRecordsRaw === undefined ? undefined : parsePositiveInt(maxRecordsRaw, 0, "max");
  const dryRun = !hasFlag("confirm");
  const checkpointPath =
    readOption("checkpoint") ??
    path.resolve(process.cwd(), "backfill-checkpoints", `${jobName}.json`);

  const uri = process.env.MONGODB_URI;
  if (!uri) throw new UsageError("MONGODB_URI is required");

  console.error(
    dryRun
      ? `[backfill] dry run for "${jobName}". Pass --confirm to write changes.`
      : `[backfill] WRITING changes for "${jobName}". Checkpoint: ${checkpointPath}`,
  );

  const migrationId = readOption("migration-id");
  const schemaVersion = parsePositiveInt(readOption("schema-version"), 2, "schema-version");
  const retryFailed = hasFlag("retry-failed");
  const rollback = hasFlag("rollback");
  const actorId = readOption("actor") ?? process.env.BACKFILL_OPERATOR_ID ?? "cli-operator";

  await mongoose.connect(uri);
  try {
    if (migrationId) {
      const checkpointDir =
        readOption("checkpoint") ??
        path.resolve(process.cwd(), "backfill-checkpoints", "migrations");
      const store = new FileMigrationBackfillCheckpointStore(checkpointDir);
      const manager = new MigrationBackfillCheckpointManager(store);
      const actor: MigrationBackfillActor = {
        sub: actorId,
        role: "admin",
        scopes: rollback
          ? ["migration:backfill:read", "migration:backfill:write", "migration:backfill:rollback"]
          : ["migration:backfill:read", "migration:backfill:write"],
      };
      const checkpointId = `${migrationId}:${jobName}`;
      const existing = await store.get(checkpointId);
      if (!existing && !rollback) {
        await manager.createCheckpoint(
          {
            checkpointId,
            migrationId,
            jobName,
            targetSchemaVersion: schemaVersion,
            batchSize,
          },
          actor,
        );
      }

      if (rollback) {
        const report = await manager.rollbackCheckpoint(checkpointId, JOBS[jobName](), actor, {
          dryRun,
          maxRecords,
        });
        console.log(JSON.stringify(report, null, 2));
        return report.failed > 0 ? 1 : 0;
      }

      if (retryFailed) {
        const report = await manager.retryFailedRecords(checkpointId, JOBS[jobName](), actor);
        console.log(JSON.stringify(report, null, 2));
        return report.failed > 0 || report.exhausted > 0 ? 1 : 0;
      }

      const report = await manager.runOrResume(checkpointId, JOBS[jobName](), actor, {
        dryRun,
        maxRecords,
      });
      console.log(JSON.stringify(report, null, 2));
      return report.failed > 0 || report.unresolvedFailures > 0 ? 1 : 0;
    }

    const report = await runBackfill(JOBS[jobName](), fileCheckpointStore(checkpointPath), {
      dryRun,
      batchSize,
      maxRecords,
      restart: hasFlag("restart"),
    });
    console.log(JSON.stringify(report, null, 2));
    return report.failed > 0 ? 1 : 0;
  } finally {
    await mongoose.disconnect();
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    if (err instanceof UsageError) {
      console.error(`[backfill] ${err.message}`);
      process.exitCode = 2;
      return;
    }
    console.error("[backfill] run failed:", err);
    process.exitCode = 1;
  });
