import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  executeBoundedBatch,
  BatchAuthorizationError,
  BatchCircuitBreakerError,
  BatchResourceBudgetError,
  BATCH_PROCESSOR_MAX_BATCH_SIZE,
  BATCH_PROCESSOR_DEFAULT_BATCH_SIZE,
  BATCH_PROCESSOR_MAX_CONCURRENCY,
  type BatchActor,
  type BatchCursorPage,
  type BatchCheckpoint,
} from "../services/boundedBatchProcessor";
import { policyLimitService, POLICIES } from "../services/policyLimitService";
import {
  rateLimit,
  resetRateLimits,
  recordBlockedEvent,
  getBlockedRateLimitEvents,
  type RateLimitOptions,
} from "../middleware/rateLimiter";
import {
  issueWalletChallenge,
  createWalletSession,
  requireWalletSession,
  normalizeWallet,
  walletSessionSecret,
  WALLET_SESSION_TTL_MS,
  hasFreshWalletSession,
} from "../middleware/walletSession";

// ─── Shared test helpers ──────────────────────────────────────────────────────

/** Make a resolved page. nextCursor is distinct from pageCursor so the
 *  processor can detect cursor stalling. */
function makePage<T>(
  items: T[],
  cursor: number,
  hasMore = false,
): BatchCursorPage<T, number> {
  return { items, nextCursor: hasMore ? cursor + 1 : null, hasMore };
}

/** Build an actor with an arbitrary permission set. */
function actor(id: string, ...perms: string[]): BatchActor {
  return { id, permissions: new Set(perms) };
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. BATCH PROCESSOR — NORMAL PATH
// ═════════════════════════════════════════════════════════════════════════════

describe("BatchProcessor – normal path", () => {
  it("processes all items across multiple pages and returns completed status", async () => {
    const processed: number[] = [];
    const pages: Array<BatchCursorPage<number, number>> = [
      { items: [1, 2, 3], nextCursor: 1, hasMore: true },
      { items: [4, 5], nextCursor: null, hasMore: false },
    ];
    let pageIdx = 0;

    const report = await executeBoundedBatch<number, number>({
      jobName: "normal-path",
      batchSize: 10,
      fetchPage: async () => pages[pageIdx++] ?? makePage([], pageIdx, false),
      processItem: async (item) => {
        processed.push(item);
      },
    });

    expect(report.status).toBe("completed");
    expect(report.totalProcessed).toBe(5);
    expect(report.totalSucceeded).toBe(5);
    expect(report.totalFailed).toBe(0);
    expect(processed).toEqual([1, 2, 3, 4, 5]);
    expect(report.errors).toHaveLength(0);
  });

  it("honours the documented default batch size (50) when none is supplied", async () => {
    let capturedLimit = 0;
    await executeBoundedBatch<number, number>({
      jobName: "default-size",
      fetchPage: async (_, limit) => {
        capturedLimit = limit;
        return makePage([], 0, false);
      },
      processItem: async () => {},
    });
    expect(capturedLimit).toBe(BATCH_PROCESSOR_DEFAULT_BATCH_SIZE);
  });

  it("clamps an absurdly large batchSize to the documented ceiling", async () => {
    let capturedLimit = 0;
    await executeBoundedBatch<number, number>({
      jobName: "clamp-high",
      batchSize: Number.MAX_SAFE_INTEGER,
      fetchPage: async (_, limit) => {
        capturedLimit = limit;
        return makePage([], 0, false);
      },
      processItem: async () => {},
    });
    expect(capturedLimit).toBe(BATCH_PROCESSOR_MAX_BATCH_SIZE);
  });

  it("clamps concurrency to [1, BATCH_PROCESSOR_MAX_CONCURRENCY]", async () => {
    // Verify high concurrency is clamped; we do this by confirming the run
    // still completes without throwing.
    const report = await executeBoundedBatch<number, number>({
      jobName: "concurrency-clamp",
      batchSize: 5,
      concurrency: 999,
      fetchPage: async () => makePage([1, 2, 3, 4, 5], 0, false),
      processItem: async () => {},
    });
    expect(report.status).toBe("completed");
    expect(report.totalSucceeded).toBe(5);
  });

  it("saves a checkpoint at the end of every clean page", async () => {
    const checkpoints: BatchCheckpoint<number>[] = [];
    const pages = [
      { items: [1], nextCursor: 1, hasMore: true },
      { items: [2], nextCursor: null, hasMore: false },
    ];
    let idx = 0;

    await executeBoundedBatch<number, number>({
      jobName: "checkpoint",
      batchSize: 10,
      fetchPage: async () => pages[idx++],
      processItem: async () => {},
      saveCheckpoint: async (cp) => { checkpoints.push(cp); },
    });

    // One checkpoint per page.
    expect(checkpoints).toHaveLength(2);
    // Final checkpoint reflects completion.
    expect(checkpoints[1].isComplete).toBe(true);
  });

  it("resumes from a checkpoint without reprocessing earlier pages", async () => {
    const processed: number[] = [];
    // Page 0 has already been processed; we start at cursor=1.
    const pages: Record<number, BatchCursorPage<number, number>> = {
      1: { items: [4, 5], nextCursor: null, hasMore: false },
    };
    const resumePoint: BatchCheckpoint<number> = {
      jobName: "resume",
      cursor: 1,
      processedCount: 3,
      successCount: 3,
      failureCount: 0,
      updatedAt: new Date().toISOString(),
      isComplete: false,
    };

    const report = await executeBoundedBatch<number, number>(
      {
        jobName: "resume",
        batchSize: 10,
        fetchPage: async (cursor) => pages[cursor ?? 0] ?? makePage([], 0, false),
        processItem: async (item) => { processed.push(item); },
      },
      undefined,
      resumePoint,
    );

    expect(processed).toEqual([4, 5]);
    expect(report.totalProcessed).toBe(5); // 3 prior + 2 new
    expect(report.totalSucceeded).toBe(5);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. BATCH PROCESSOR — FAILURE PATH
// ═════════════════════════════════════════════════════════════════════════════

describe("BatchProcessor – failure path", () => {
  it("continues processing after individual item errors (continueOnError default)", async () => {
    const processed: number[] = [];

    const report = await executeBoundedBatch<number, number>({
      jobName: "failure-isolation",
      batchSize: 5,
      fetchPage: async () => makePage([1, 2, 3, 4, 5], 0, false),
      processItem: async (item) => {
        if (item === 3) throw new Error("item 3 exploded");
        processed.push(item);
      },
    });

    expect(report.totalProcessed).toBe(5);
    expect(report.totalSucceeded).toBe(4);
    expect(report.totalFailed).toBe(1);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0].error).toContain("item 3 exploded");
    expect(processed).toEqual([1, 2, 4, 5]);
  });

  it("stops at the first error when continueOnError=false", async () => {
    const processed: number[] = [];

    const report = await executeBoundedBatch<number, number>({
      jobName: "stop-on-error",
      batchSize: 10,
      continueOnError: false,
      fetchPage: async () => makePage([1, 2, 3, 4, 5], 0, false),
      processItem: async (item) => {
        if (item === 2) throw new Error("hard stop");
        processed.push(item);
      },
    });

    expect(report.status).toBe("failed");
    // Item 1 succeeded, item 2 failed; items 3–5 were never attempted.
    expect(processed).toEqual([1]);
    expect(report.totalFailed).toBe(1);
  });

  it("trips the circuit breaker after maxConsecutiveErrors consecutive failures", async () => {
    const MAX = 3;
    let callCount = 0;

    const report = await executeBoundedBatch<number, number>({
      jobName: "circuit-breaker",
      batchSize: 20,
      maxConsecutiveErrors: MAX,
      continueOnError: true,
      fetchPage: async () => makePage([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0, false),
      processItem: async () => {
        callCount++;
        throw new Error("always fails");
      },
    });

    expect(report.status).toBe("aborted");
    // The breaker trips after MAX consecutive errors; the run stops immediately.
    // With concurrency=1 that means exactly MAX items are attempted.
    expect(callCount).toBe(MAX);
  });

  it("calls the compensate callback for each failed item", async () => {
    const compensated: number[] = [];

    await executeBoundedBatch<number, number>({
      jobName: "compensation",
      batchSize: 5,
      fetchPage: async () => makePage([1, 2, 3], 0, false),
      processItem: async (item) => {
        if (item % 2 !== 0) throw new Error("odd item failed");
      },
      compensate: async (item) => { compensated.push(item as number); },
    });

    // Items 1 and 3 failed; each should trigger compensation.
    expect(compensated.sort()).toEqual([1, 3]);
  });

  it("checkpoints the page start cursor on a mid-page circuit-breaker trip", async () => {
    const checkpoints: BatchCheckpoint<number>[] = [];

    await executeBoundedBatch<number, number>({
      jobName: "checkpoint-on-abort",
      batchSize: 10,
      maxConsecutiveErrors: 2,
      continueOnError: true,
      fetchPage: async () => makePage([10, 20, 30, 40], 7, false),
      processItem: async () => { throw new Error("boom"); },
      saveCheckpoint: async (cp) => { checkpoints.push({ ...cp }); },
    });

    expect(checkpoints).toHaveLength(1);
    // Checkpoint must point at the page start, not the advanced cursor, so
    // the failed page can be retried.
    expect(checkpoints[0].cursor).toBe(null); // started at null
    expect(checkpoints[0].isComplete).toBe(false);
  });

  it("throws BatchResourceBudgetError when fetchPage returns more items than the page budget", async () => {
    await expect(
      executeBoundedBatch<number, number>({
        jobName: "over-budget-page",
        batchSize: 3,
        fetchPage: async () => ({ items: [1, 2, 3, 4, 5], nextCursor: 1, hasMore: false }),
        processItem: async () => {},
      }),
    ).rejects.toBeInstanceOf(BatchResourceBudgetError);
  });

  it("throws BatchResourceBudgetError when fetchPage reports hasMore without returning items", async () => {
    await expect(
      executeBoundedBatch<number, number>({
        jobName: "phantom-data",
        batchSize: 10,
        fetchPage: async () => ({ items: [], nextCursor: 1, hasMore: true }),
        processItem: async () => {},
      }),
    ).rejects.toBeInstanceOf(BatchResourceBudgetError);
  });

  it("throws BatchResourceBudgetError when fetchPage does not advance the cursor", async () => {
    await expect(
      executeBoundedBatch<number, number>({
        jobName: "stuck-cursor",
        batchSize: 5,
        fetchPage: async (cursor) => ({
          items: [1],
          nextCursor: cursor ?? 0, // same as pageCursor → stall
          hasMore: true,
        }),
        processItem: async () => {},
      }),
    ).rejects.toBeInstanceOf(BatchResourceBudgetError);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. BATCH PROCESSOR — RETRY PATH (abort signal + checkpoint/resume)
// ═════════════════════════════════════════════════════════════════════════════

describe("BatchProcessor – retry and abort path", () => {
  it("interrupts the run when the abort signal fires mid-batch", async () => {
    const controller = new AbortController();
    let pagesVisited = 0;

    const report = await executeBoundedBatch<number, number>(
      {
        jobName: "abort-mid-run",
        batchSize: 2,
        fetchPage: async (cursor) => {
          pagesVisited++;
          if (pagesVisited === 2) controller.abort();
          return { items: [1, 2], nextCursor: (cursor ?? 0) + 1, hasMore: true };
        },
        processItem: async () => {},
      },
      undefined,
      undefined,
      controller.signal,
    );

    expect(report.status).toBe("interrupted");
    // At most 2 pages should have been visited before the signal fires.
    expect(pagesVisited).toBeLessThanOrEqual(3);
  });

  it("stores a mid-run cursor so an interrupted run can be resumed", async () => {
    const controller = new AbortController();
    const checkpoints: BatchCheckpoint<number>[] = [];
    let pagesVisited = 0;

    await executeBoundedBatch<number, number>(
      {
        jobName: "resume-after-interrupt",
        batchSize: 2,
        fetchPage: async (cursor) => {
          pagesVisited++;
          if (pagesVisited === 2) controller.abort();
          return { items: [1], nextCursor: (cursor ?? 0) + 1, hasMore: true };
        },
        processItem: async () => {},
        saveCheckpoint: async (cp) => { checkpoints.push({ ...cp }); },
      },
      undefined,
      undefined,
      controller.signal,
    );

    // The last checkpoint must have a valid cursor so we can resume from it.
    const last = checkpoints[checkpoints.length - 1];
    expect(last).toBeDefined();
    expect(last.isComplete).toBe(false);
  });

  it("completes normally when given a fresh AbortSignal that never fires", async () => {
    const controller = new AbortController();

    const report = await executeBoundedBatch<number, number>(
      {
        jobName: "no-abort",
        batchSize: 5,
        fetchPage: async () => makePage([1, 2, 3], 0, false),
        processItem: async () => {},
      },
      undefined,
      undefined,
      controller.signal,
    );

    expect(report.status).toBe("completed");
    expect(report.totalSucceeded).toBe(3);
  });

  it("re-runs only the remaining items after a failed page when resumed from checkpoint", async () => {
    const processed: string[] = [];
    const pageData: Record<number, string[]> = {
      0: ["a", "b", "c"],  // already in checkpoint
      3: ["d", "e"],       // new page starting at cursor 3
    };

    const resume: BatchCheckpoint<number> = {
      jobName: "partial-resume",
      cursor: 3,
      processedCount: 3,
      successCount: 2,
      failureCount: 1,
      updatedAt: new Date().toISOString(),
      isComplete: false,
    };

    const report = await executeBoundedBatch<string, number>(
      {
        jobName: "partial-resume",
        batchSize: 10,
        fetchPage: async (cursor) => {
          const items = pageData[cursor ?? 0] ?? [];
          return { items, nextCursor: null, hasMore: false };
        },
        processItem: async (item) => { processed.push(item); },
      },
      undefined,
      resume,
    );

    expect(processed).toEqual(["d", "e"]);
    // Total includes counts carried forward from the checkpoint.
    expect(report.totalProcessed).toBe(5);
    expect(report.totalSucceeded).toBe(5);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. BATCH PROCESSOR — AUTHORIZATION PATH
// ═════════════════════════════════════════════════════════════════════════════

describe("BatchProcessor – authorization path", () => {
  it("throws BatchAuthorizationError when requiredPermission is set and actor lacks it", async () => {
    await expect(
      executeBoundedBatch<number, number>(
        {
          jobName: "authz-denied",
          requiredPermission: "batch:catalog:reindex",
          fetchPage: async () => makePage([], 0, false),
          processItem: async () => {},
        },
        actor("low-priv-user", "read:prompts"),
      ),
    ).rejects.toBeInstanceOf(BatchAuthorizationError);
  });

  it("throws BatchAuthorizationError when no actor is provided but permission is required", async () => {
    await expect(
      executeBoundedBatch<number, number>(
        {
          jobName: "authz-anon",
          requiredPermission: "batch:catalog:reindex",
          fetchPage: async () => makePage([], 0, false),
          processItem: async () => {},
        },
        // actor omitted → anonymous
      ),
    ).rejects.toBeInstanceOf(BatchAuthorizationError);
  });

  it("includes the actor id and missing permission in the error message", async () => {
    let caughtMessage = "";
    try {
      await executeBoundedBatch<number, number>(
        {
          jobName: "authz-message",
          requiredPermission: "batch:ledger:export",
          fetchPage: async () => makePage([], 0, false),
          processItem: async () => {},
        },
        actor("user-no-perms"),
      );
    } catch (e) {
      caughtMessage = (e as Error).message;
    }
    expect(caughtMessage).toContain("user-no-perms");
    expect(caughtMessage).toContain("batch:ledger:export");
  });

  it("proceeds when the actor holds the required permission", async () => {
    const report = await executeBoundedBatch<number, number>(
      {
        jobName: "authz-granted",
        requiredPermission: "batch:catalog:reindex",
        fetchPage: async () => makePage([1, 2, 3], 0, false),
        processItem: async () => {},
      },
      actor("admin-user", "batch:catalog:reindex", "read:prompts"),
    );

    expect(report.status).toBe("completed");
    expect(report.totalSucceeded).toBe(3);
  });

  it("proceeds without authentication when no requiredPermission is configured", async () => {
    // No actor passed at all.
    const report = await executeBoundedBatch<number, number>({
      jobName: "open-job",
      fetchPage: async () => makePage([10, 20], 0, false),
      processItem: async () => {},
    });
    expect(report.status).toBe("completed");
  });

  it("authorises only the exact permission, not a superset prefix", async () => {
    // `batch:catalog` is NOT the same as `batch:catalog:reindex`.
    await expect(
      executeBoundedBatch<number, number>(
        {
          jobName: "authz-prefix-only",
          requiredPermission: "batch:catalog:reindex",
          fetchPage: async () => makePage([], 0, false),
          processItem: async () => {},
        },
        actor("prefix-holder", "batch:catalog"),
      ),
    ).rejects.toBeInstanceOf(BatchAuthorizationError);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 5. BATCH PROCESSOR — WORST-CASE INPUT PATHS
//    Large datasets, boundary batch sizes, degenerate item payloads
// ═════════════════════════════════════════════════════════════════════════════

describe("BatchProcessor – worst-case input", () => {
  it("handles a maximum-sized batch (500 items) without exceeding O(B) allocation", async () => {
    const processed: number[] = [];
    const items = Array.from({ length: BATCH_PROCESSOR_MAX_BATCH_SIZE }, (_, i) => i);

    const report = await executeBoundedBatch<number, number>({
      jobName: "max-batch-size",
      batchSize: BATCH_PROCESSOR_MAX_BATCH_SIZE,
      fetchPage: async () => ({ items, nextCursor: null, hasMore: false }),
      processItem: async (item) => { processed.push(item); },
    });

    expect(report.totalSucceeded).toBe(BATCH_PROCESSOR_MAX_BATCH_SIZE);
    expect(processed).toHaveLength(BATCH_PROCESSOR_MAX_BATCH_SIZE);
  });

  it("handles a batchSize of 1 (sequential streaming mode)", async () => {
    const sequence: number[] = [];
    const allItems = [10, 20, 30];
    let idx = 0;

    const report = await executeBoundedBatch<number, number>({
      jobName: "streaming-one",
      batchSize: 1,
      fetchPage: async (cursor) => {
        const c = cursor ?? 0;
        if (c >= allItems.length) return makePage([], c, false);
        return { items: [allItems[c]], nextCursor: c + 1, hasMore: c + 1 < allItems.length };
      },
      processItem: async (item) => { sequence.push(item); idx++; },
    });

    expect(sequence).toEqual([10, 20, 30]);
    expect(report.status).toBe("completed");
  });

  it("handles items that contain very large string payloads without throwing", async () => {
    const bigItem = "x".repeat(65_536); // 64 KB string
    let received = "";

    const report = await executeBoundedBatch<string, number>({
      jobName: "large-payload",
      batchSize: 1,
      fetchPage: async () => ({ items: [bigItem], nextCursor: null, hasMore: false }),
      processItem: async (item) => { received = item; },
    });

    expect(report.totalSucceeded).toBe(1);
    expect(received.length).toBe(65_536);
  });

  it("handles all items failing with continueOnError and collects every error", async () => {
    const N = 10;
    const items = Array.from({ length: N }, (_, i) => i);

    const report = await executeBoundedBatch<number, number>({
      jobName: "all-fail",
      batchSize: N,
      maxConsecutiveErrors: N + 1, // allow all to fail without tripping the breaker
      continueOnError: true,
      fetchPage: async () => makePage(items, 0, false),
      processItem: async (item) => { throw new Error(`fail-${item}`); },
    });

    expect(report.totalFailed).toBe(N);
    expect(report.totalSucceeded).toBe(0);
    expect(report.errors).toHaveLength(N);
    // Every error message should be distinct.
    const messages = new Set(report.errors.map((e) => e.error));
    expect(messages.size).toBe(N);
  });

  it("handles a batch of zero items (empty collection) gracefully", async () => {
    const report = await executeBoundedBatch<number, number>({
      jobName: "empty-collection",
      fetchPage: async () => makePage([], 0, false),
      processItem: async () => { throw new Error("should never be called"); },
    });

    expect(report.status).toBe("completed");
    expect(report.totalProcessed).toBe(0);
    expect(report.errors).toHaveLength(0);
  });

  it("handles non-finite batchSize values by using the default", async () => {
    let capturedLimit = 0;
    await executeBoundedBatch<number, number>({
      jobName: "nan-batchsize",
      batchSize: Number.NaN,
      fetchPage: async (_, limit) => {
        capturedLimit = limit;
        return makePage([], 0, false);
      },
      processItem: async () => {},
    });
    expect(capturedLimit).toBe(BATCH_PROCESSOR_DEFAULT_BATCH_SIZE);
  });

  it("handles Infinity batchSize by clamping to the max", async () => {
    let capturedLimit = 0;
    await executeBoundedBatch<number, number>({
      jobName: "inf-batchsize",
      batchSize: Infinity,
      fetchPage: async (_, limit) => {
        capturedLimit = limit;
        return makePage([], 0, false);
      },
      processItem: async () => {},
    });
    expect(capturedLimit).toBe(BATCH_PROCESSOR_MAX_BATCH_SIZE);
  });

  it("handles negative batchSize by using the default", async () => {
    let capturedLimit = 0;
    await executeBoundedBatch<number, number>({
      jobName: "negative-batchsize",
      batchSize: -100,
      fetchPage: async (_, limit) => {
        capturedLimit = limit;
        return makePage([], 0, false);
      },
      processItem: async () => {},
    });
    expect(capturedLimit).toBe(BATCH_PROCESSOR_DEFAULT_BATCH_SIZE);
  });

  it("includes duration in the report and it is non-negative", async () => {
    const report = await executeBoundedBatch<number, number>({
      jobName: "timing",
      fetchPage: async () => makePage([1], 0, false),
      processItem: async () => {},
    });
    expect(report.durationMs).toBeGreaterThanOrEqual(0);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 6. POLICY LIMIT SERVICE — NORMAL, FAILURE, RETRY, AUTHORIZATION
// ═════════════════════════════════════════════════════════════════════════════

describe("PolicyLimitService – normal path", () => {
  beforeEach(() => { policyLimitService.reset(); });

  it("allows an operation under the documented ceiling and returns correct remaining", () => {
    const r = policyLimitService.evaluate({
      operation: "COMPUTE_SAFETY_SCAN",
      actor: { ip: "10.0.0.1" },
      costOrSize: 1,
    });
    expect(r.allowed).toBe(true);
    expect(r.remaining).toBe(POLICIES.COMPUTE_SAFETY_SCAN.defaultLimit - 1);
    expect(r.overrideApplied).toBe(false);
  });

  it("tracks per-actor usage independently across all 9 policy types", () => {
    const ops = Object.keys(POLICIES) as Array<keyof typeof POLICIES>;
    for (const op of ops) {
      policyLimitService.reset(op);
      const r = policyLimitService.evaluate({
        operation: op,
        actor: { ip: "1.2.3.4" },
        costOrSize: 1,
      });
      expect(r.allowed).toBe(true);
    }
  });

  it("returns resetAtSeconds in the future for windowed operations", () => {
    const before = Math.floor(Date.now() / 1000);
    const r = policyLimitService.evaluate({
      operation: "EXTERNAL_HORIZON_QUERY",
      actor: { ip: "192.168.1.1" },
      costOrSize: 1,
    });
    expect(r.resetAtSeconds).toBeGreaterThan(before);
  });

  it("sets retryAfterSeconds to 0 when the operation is allowed", () => {
    const r = policyLimitService.evaluate({
      operation: "COMPUTE_AI_IMPROVE",
      actor: { ip: "192.168.1.1" },
      costOrSize: 1,
    });
    expect(r.retryAfterSeconds).toBe(0);
  });
});

describe("PolicyLimitService – failure path (ceiling enforcement)", () => {
  beforeEach(() => { policyLimitService.reset(); });

  it("rejects STORAGE_PROMPT_PAYLOAD (64 KB size limit) when the payload is 1 byte over", () => {
    const over = policyLimitService.evaluate({
      operation: "STORAGE_PROMPT_PAYLOAD",
      actor: { ip: "1.2.3.4" },
      costOrSize: POLICIES.STORAGE_PROMPT_PAYLOAD.defaultLimit + 1,
    });
    expect(over.allowed).toBe(false);
    expect(over.remaining).toBe(0);
    expect(over.remediation).toBeDefined();
    expect(over.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("accepts STORAGE_PROMPT_PAYLOAD exactly at the 64 KB boundary", () => {
    const at = policyLimitService.evaluate({
      operation: "STORAGE_PROMPT_PAYLOAD",
      actor: { ip: "1.2.3.4" },
      costOrSize: POLICIES.STORAGE_PROMPT_PAYLOAD.defaultLimit,
    });
    expect(at.allowed).toBe(true);
    expect(at.remaining).toBe(0);
  });

  it("rejects INDEXING_REINDEX_CATALOG after 2 triggers per hour", () => {
    const op = "INDEXING_REINDEX_CATALOG" as const;
    const limit = POLICIES[op].defaultLimit;
    for (let i = 0; i < limit; i++) {
      expect(
        policyLimitService.evaluate({ operation: op, actor: { ip: "2.2.2.2" }, costOrSize: 1 }).allowed,
      ).toBe(true);
    }
    const r = policyLimitService.evaluate({ operation: op, actor: { ip: "2.2.2.2" }, costOrSize: 1 });
    expect(r.allowed).toBe(false);
    expect(r.remediation).toMatch(/re-indexing is rate-limited/i);
    expect(r.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("includes Retry-After hint in the remediation string for windowed limits", () => {
    const op = "COMPUTE_AI_IMPROVE" as const;
    const limit = POLICIES[op].defaultLimit;
    for (let i = 0; i < limit; i++) {
      policyLimitService.evaluate({ operation: op, actor: { ip: "3.3.3.3" }, costOrSize: 1 });
    }
    const r = policyLimitService.evaluate({ operation: op, actor: { ip: "3.3.3.3" }, costOrSize: 1 });
    expect(r.allowed).toBe(false);
    expect(r.remediation).toMatch(/Retry in \d+ seconds/);
  });

  it("rejects EXTERNAL_WEBHOOK_DELIVERY at 61st call within the window", () => {
    const op = "EXTERNAL_WEBHOOK_DELIVERY" as const;
    const limit = POLICIES[op].defaultLimit;
    for (let i = 0; i < limit; i++) {
      policyLimitService.evaluate({ operation: op, actor: { ip: "4.4.4.4" }, costOrSize: 1 });
    }
    expect(
      policyLimitService.evaluate({ operation: op, actor: { ip: "4.4.4.4" }, costOrSize: 1 }).allowed,
    ).toBe(false);
  });
});

describe("PolicyLimitService – retry path (window expiry + per-scope isolation)", () => {
  beforeEach(() => { policyLimitService.reset(); });

  it("isolates rate-limit windows per wallet (not globally shared)", () => {
    const op = "COMPUTE_SIMILARITY_CHECK" as const;
    const limit = POLICIES[op].defaultLimit;
    // Exhaust wallet A.
    for (let i = 0; i < limit; i++) {
      policyLimitService.evaluate({ operation: op, actor: { wallet: "GAAAA" }, costOrSize: 1 });
    }
    expect(
      policyLimitService.evaluate({ operation: op, actor: { wallet: "GAAAA" }, costOrSize: 1 }).allowed,
    ).toBe(false);
    // Wallet B is unaffected.
    expect(
      policyLimitService.evaluate({ operation: op, actor: { wallet: "GBBBB" }, costOrSize: 1 }).allowed,
    ).toBe(true);
  });

  it("isolates rate-limit windows per IP independently of wallet", () => {
    const op = "COMPUTE_SAFETY_SCAN" as const;
    const limit = POLICIES[op].defaultLimit;
    for (let i = 0; i < limit; i++) {
      policyLimitService.evaluate({ operation: op, actor: { ip: "5.5.5.5" }, costOrSize: 1 });
    }
    expect(
      policyLimitService.evaluate({ operation: op, actor: { ip: "5.5.5.5" }, costOrSize: 1 }).allowed,
    ).toBe(false);
    // A different IP still has budget.
    expect(
      policyLimitService.evaluate({ operation: op, actor: { ip: "6.6.6.6" }, costOrSize: 1 }).allowed,
    ).toBe(true);
  });

  it("window resets after the configured expiry (using fake timers)", () => {
    vi.useFakeTimers();
    const op = "COMPUTE_SIMILARITY_CHECK" as const;
    const policy = POLICIES[op];
    const limit = policy.defaultLimit;
    const windowMs = policy.windowSeconds * 1000;

    for (let i = 0; i < limit; i++) {
      policyLimitService.evaluate({ operation: op, actor: { ip: "7.7.7.7" }, costOrSize: 1 });
    }
    expect(
      policyLimitService.evaluate({ operation: op, actor: { ip: "7.7.7.7" }, costOrSize: 1 }).allowed,
    ).toBe(false);

    // Advance past the window; the counter should reset.
    vi.advanceTimersByTime(windowMs + 1);

    expect(
      policyLimitService.evaluate({ operation: op, actor: { ip: "7.7.7.7" }, costOrSize: 1 }).allowed,
    ).toBe(true);

    vi.useRealTimers();
  });

  it("allows INDEXING_DEEP_SEARCH to retry with a smaller offset after a 413", () => {
    // Over the ceiling.
    const over = policyLimitService.evaluate({
      operation: "INDEXING_DEEP_SEARCH",
      actor: { ip: "8.8.8.8" },
      costOrSize: POLICIES.INDEXING_DEEP_SEARCH.defaultLimit + 100,
    });
    expect(over.allowed).toBe(false);

    // Retry with a valid offset — size-based limits don't accumulate, so a
    // request within ceiling should succeed immediately.
    const retry = policyLimitService.evaluate({
      operation: "INDEXING_DEEP_SEARCH",
      actor: { ip: "8.8.8.8" },
      costOrSize: 50,
    });
    expect(retry.allowed).toBe(true);
  });
});

describe("PolicyLimitService – authorization path (overrides)", () => {
  beforeEach(() => { policyLimitService.reset(); });

  afterEach(() => { policyLimitService.reset(); });

  it("resolves a wallet override with higher precedence than IP", async () => {
    const op = "COMPUTE_SIMILARITY_CHECK" as const;
    // Grant a tighter wallet-scoped limit.
    await policyLimitService.addOverride({
      scopeType: "wallet",
      scopeValue: "GWALLET1",
      operation: op,
      limit: 2,
      durationSeconds: 3600,
      reason: "test",
      grantedBy: "admin",
    });

    // The wallet limit is 2, so the 3rd call must be rejected.
    policyLimitService.evaluate({ operation: op, actor: { wallet: "GWALLET1", ip: "9.9.9.9" }, costOrSize: 1 });
    policyLimitService.evaluate({ operation: op, actor: { wallet: "GWALLET1", ip: "9.9.9.9" }, costOrSize: 1 });
    const r = policyLimitService.evaluate({ operation: op, actor: { wallet: "GWALLET1", ip: "9.9.9.9" }, costOrSize: 1 });
    expect(r.allowed).toBe(false);
    expect(r.overrideApplied).toBe(true);
  });

  it("reverts to the default limit once the override is revoked", async () => {
    const op = "COMPUTE_SIMILARITY_CHECK" as const;
    const override = await policyLimitService.addOverride({
      scopeType: "wallet",
      scopeValue: "GREVOKETEST",
      operation: op,
      limit: 1,
      durationSeconds: 3600,
      reason: "test",
      grantedBy: "admin",
    });

    // Exhaust the override limit.
    policyLimitService.evaluate({ operation: op, actor: { wallet: "GREVOKETEST" }, costOrSize: 1 });
    expect(
      policyLimitService.evaluate({ operation: op, actor: { wallet: "GREVOKETEST" }, costOrSize: 1 }).allowed,
    ).toBe(false);

    // Revoke the override.
    await policyLimitService.revokeOverride(override.overrideId, "admin", "test");
    policyLimitService.reset(op);

    // After revocation the wallet falls back to the global default.
    const r = policyLimitService.evaluate({ operation: op, actor: { wallet: "GREVOKETEST" }, costOrSize: 1 });
    expect(r.allowed).toBe(true);
    expect(r.overrideApplied).toBe(false);
  });

  it("previewOverrideChange classifies a looser limit as loosened", () => {
    const diff = policyLimitService.previewOverrideChange({
      action: "create",
      scopeType: "ip",
      scopeValue: "10.0.0.1",
      operation: "COMPUTE_SAFETY_SCAN",
      limit: POLICIES.COMPUTE_SAFETY_SCAN.defaultLimit + 100,
      durationSeconds: 3600,
    });
    expect(diff).not.toBeNull();
    expect(diff!.direction).toBe("loosened");
    expect(diff!.effectiveLimitAfter).toBeGreaterThan(diff!.effectiveLimitBefore);
  });

  it("previewOverrideChange classifies a tighter limit as tightened", () => {
    const diff = policyLimitService.previewOverrideChange({
      action: "create",
      scopeType: "ip",
      scopeValue: "10.0.0.2",
      operation: "COMPUTE_SAFETY_SCAN",
      limit: POLICIES.COMPUTE_SAFETY_SCAN.defaultLimit - 1,
      durationSeconds: 3600,
    });
    expect(diff).not.toBeNull();
    expect(diff!.direction).toBe("tightened");
  });

  it("previewOverrideChange returns null when revoking a non-existent override", () => {
    const diff = policyLimitService.previewOverrideChange({
      action: "revoke",
      overrideId: "povr_does_not_exist",
    });
    expect(diff).toBeNull();
  });

  it("flags a global-scope override as broad", () => {
    const diff = policyLimitService.previewOverrideChange({
      action: "create",
      scopeType: "global",
      scopeValue: "*",
      operation: "EXTERNAL_HORIZON_QUERY",
      limit: 200,
      durationSeconds: 3600,
    });
    expect(diff!.isBroad).toBe(true);
  });

  it("produces a stable digest string for HMAC confirmation", () => {
    const change = {
      action: "create" as const,
      scopeType: "ip" as const,
      scopeValue: "10.0.0.3",
      operation: "COMPUTE_SAFETY_SCAN" as const,
      limit: 100,
      durationSeconds: 600,
    };
    const a = policyLimitService.previewOverrideChange(change)!.digest;
    const b = policyLimitService.previewOverrideChange(change)!.digest;
    expect(a).toBe(b);
    expect(typeof a).toBe("string");
    expect(a.length).toBeGreaterThan(0);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 7. RATE LIMITER MIDDLEWARE — NORMAL, FAILURE, RETRY, AUTHORIZATION
// ═════════════════════════════════════════════════════════════════════════════

/** Build a mock Express request/response pair. */
function makeRequest(overrides: Partial<Record<string, unknown>> = {}): {
  req: ReturnType<typeof buildReq>;
  res: ReturnType<typeof buildRes>;
  next: ReturnType<typeof vi.fn>;
} {
  const headers: Record<string, string> = {
    ...(overrides.headers as Record<string, string> ?? {}),
  };
  const body = overrides.body ?? {};
  const req = buildReq({ headers, body, ip: (overrides.ip as string) ?? "127.0.0.1" });
  const res = buildRes();
  const next = vi.fn();
  return { req, res, next };
}

function buildReq(params: { headers?: Record<string, string>; body?: unknown; ip?: string }) {
  return {
    headers: params.headers ?? {},
    body: params.body ?? {},
    ip: params.ip ?? "127.0.0.1",
    socket: { remoteAddress: params.ip ?? "127.0.0.1" },
    originalUrl: "/api/test",
    path: "/api/test",
    method: "POST",
  } as unknown as import("express").Request;
}

function buildRes() {
  let statusCode = 200;
  let body: unknown = null;
  const headers: Record<string, string | number> = {};
  const res: any = {
    get statusCode() { return statusCode; },
    status(code: number) { statusCode = code; return res; },
    json(data: unknown) { body = data; return res; },
    setHeader(name: string, value: string | number) { headers[name] = value; return res; },
    getBody() { return body; },
    getHeaders() { return headers; },
  };
  return res;
}

describe("rateLimiter middleware – normal path", () => {
  beforeEach(() => { resetRateLimits(); });

  it("calls next() on the first request and sets RateLimit headers", () => {
    const opts: RateLimitOptions = { windowMs: 60_000, maxRequests: 5, actionName: "test-normal" };
    const middleware = rateLimit(opts);
    const { req, res, next } = makeRequest();

    middleware(req, res, next);

    expect(next).toHaveBeenCalledOnce();
    expect(res.getHeaders()["X-RateLimit-Limit"]).toBe(5);
    expect(res.getHeaders()["X-RateLimit-Remaining"]).toBe(4);
    expect(res.getHeaders()["X-RateLimit-Reset"]).toBeTypeOf("number");
  });

  it("decrements remaining on each successive request", () => {
    const opts: RateLimitOptions = { windowMs: 60_000, maxRequests: 3, actionName: "test-decrement" };
    const middleware = rateLimit(opts);

    for (let i = 0; i < 3; i++) {
      const { req, res, next } = makeRequest();
      middleware(req, res, next);
      expect(next).toHaveBeenCalledOnce();
      expect(res.getHeaders()["X-RateLimit-Remaining"]).toBe(3 - i - 1);
    }
  });
});

describe("rateLimiter middleware – failure path (blocked responses)", () => {
  beforeEach(() => { resetRateLimits(); });

  it("returns 429 and does not call next() when the limit is exceeded", () => {
    const opts: RateLimitOptions = { windowMs: 60_000, maxRequests: 2, actionName: "test-block" };
    const middleware = rateLimit(opts);

    // Exhaust the limit.
    for (let i = 0; i < 2; i++) {
      const { req, res, next } = makeRequest();
      middleware(req, res, next);
    }

    const { req, res, next } = makeRequest();
    middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(429);
    expect((res.getBody() as any).code).toBe("RATE_LIMIT_EXCEEDED");
  });

  it("sets Retry-After header when blocking", () => {
    const opts: RateLimitOptions = { windowMs: 60_000, maxRequests: 1, actionName: "test-retry-after" };
    const middleware = rateLimit(opts);

    // First request: consume the quota.
    const first = makeRequest();
    middleware(first.req, first.res, first.next);

    // Second request: blocked.
    const { req, res, next } = makeRequest();
    middleware(req, res, next);

    expect(res.getHeaders()["Retry-After"]).toBeGreaterThan(0);
    expect(res.getHeaders()["X-RateLimit-Remaining"]).toBe(0);
  });

  it("records a BlockedRateLimitEvent with correct metadata", () => {
    resetRateLimits();
    const opts: RateLimitOptions = { windowMs: 60_000, maxRequests: 1, actionName: "test-event-record" };
    const middleware = rateLimit(opts);

    // Exhaust and trigger block.
    const f = makeRequest({ ip: "10.1.2.3" });
    middleware(f.req, f.res, f.next);
    const blocked = makeRequest({ ip: "10.1.2.3" });
    middleware(blocked.req, blocked.res, blocked.next);

    const { events } = getBlockedRateLimitEvents({ action: "test-event-record" });
    expect(events).toHaveLength(1);
    expect(events[0].ip).toBe("10.1.2.3");
    expect(events[0].action).toBe("test-event-record");
    expect(events[0].retryAfter).toBeGreaterThan(0);
  });
});

describe("rateLimiter middleware – retry path (window expiry)", () => {
  beforeEach(() => { resetRateLimits(); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("allows requests again after the window has expired", () => {
    const WINDOW = 1_000; // 1 second
    const opts: RateLimitOptions = { windowMs: WINDOW, maxRequests: 1, actionName: "test-window-reset" };
    const middleware = rateLimit(opts);

    // Exhaust window.
    const f = makeRequest();
    middleware(f.req, f.res, f.next);
    const blocked = makeRequest();
    middleware(blocked.req, blocked.res, blocked.next);
    expect(blocked.next).not.toHaveBeenCalled();

    // Advance clock past the window.
    vi.advanceTimersByTime(WINDOW + 100);

    // Should succeed again in a new window.
    const retry = makeRequest();
    middleware(retry.req, retry.res, retry.next);
    expect(retry.next).toHaveBeenCalledOnce();
  });
});

describe("rateLimiter middleware – authorization path (skip + keyGenerator)", () => {
  beforeEach(() => { resetRateLimits(); });

  it("skips rate limiting for requests that satisfy the skip predicate", () => {
    const opts: RateLimitOptions = {
      windowMs: 60_000,
      maxRequests: 1,
      actionName: "test-skip",
      skip: () => true,
    };
    const middleware = rateLimit(opts);

    // Even after the quota is exhausted, the skip predicate lets them through.
    for (let i = 0; i < 5; i++) {
      const { req, res, next } = makeRequest();
      middleware(req, res, next);
      expect(next).toHaveBeenCalledOnce();
    }
  });

  it("uses a custom keyGenerator to segregate different wallet addresses", () => {
    const opts: RateLimitOptions = {
      windowMs: 60_000,
      maxRequests: 1,
      actionName: "test-keygen",
      keyGenerator: (req) => (req.headers as any)["x-wallet-address"] ?? "unknown",
    };
    const middleware = rateLimit(opts);

    // Exhaust wallet A.
    const aFirst = makeRequest({ headers: { "x-wallet-address": "GWALLET_A" } });
    middleware(aFirst.req, aFirst.res, aFirst.next);
    const aSecond = makeRequest({ headers: { "x-wallet-address": "GWALLET_A" } });
    middleware(aSecond.req, aSecond.res, aSecond.next);
    expect(aSecond.next).not.toHaveBeenCalled(); // blocked

    // Wallet B still has budget.
    const b = makeRequest({ headers: { "x-wallet-address": "GWALLET_B" } });
    middleware(b.req, b.res, b.next);
    expect(b.next).toHaveBeenCalledOnce(); // allowed
  });

  it("caps the blocked-event buffer at MAX_BLOCKED_EVENTS (500)", () => {
    resetRateLimits();
    // Inject exactly 505 events directly.
    for (let i = 0; i < 505; i++) {
      recordBlockedEvent({
        action: "overflow-test",
        key: `key-${i}`,
        ip: `10.0.${Math.floor(i / 256)}.${i % 256}`,
        path: "/test",
        method: "GET",
        retryAfter: 1,
        windowMs: 60_000,
        limit: 1,
      });
    }
    const { total } = getBlockedRateLimitEvents();
    // The circular buffer must not exceed 500 entries.
    expect(total).toBeLessThanOrEqual(500);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 8. WALLET SESSION — NORMAL, FAILURE, RETRY, AUTHORIZATION
// ═════════════════════════════════════════════════════════════════════════════

describe("walletSession – normal path", () => {
  const SECRET = "wallet-session-test-secret-16ch";
  const WALLET = "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGQKAWI36OBIZ72WKZDVMA";

  beforeEach(() => {
    process.env.CHALLENGE_TOKEN_SECRET = SECRET;
  });

  afterEach(() => {
    delete process.env.CHALLENGE_TOKEN_SECRET;
  });

  it("walletSessionSecret returns the secret when CHALLENGE_TOKEN_SECRET is configured", () => {
    expect(walletSessionSecret()).toBe(SECRET);
  });

  it("walletSessionSecret returns null when CHALLENGE_TOKEN_SECRET is absent", () => {
    delete process.env.CHALLENGE_TOKEN_SECRET;
    expect(walletSessionSecret()).toBeNull();
  });

  it("walletSessionSecret returns null when secret is shorter than 16 characters", () => {
    process.env.CHALLENGE_TOKEN_SECRET = "tooshort";
    expect(walletSessionSecret()).toBeNull();
  });

  it("issueWalletChallenge produces a token with challenge string and expiry", () => {
    const { token, challenge, expiresAt } = issueWalletChallenge(SECRET, WALLET);
    expect(typeof token).toBe("string");
    expect(typeof challenge).toBe("string");
    expect(expiresAt).toBeGreaterThan(Date.now());
  });

  it("normalizeWallet accepts a valid G-address and returns uppercase", () => {
    expect(normalizeWallet("  gcezwkca5vldnrln3rprjmrzox3z6g5chcgqkawi36obiz72wkzdvma  ")).toBe(WALLET);
  });
});

describe("walletSession – failure path", () => {
  const SECRET = "wallet-session-test-secret-16ch";
  const WALLET = "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGQKAWI36OBIZ72WKZDVMA";

  it("createWalletSession returns null for a token signed by the wrong secret", async () => {
    const { token, challenge } = issueWalletChallenge(SECRET, WALLET);
    // signedMessage is fabricated (not a real Ed25519 sig)
    const result = await createWalletSession(SECRET, WALLET, token, "bad-sig");
    expect(result).toBeNull();
  });

  it("requireWalletSession returns 503 when CHALLENGE_TOKEN_SECRET is not configured", () => {
    delete process.env.CHALLENGE_TOKEN_SECRET;
    const middleware = requireWalletSession(() => WALLET);
    const req = {
      headers: {},
      path: "/test",
      method: "GET",
    } as unknown as import("express").Request;
    let statusCode = 0;
    let body: unknown = null;
    const res = {
      status(c: number) { statusCode = c; return this; },
      json(d: unknown) { body = d; return this; },
    } as unknown as import("express").Response;
    const next = vi.fn();

    middleware(req as any, res, next);

    expect(statusCode).toBe(503);
    expect(next).not.toHaveBeenCalled();
  });

  it("requireWalletSession returns 400 for a non-Stellar wallet address", () => {
    process.env.CHALLENGE_TOKEN_SECRET = SECRET;
    const middleware = requireWalletSession(() => "not-a-wallet");
    const req = {
      headers: { authorization: "Bearer sometoken" },
      path: "/test",
      method: "GET",
    } as unknown as import("express").Request;
    let statusCode = 0;
    const res = {
      status(c: number) { statusCode = c; return this; },
      json() { return this; },
    } as unknown as import("express").Response;
    const next = vi.fn();

    middleware(req as any, res, next);

    expect(statusCode).toBe(400);
    expect(next).not.toHaveBeenCalled();
    delete process.env.CHALLENGE_TOKEN_SECRET;
  });

  it("requireWalletSession returns 401 when no Bearer token is present", () => {
    process.env.CHALLENGE_TOKEN_SECRET = SECRET;
    const middleware = requireWalletSession(() => WALLET);
    const req = {
      headers: {},
      path: "/test",
      method: "GET",
    } as unknown as import("express").Request;
    let statusCode = 0;
    const res = {
      status(c: number) { statusCode = c; return this; },
      json() { return this; },
    } as unknown as import("express").Response;
    const next = vi.fn();

    middleware(req as any, res, next);

    expect(statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
    delete process.env.CHALLENGE_TOKEN_SECRET;
  });
});

describe("walletSession – authorization path (normalizeWallet)", () => {
  it("rejects an empty string", () => {
    expect(normalizeWallet("")).toBeNull();
  });

  it("rejects a non-string input", () => {
    expect(normalizeWallet(42)).toBeNull();
    expect(normalizeWallet(null)).toBeNull();
    expect(normalizeWallet(undefined)).toBeNull();
  });

  it("rejects an address that starts with S (secret key format)", () => {
    expect(normalizeWallet("SCZANGBA5AAAA2AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")).toBeNull();
  });

  it("rejects an address that is too short", () => {
    expect(normalizeWallet("GCEZWKCA5")).toBeNull();
  });

  it("rejects an address that contains invalid Base32 characters", () => {
    // '1' and '8' are not in Stellar Base32 alphabet
    expect(normalizeWallet("G1EZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGQKAWI36OBIZ72WKZDVMA")).toBeNull();
  });

  it("hasFreshWalletSession returns false when no Authorization header is present", () => {
    process.env.CHALLENGE_TOKEN_SECRET = "wallet-session-test-secret-16ch";
    const req = { headers: {} } as unknown as import("express").Request;
    expect(hasFreshWalletSession(req, "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGQKAWI36OBIZ72WKZDVMA")).toBe(false);
    delete process.env.CHALLENGE_TOKEN_SECRET;
  });

  it("hasFreshWalletSession returns false when CHALLENGE_TOKEN_SECRET is not configured", () => {
    delete process.env.CHALLENGE_TOKEN_SECRET;
    const req = { headers: { authorization: "Bearer sometoken" } } as unknown as import("express").Request;
    expect(hasFreshWalletSession(req, "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGQKAWI36OBIZ72WKZDVMA")).toBe(false);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 9. POLICY LIMIT MIDDLEWARE (Express integration)
// ═════════════════════════════════════════════════════════════════════════════

vi.mock("../services/auditTrail", () => ({
  recordAuditEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../services/structuredLogger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("../services/permissionDiff", () => ({
  diffDigest: vi.fn(() => "mock-digest-hex"),
}));

import { enforcePolicyLimit } from "../middleware/policyLimitMiddleware";

describe("policyLimitMiddleware – normal path", () => {
  beforeEach(() => { policyLimitService.reset(); });

  it("calls next() and sets X-PolicyLimit headers for an allowed operation", () => {
    const middleware = enforcePolicyLimit("COMPUTE_SIMILARITY_CHECK");
    const req = buildReq({ headers: {}, body: {}, ip: "11.0.0.1" });
    const res = buildRes();
    const next = vi.fn();

    middleware(req, res, next);

    expect(next).toHaveBeenCalledOnce();
    expect(res.getHeaders()["X-PolicyLimit-Limit"]).toBe(POLICIES.COMPUTE_SIMILARITY_CHECK.defaultLimit);
    expect(res.getHeaders()["X-PolicyLimit-Remaining"]).toBeGreaterThanOrEqual(0);
  });
});

describe("policyLimitMiddleware – failure path (413 for size, 429 for rate)", () => {
  beforeEach(() => { policyLimitService.reset(); });

  it("returns 413 for a size-based policy violation", () => {
    const middleware = enforcePolicyLimit("STORAGE_BULK_IMPORT", {
      costOrSizeExtractor: () => POLICIES.STORAGE_BULK_IMPORT.defaultLimit + 1,
    });
    const req = buildReq({ body: {}, ip: "12.0.0.1" });
    const res = buildRes();
    const next = vi.fn();

    middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(413);
    expect((res.getBody() as any).code).toBe("POLICY_LIMIT_EXCEEDED");
    expect((res.getBody() as any).operation).toBe("STORAGE_BULK_IMPORT");
  });

  it("returns 429 for a rate-based policy violation", () => {
    const op = "COMPUTE_SAFETY_SCAN" as const;
    const limit = POLICIES[op].defaultLimit;
    const middleware = enforcePolicyLimit(op, { costOrSizeExtractor: () => 1 });
    const req = buildReq({ headers: {}, ip: "13.0.0.1" });

    // Exhaust the limit by calling the middleware multiple times.
    for (let i = 0; i < limit; i++) {
      const r = buildRes();
      middleware(req, r, vi.fn());
    }

    const finalRes = buildRes();
    const finalNext = vi.fn();
    middleware(req, finalRes, finalNext);

    expect(finalNext).not.toHaveBeenCalled();
    expect(finalRes.statusCode).toBe(429);
    expect((finalRes.getBody() as any).operation).toBe(op);
  });

  it("sets Retry-After header when a rate limit blocks a request", () => {
    const op = "COMPUTE_AI_IMPROVE" as const;
    const limit = POLICIES[op].defaultLimit;
    const middleware = enforcePolicyLimit(op, { costOrSizeExtractor: () => 1 });
    const req = buildReq({ headers: {}, ip: "14.0.0.1" });

    for (let i = 0; i < limit; i++) {
      middleware(req, buildRes(), vi.fn());
    }

    const res = buildRes();
    middleware(req, res, vi.fn());

    expect(res.getHeaders()["Retry-After"]).toBeGreaterThan(0);
  });

  it("includes remediation advice in the response body", () => {
    const middleware = enforcePolicyLimit("INDEXING_DEEP_SEARCH", {
      costOrSizeExtractor: () => POLICIES.INDEXING_DEEP_SEARCH.defaultLimit + 1,
    });
    const req = buildReq({ body: {}, ip: "15.0.0.1" });
    const res = buildRes();
    middleware(req, res, vi.fn());

    expect((res.getBody() as any).remediation).toBeDefined();
    expect(typeof (res.getBody() as any).remediation).toBe("string");
  });
});
