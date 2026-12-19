import { describe, expect, it, vi } from "vitest";
import {
  executeBoundedBatch,
  BatchAuthorizationError,
  BatchResourceBudgetError,
  BATCH_PROCESSOR_MAX_BATCH_SIZE,
  BATCH_PROCESSOR_MAX_CONCURRENCY,
  type BatchActor,
  type BatchCheckpoint,
  type BatchCursorPage,
} from "../services/boundedBatchProcessor";

describe("Bounded Batch Processor for Large Datasets (Issue #1137)", () => {
  it("normal path: processes large dataset in bounded chunks with cursor pagination", async () => {
    // Generate simulated 250 items
    const allData = Array.from({ length: 250 }, (_, i) => ({ id: `rec_${i}`, val: i * 2 }));
    const processedIds: string[] = [];
    const checkpointRecords: BatchCheckpoint<number>[] = [];

    const actor: BatchActor = {
      id: "admin-batch",
      permissions: new Set(["batch:execute"]),
    };

    const report = await executeBoundedBatch<
      { id: string; val: number },
      number
    >(
      {
        jobName: "reindex_prompts",
        batchSize: 50,
        requiredPermission: "batch:execute",
        fetchPage: async (cursor: number | null, limit: number) => {
          const startIndex = cursor ?? 0;
          const items = allData.slice(startIndex, startIndex + limit);
          const nextIndex = startIndex + items.length;
          return {
            items,
            nextCursor: nextIndex < allData.length ? nextIndex : null,
            hasMore: nextIndex < allData.length,
          };
        },
        processItem: async (item) => {
          processedIds.push(item.id);
        },
        saveCheckpoint: async (ckpt) => {
          checkpointRecords.push(ckpt);
        },
      },
      actor,
    );

    expect(report.status).toBe("completed");
    expect(report.totalProcessed).toBe(250);
    expect(report.totalSucceeded).toBe(250);
    expect(report.totalFailed).toBe(0);
    expect(processedIds).toHaveLength(250);
    expect(checkpointRecords.length).toBe(5); // 250 / 50 = 5 checkpoints
    expect(checkpointRecords[checkpointRecords.length - 1].isComplete).toBe(true);
  });

  it("failure path: isolates individual item errors and continues processing remainder", async () => {
    const items = [
      { id: "1", fail: false },
      { id: "2", fail: true },
      { id: "3", fail: false },
    ];
    const successes: string[] = [];
    const compensated: string[] = [];

    const report = await executeBoundedBatch(
      {
        jobName: "partial_failure_job",
        batchSize: 10,
        fetchPage: async () => ({
          items,
          nextCursor: null,
          hasMore: false,
        }),
        processItem: async (item) => {
          if (item.fail) throw new Error(`Simulated processing error on ${item.id}`);
          successes.push(item.id);
        },
        compensate: async (item) => {
          compensated.push(item.id);
        },
      },
    );

    expect(report.status).toBe("completed");
    expect(report.totalProcessed).toBe(3);
    expect(report.totalSucceeded).toBe(2);
    expect(report.totalFailed).toBe(1);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0].error).toContain("Simulated processing error on 2");
    expect(successes).toEqual(["1", "3"]);
    expect(compensated).toEqual(["2"]);
  });

  it("circuit breaker: aborts execution when consecutive errors exceed threshold", async () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ id: `${i}`, fail: true }));
    let lastCheckpoint: BatchCheckpoint<string> | null = null;

    const report = await executeBoundedBatch(
      {
        jobName: "circuit_breaker_job",
        batchSize: 20,
        maxConsecutiveErrors: 3,
        fetchPage: async () => ({
          items,
          nextCursor: "chunk_2",
          hasMore: true,
        }),
        processItem: async () => {
          throw new Error("Repeated storage write failure");
        },
        saveCheckpoint: async (ckpt) => {
          lastCheckpoint = ckpt;
        },
      },
    );

    expect(report.status).toBe("aborted");
    expect(report.totalFailed).toBe(3);
    expect(lastCheckpoint).not.toBeNull();
    expect(lastCheckpoint!.failureCount).toBe(3);
  });

  it("retry path: resumes correctly from committed checkpoint cursor", async () => {
    const allItems = ["a", "b", "c", "d", "e", "f"];
    const processed: string[] = [];

    // Simulate resuming with an existing checkpoint at cursor = 3
    const resumeCheckpoint: BatchCheckpoint<number> = {
      jobName: "resume_job",
      cursor: 3,
      processedCount: 3,
      successCount: 3,
      failureCount: 0,
      updatedAt: new Date().toISOString(),
      isComplete: false,
    };

    const report = await executeBoundedBatch<string, number>(
      {
        jobName: "resume_job",
        batchSize: 2,
        fetchPage: async (cursor, limit) => {
          const start = cursor ?? 0;
          const slice = allItems.slice(start, start + limit);
          const next = start + slice.length;
          return {
            items: slice,
            nextCursor: next < allItems.length ? next : null,
            hasMore: next < allItems.length,
          };
        },
        processItem: async (item) => {
          processed.push(item);
        },
      },
      undefined,
      resumeCheckpoint,
    );

    expect(report.status).toBe("completed");
    expect(report.totalProcessed).toBe(6);
    expect(processed).toEqual(["d", "e", "f"]); // Started from index 3
  });

  it("authorization path: denies unauthorized actor before executing any batches", async () => {
    const fetchPageMock = vi.fn();
    const actor: BatchActor = {
      id: "untrusted_worker",
      permissions: new Set(["read:public"]),
    };

    await expect(
      executeBoundedBatch(
        {
          jobName: "protected_export",
          requiredPermission: "admin:export_all",
          fetchPage: fetchPageMock,
          processItem: async () => {},
        },
        actor,
      ),
    ).rejects.toBeInstanceOf(BatchAuthorizationError);

    expect(fetchPageMock).not.toHaveBeenCalled();
  });

  it("worst-case path: enforces maximum page size and concurrency over a large workload", async () => {
    const totalItems = BATCH_PROCESSOR_MAX_BATCH_SIZE * 3;
    const processed: number[] = [];
    const requestedLimits: number[] = [];
    const checkpoints: BatchCheckpoint<number>[] = [];
    let active = 0;
    let peakConcurrency = 0;

    const report = await executeBoundedBatch<number, number>({
      jobName: "worst_case_resource_budget",
      batchSize: Number.MAX_SAFE_INTEGER,
      concurrency: Number.MAX_SAFE_INTEGER,
      fetchPage: async (cursor, limit) => {
        requestedLimits.push(limit);
        const start = cursor ?? 0;
        const items = Array.from({ length: Math.min(limit, totalItems - start) }, (_, index) => start + index);
        const next = start + items.length;
        return { items, nextCursor: next < totalItems ? next : null, hasMore: next < totalItems };
      },
      processItem: async (item) => {
        active += 1;
        peakConcurrency = Math.max(peakConcurrency, active);
        await Promise.resolve();
        processed.push(item);
        active -= 1;
      },
      saveCheckpoint: async (checkpoint) => { checkpoints.push(checkpoint); },
    });

    expect(report.status).toBe("completed");
    expect(report.totalProcessed).toBe(totalItems);
    expect(processed).toHaveLength(totalItems);
    expect(new Set(processed).size).toBe(totalItems);
    expect(requestedLimits).toEqual([500, 500, 500]);
    expect(peakConcurrency).toBe(BATCH_PROCESSOR_MAX_CONCURRENCY);
    expect(peakConcurrency).toBeLessThanOrEqual(BATCH_PROCESSOR_MAX_CONCURRENCY);
    expect(checkpoints.map((checkpoint) => checkpoint.isComplete)).toEqual([false, false, true]);
  });

  it("keeps the checkpoint on the current page after a partial-page failure", async () => {
    const checkpoints: BatchCheckpoint<number | null>[] = [];
    const processed: number[] = [];
    const report = await executeBoundedBatch<number, number | null>({
      jobName: "partial_page_retry",
      batchSize: 4,
      concurrency: 1,
      continueOnError: false,
      fetchPage: async () => ({ items: [1, 2, 3, 4], nextCursor: 4, hasMore: true }),
      processItem: async (item) => {
        processed.push(item);
        if (item === 2) throw new Error("temporary write failure");
      },
      saveCheckpoint: async (checkpoint) => { checkpoints.push(checkpoint); },
    });

    expect(report.status).toBe("failed");
    expect(processed).toEqual([1, 2]);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0].cursor).toBeNull();
    expect(checkpoints[0].isComplete).toBe(false);
  });

  it("rejects an oversized page before any item side effects occur", async () => {
    const processItem = vi.fn();
    await expect(executeBoundedBatch({
      jobName: "oversized_page",
      batchSize: 2,
      fetchPage: async () => ({ items: [1, 2, 3], nextCursor: null, hasMore: false }),
      processItem,
    })).rejects.toBeInstanceOf(BatchResourceBudgetError);
    expect(processItem).not.toHaveBeenCalled();
  });

  it("normalizes non-finite resource settings to safe defaults", async () => {
    const limits: number[] = [];
    const report = await executeBoundedBatch({
      jobName: "invalid_resource_settings",
      batchSize: Number.NaN,
      concurrency: Number.POSITIVE_INFINITY,
      fetchPage: async (_cursor, limit) => {
        limits.push(limit);
        return { items: [1, 2], nextCursor: null, hasMore: false };
      },
      processItem: async () => {},
    });
    expect(report.status).toBe("completed");
    expect(limits).toEqual([50]);
  });
});

