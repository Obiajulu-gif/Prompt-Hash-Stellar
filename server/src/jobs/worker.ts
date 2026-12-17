/**
 * Worker entry point — polls the job queue, dispatches handlers, applies retry/backoff/DLQ.
 *
 * Usage:
 *   import { startWorker } from "./jobs/worker";
 *   startWorker().catch(console.error);
 *
 *   // or for testing: `processOne(workerId)` to handle a single job deterministically.
 */

import {
  claimNextJob,
  markJobCancelled,
  markJobCancellationFailed,
  markJobFailed,
  markProcessingJobCompleted,
} from "./jobQueue";
import type { JobExecutionContext, JobRecordDTO } from "./types";
import JobRecord from "../models/JobRecord";
import { registerJobCancellation } from "./cancellationRegistry";
import { logger } from "../services/structuredLogger";

// Handler registry — each handler is a pure async function that either resolves or throws.
import { handleSettlementPoll } from "./handlers/settlementPoll";
import { handleEntitlementRepair } from "./handlers/entitlementRepair";
import { handleAnalyticsAggregate } from "./handlers/analyticsAggregate";
import { handleExportCsv } from "./handlers/exportCsv";
import { handleStaleDisputeCleanup } from "./handlers/staleDisputeCleanup";
import { handleRetentionCleanup } from "./handlers/retentionCleanup";
import { handleStaleCacheRepair } from "./handlers/staleCacheRepair";

export type JobHandler = (job: JobRecordDTO, context: JobExecutionContext) => Promise<void>;

const HANDLERS: Record<string, JobHandler> = {
  settlement_poll: handleSettlementPoll,
  entitlement_repair: handleEntitlementRepair,
  analytics_aggregate: handleAnalyticsAggregate,
  export_csv: handleExportCsv,
  stale_dispute_cleanup: handleStaleDisputeCleanup,
  retention_cleanup: handleRetentionCleanup,
  stale_cache_repair: handleStaleCacheRepair,
};

export function getHandler(type: string): JobHandler | undefined {
  return HANDLERS[type];
}

export async function executeClaimedJob(job: JobRecordDTO, handler: JobHandler): Promise<void> {
  const controller = new AbortController();
  const unregisterCancellation = registerJobCancellation(job.id, controller);
  const cleanups: Array<() => void | Promise<void>> = [];
  const context: JobExecutionContext = {
    signal: controller.signal,
    onCancel(cleanup) {
      cleanups.push(cleanup);
    },
  };
  let checkingCancellation = false;
  const cancellationPoll = setInterval(() => {
    if (checkingCancellation) return;
    checkingCancellation = true;
    void JobRecord.exists({ _id: job.id, status: "cancellation_requested" })
      .then((requested) => {
        if (requested) controller.abort();
      })
      .catch((error: unknown) => {
        logger.warn("Could not check whether job cancellation was requested", {
          action: "job_cancellation_poll",
          jobId: job.id,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        checkingCancellation = false;
      });
  }, 500);

  async function finishCancellation(): Promise<void> {
    const cleanupErrors: string[] = [];
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error.message : String(error));
      }
    }

    if (cleanupErrors.length > 0) {
      await markJobCancellationFailed(job.id, cleanupErrors.join("; "));
      return;
    }
    await markJobCancelled(job.id);
  }

  try {
    if (await JobRecord.exists({ _id: job.id, status: "cancellation_requested" })) {
      controller.abort();
    }
    await handler(job, context);

    const current = await JobRecord.findById(job.id).select("status").lean();
    if (current?.status === "cancellation_requested") controller.abort();
    if (controller.signal.aborted) {
      await finishCancellation();
      return;
    }
    const completed = await markProcessingJobCompleted(job.id);
    if (!completed) {
      const latest = await JobRecord.findById(job.id).select("status").lean();
      if (latest?.status === "cancellation_requested") {
        controller.abort();
        await finishCancellation();
        return;
      }
      if (latest?.status === "cancelled") return;
      throw new Error(`Job ${job.id} changed state before completion`);
    }
  } catch (error) {
    const current = await JobRecord.findById(job.id).select("status").lean();
    if (controller.signal.aborted || current?.status === "cancellation_requested") {
      controller.abort();
      await finishCancellation();
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    await markJobFailed(job.id, message);
  } finally {
    clearInterval(cancellationPoll);
    unregisterCancellation();
  }
}

export async function processOne(workerId = `worker-${process.pid}`): Promise<JobRecordDTO | null> {
  const job = await claimNextJob(workerId);
  if (!job) return null;

  const handler = getHandler(job.type);
  if (!handler) {
    return markJobFailed(job.id, `No handler registered for job type: ${job.type}`);
  }

  await executeClaimedJob(job, handler);
  return job;
}

let workerTimer: NodeJS.Timeout | null = null;
let stopped = false;

export function startWorker(options: { pollIntervalMs?: number; workerId?: string } = {}): { stop: () => void } {
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const workerId = options.workerId ?? `worker-${process.pid}-${Date.now()}`;
  stopped = false;

  async function loop() {
    if (stopped) return;
    try {
      const job = await processOne(workerId);
      // If we processed a job, poll immediately for next; else wait
      if (job) {
        setImmediate(loop);
        return;
      }
    } catch (err) {
      console.error("[worker] loop error:", err);
    }
    if (!stopped) {
      workerTimer = setTimeout(loop, pollIntervalMs);
    }
  }

  console.log(`[worker] started — pollInterval=${pollIntervalMs}ms id=${workerId} handlers=${Object.keys(HANDLERS).join(",")}`);
  loop();

  return {
    stop: () => {
      stopped = true;
      if (workerTimer) clearTimeout(workerTimer);
      console.log("[worker] stopped");
    },
  };
}
