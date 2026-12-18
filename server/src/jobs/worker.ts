/**
 * Worker entry point — polls the job queue, dispatches handlers, applies retry/backoff/DLQ.
 *
 * Usage:
 *   import { startWorker } from "./jobs/worker";
 *   startWorker().catch(console.error);
 *
 *   // or for testing: `processOne(workerId)` to handle a single job deterministically.
 */

import { claimNextJob, deferJob, markJobCompleted, markJobFailed, maxOutageDeferrals } from "./jobQueue";
import type { JobRecordDTO } from "./types";
import { DependencyFailureError } from "../services/dependencyFallbackPolicy";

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
function logJob(event: "job.completed" | "job.failed" | "job.deferred" | "job.lease_lost", job: JobRecordDTO): void {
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
    return reportFailure(job, workerId, `No handler registered for job type: ${job.type}`);
  }

  try {
    await handler(job);
  } catch (err: any) {
    if (isOutage(err) && (job.outageDeferrals ?? 0) < maxOutageDeferrals()) {
      logJob("job.deferred", job);
      return guardLease(job, () =>
        deferJob(job.id, workerId, `${err.dependency} ${err.failureMode}`, { deferrals: job.outageDeferrals ?? 0 })
      );
    }
    logJob("job.failed", job);
    return reportFailure(job, workerId, err?.message ?? String(err));
  }
  // Lease recovered and handed to another worker: that worker now owns the result.
  if ((await markJobCompleted(job.id, workerId)) === false) {
    logJob("job.lease_lost", job);
    return null;
  }
  logJob("job.completed", job);
  return job;
}

/**
 * A dependency outage is not the job's fault (#1329): defer instead of
 * spending an attempt. Auth failures and bad data still count, since waiting
 * will not fix them.
 */
const OUTAGE_MODES = new Set(["timeout", "connection_refused", "rate_limited", "unavailable"]);
function isOutage(err: unknown): err is DependencyFailureError {
  return err instanceof DependencyFailureError && OUTAGE_MODES.has(err.failureMode);
}

function reportFailure(job: JobRecordDTO, workerId: string, message: string) {
  return guardLease(job, () => markJobFailed(job.id, message, { workerId }));
}

async function guardLease(job: JobRecordDTO, report: () => Promise<JobRecordDTO>): Promise<JobRecordDTO | null> {
  try {
    return await report();
  } catch (err: any) {
    if (err?.code !== "job_lease_lost") throw err;
    logJob("job.lease_lost", job);
    return null;
  }
}

export const MAX_WORKER_CONCURRENCY = 32;

/** Clamp to 1..MAX_WORKER_CONCURRENCY. Missing or invalid values mean 1. */
export function resolveConcurrency(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return 1;
  return Math.min(parsed, MAX_WORKER_CONCURRENCY);
}

export function startWorker(
  options: { pollIntervalMs?: number; workerId?: string; concurrency?: number } = {}
): { stop: () => void } {
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const workerId = options.workerId ?? `worker-${process.pid}-${Date.now()}`;
  const concurrency = resolveConcurrency(options.concurrency ?? process.env.WORKER_CONCURRENCY);
  const timers: NodeJS.Timeout[] = [];
  let stopped = false;

  // Each slot claims its next job only after the previous one settles, so no
  // more than `concurrency` jobs are ever in flight. The rest stay pending in
  // the database, where enqueue backpressure counts them.
  async function loop(slot: number) {
    if (stopped) return;
    try {
      const job = await processOne(workerId);
      // If we processed a job, poll immediately for next; else wait
      if (job) {
        setImmediate(loop, slot);
        return;
      }
    } catch (err) {
      console.error("[worker] loop error:", err);
    }
    if (!stopped) {
      timers[slot] = setTimeout(loop, pollIntervalMs, slot);
    }
  }

  console.log(`[worker] started — pollInterval=${pollIntervalMs}ms concurrency=${concurrency} id=${workerId} handlers=${Object.keys(HANDLERS).join(",")}`);
  for (let slot = 0; slot < concurrency; slot += 1) loop(slot);

  return {
    stop: () => {
      stopped = true;
      timers.forEach((timer) => clearTimeout(timer));
      console.log("[worker] stopped");
    },
  };
}
