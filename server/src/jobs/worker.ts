/**
 * Worker entry point — polls the job queue, dispatches handlers, applies retry/backoff/DLQ.
 *
 * Usage:
 *   import { startWorker } from "./jobs/worker";
 *   startWorker().catch(console.error);
 *
 *   // or for testing: `processOne(workerId)` to handle a single job deterministically.
 */

import { claimNextJob, markJobCompleted, markJobFailed } from "./jobQueue";
import type { JobRecordDTO } from "./types";

// Handler registry — each handler is a pure async function that either resolves or throws.
import { handleSettlementPoll } from "./handlers/settlementPoll";
import { handleEntitlementRepair } from "./handlers/entitlementRepair";
import { handleAnalyticsAggregate } from "./handlers/analyticsAggregate";
import { handleExportCsv } from "./handlers/exportCsv";
import { handleStaleDisputeCleanup } from "./handlers/staleDisputeCleanup";
import { handleRetentionCleanup } from "./handlers/retentionCleanup";
import { handleStaleCacheRepair } from "./handlers/staleCacheRepair";

type Handler = (job: JobRecordDTO) => Promise<void>;

const HANDLERS: Record<string, Handler> = {
  settlement_poll: handleSettlementPoll,
  entitlement_repair: handleEntitlementRepair,
  analytics_aggregate: handleAnalyticsAggregate,
  export_csv: handleExportCsv,
  stale_dispute_cleanup: handleStaleDisputeCleanup,
  retention_cleanup: handleRetentionCleanup,
  stale_cache_repair: handleStaleCacheRepair,
};

export function getHandler(type: string): Handler | undefined {
  return HANDLERS[type];
}

/** Identifiers only: payloads and error text can carry wallet data. */
function logJob(event: "job.completed" | "job.failed", job: JobRecordDTO): void {
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      event,
      correlationId: job.correlationId ?? null,
      jobId: job.id,
      jobType: job.type,
      attempt: job.attempts + 1,
    })
  );
}

export async function processOne(workerId = `worker-${process.pid}`): Promise<JobRecordDTO | null> {
  const job = await claimNextJob(workerId);
  if (!job) return null;

  const handler = getHandler(job.type);
  if (!handler) {
    return markJobFailed(job.id, `No handler registered for job type: ${job.type}`);
  }

  try {
    await handler(job);
    await markJobCompleted(job.id);
    logJob("job.completed", job);
    return job;
  } catch (err: any) {
    const message = err?.message ?? String(err);
    logJob("job.failed", job);
    return markJobFailed(job.id, message);
  }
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
