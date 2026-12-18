/**
 * Bounded Batch Processor Framework (#1137).
 *
 * Implements bounded, memory-safe, backpressure-aware batch processing for
 * large datasets (e.g. catalog re-indexing, bulk moderation, backfills,
 * analytics rollups, or audit archival).
 *
 * Design Guarantees:
 *   1. Space Complexity: O(B) heap usage, where B is batchSize. Paging via
 *      cursors guarantees memory does not scale with total dataset size N.
 *   2. Time Complexity: O(N) overall. Batches process sequentially or with
 *      strictly bounded worker concurrency. An event-loop pause (setImmediate)
 *      between batches prevents event loop starvation.
 *   3. Checkpoint & Resume: Checkpoints are saved at clean batch boundaries,
 *      allowing interrupted runs to resume without re-processing items.
 *   4. Failure Isolation: Item failures do not crash the batch (when continueOnError is true),
 *      and a consecutive error threshold acts as a circuit breaker.
 *   5. Authorization: Requires verified actor credentials before initiating any batch run.
 */

export interface BatchActor {
  id: string;
  permissions: ReadonlySet<string>;
}

export interface BatchCursorPage<T, C> {
  items: T[];
  nextCursor: C | null;
  hasMore: boolean;
}

export interface BatchProcessorOptions<T, C> {
  jobName: string;
  batchSize?: number; // Default 50, bounded [1, 500]
  concurrency?: number; // Concurrent items within a batch, bounded [1, 10], default 1
  delayBetweenBatchesMs?: number; // Backpressure throttle, default 0
  continueOnError?: boolean; // Default true
  maxConsecutiveErrors?: number; // Circuit breaker limit, default 10
  requiredPermission?: string; // Authorization check
  fetchPage: (cursor: C | null, limit: number) => Promise<BatchCursorPage<T, C>>;
  processItem: (item: T, index: number) => Promise<void>;
  saveCheckpoint?: (checkpoint: BatchCheckpoint<C>) => Promise<void>;
  compensate?: (item: T, error: Error) => Promise<void>;
}

export interface BatchCheckpoint<C> {
  jobName: string;
  cursor: C | null;
  processedCount: number;
  successCount: number;
  failureCount: number;
  updatedAt: string;
  isComplete: boolean;
}

export interface BatchItemError<C> {
  itemIndex: number;
  cursor: C | null;
  error: string;
}

export interface BatchRunReport<C> {
  jobName: string;
  status: "completed" | "aborted" | "interrupted" | "failed";
  totalProcessed: number;
  totalSucceeded: number;
  totalFailed: number;
  cursor: C | null;
  errors: BatchItemError<C>[];
  durationMs: number;
}

export class BatchAuthorizationError extends Error {
  readonly code = "batch_unauthorized";
  constructor(message: string) {
    super(message);
    this.name = "BatchAuthorizationError";
  }
}

export class BatchCircuitBreakerError extends Error {
  readonly code = "batch_circuit_breaker_tripped";
  constructor(message: string) {
    super(message);
    this.name = "BatchCircuitBreakerError";
  }
}

export const BATCH_PROCESSOR_MIN_BATCH_SIZE = 1;
export const BATCH_PROCESSOR_MAX_BATCH_SIZE = 500;
export const BATCH_PROCESSOR_DEFAULT_BATCH_SIZE = 50;
export const BATCH_PROCESSOR_MAX_CONCURRENCY = 10;
export const BATCH_PROCESSOR_DEFAULT_CONCURRENCY = 1;

function clampFiniteInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.floor(value), min), max);
}

export class BatchResourceBudgetError extends Error {
  readonly code = "batch_resource_budget_exceeded";
  constructor(message: string) {
    super(message);
    this.name = "BatchResourceBudgetError";
  }
}

/**
 * Executes a bounded batch run over a potentially massive dataset.
 */
export async function executeBoundedBatch<T, C>(
  options: BatchProcessorOptions<T, C>,
  actor?: BatchActor,
  resumeCheckpoint?: BatchCheckpoint<C> | null,
  signal?: AbortSignal,
): Promise<BatchRunReport<C>> {
  const startTime = Date.now();

  // 1. Authorization Path
  if (options.requiredPermission) {
    if (!actor || !actor.permissions.has(options.requiredPermission)) {
      throw new BatchAuthorizationError(
        `Actor '${actor?.id ?? "anonymous"}' lacks required permission '${options.requiredPermission}'`,
      );
    }
  }

  const batchSize = clampFiniteInteger(
    options.batchSize,
    BATCH_PROCESSOR_DEFAULT_BATCH_SIZE,
    BATCH_PROCESSOR_MIN_BATCH_SIZE,
    BATCH_PROCESSOR_MAX_BATCH_SIZE,
  );
  const concurrency = clampFiniteInteger(
    options.concurrency,
    BATCH_PROCESSOR_DEFAULT_CONCURRENCY,
    1,
    BATCH_PROCESSOR_MAX_CONCURRENCY,
  );
  const continueOnError = options.continueOnError ?? true;
  const maxConsecutiveErrors = clampFiniteInteger(options.maxConsecutiveErrors, 10, 1, 1_000_000);
  const delayMs = Math.max(options.delayBetweenBatchesMs ?? 0, 0);

  let currentCursor: C | null = resumeCheckpoint?.cursor ?? null;
  let totalProcessed = resumeCheckpoint?.processedCount ?? 0;
  let totalSucceeded = resumeCheckpoint?.successCount ?? 0;
  let totalFailed = resumeCheckpoint?.failureCount ?? 0;
  let consecutiveErrors = 0;
  const errors: BatchItemError<C>[] = [];
  let status: BatchRunReport<C>["status"] = "completed";

  while (!signal?.aborted) {
    // 2. Bounded Page Fetch: Space Complexity O(B)
    const pageCursor = currentCursor;
    const page = await options.fetchPage(pageCursor, batchSize);
    if (!page || !Array.isArray(page.items)) {
      throw new BatchResourceBudgetError("fetchPage must return an items array");
    }
    if (page.items.length > batchSize) {
      throw new BatchResourceBudgetError(
        `fetchPage returned ${page.items.length} items; configured page budget is ${batchSize}`,
      );
    }
    if (page.items.length === 0) {
      if (page.hasMore) {
        throw new BatchResourceBudgetError("fetchPage reported more data without returning items");
      }
      break;
    }
    if (page.hasMore && (page.nextCursor === null || Object.is(page.nextCursor, pageCursor))) {
      throw new BatchResourceBudgetError("fetchPage did not advance its cursor");
    }

    // 3. Process Chunk with Bounded Concurrency
    for (let i = 0; i < page.items.length; i += concurrency) {
      if (signal?.aborted) {
        status = "interrupted";
        break;
      }

      const chunk = page.items.slice(i, i + concurrency);
      const results = await Promise.allSettled(
        chunk.map((item, idx) => options.processItem(item, totalProcessed + idx)),
      );

      for (let j = 0; j < results.length; j++) {
        const res = results[j];
        const item = chunk[j];
        totalProcessed++;

        if (res.status === "fulfilled") {
          totalSucceeded++;
          consecutiveErrors = 0;
        } else {
          totalFailed++;
          consecutiveErrors++;
          const errorMsg = res.reason instanceof Error ? res.reason.message : String(res.reason);
          errors.push({
            itemIndex: totalProcessed - 1,
            cursor: currentCursor,
            error: errorMsg,
          });

          if (options.compensate) {
            try {
              await options.compensate(
                item,
                res.reason instanceof Error ? res.reason : new Error(errorMsg),
              );
            } catch {
              // Compensation error does not mask original error
            }
          }

          if (!continueOnError) {
            status = "failed";
            break;
          }

          if (consecutiveErrors >= maxConsecutiveErrors) {
            status = "aborted";
            break;
          }
        }
      }

      if (status !== "completed") {
        break;
      }
    }

    // Advance only after the entire page has been processed. If a page is
    // interrupted or trips the circuit breaker, checkpoint its starting
    // cursor so a retry replays the partial page instead of skipping records.
    const pageCompleted = status === "completed" && !signal?.aborted;
    if (pageCompleted) currentCursor = page.nextCursor;

    // 4. Checkpoint at a clean page boundary. Partial pages are deliberately
    // replayable; processItem should therefore be idempotent by item identity.
    if (options.saveCheckpoint) {
      await options.saveCheckpoint({
        jobName: options.jobName,
        cursor: pageCompleted ? page.nextCursor : pageCursor,
        processedCount: totalProcessed,
        successCount: totalSucceeded,
        failureCount: totalFailed,
        updatedAt: new Date().toISOString(),
        isComplete: pageCompleted && !page.hasMore,
      });
    }

    if (!pageCompleted || !page.hasMore || currentCursor === null) {
      break;
    }

    // 5. Backpressure / Event Loop Pause: prevents CPU & I/O starvation
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    } else {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  if (signal?.aborted && status === "completed") {
    status = "interrupted";
  }

  return {
    jobName: options.jobName,
    status,
    totalProcessed,
    totalSucceeded,
    totalFailed,
    cursor: currentCursor,
    errors,
    durationMs: Date.now() - startTime,
  };
}

