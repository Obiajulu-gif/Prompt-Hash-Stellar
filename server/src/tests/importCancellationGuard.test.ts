import { describe, expect, it } from "vitest";
import { canCancelImport, runCancellableImport } from "../services/importCancellationGuard";

describe("importCancellationGuard (#1393)", () => {
  it("completes when not cancelled", async () => {
    const store: number[] = [];
    const res = await runCancellableImport({
      batches: [1, 2, 3],
      apply: async (b) => void store.push(b),
      rollback: async () => {},
    });
    expect(res).toMatchObject({ outcome: "completed", appliedBatches: 3 });
    expect(store).toEqual([1, 2, 3]);
  });

  it("rolls back newest-first when cancelled between batches", async () => {
    const controller = new AbortController();
    const undone: number[] = [];
    const res = await runCancellableImport({
      batches: [1, 2, 3],
      signal: controller.signal,
      apply: async (b) => {
        if (b === 2) controller.abort();
      },
      rollback: async (b) => void undone.push(b),
    });
    expect(res.outcome).toBe("cancelled");
    expect(undone).toEqual([2, 1]);
  });

  it("rolls back on failure and reports rollback errors", async () => {
    const res = await runCancellableImport({
      batches: [1, 2, 3],
      apply: async (b) => {
        if (b === 3) throw new Error("boom");
      },
      rollback: async (b) => {
        if (b === 2) throw new Error("undo failed");
      },
    });
    expect(res).toMatchObject({ outcome: "failed", error: "boom" });
    expect(res.rollbackErrors).toEqual([{ batch: 2, error: "undo failed" }]);
  });

  it("only the requester or an admin may cancel", () => {
    const job = { requestedBy: "u1" };
    expect(canCancelImport(job, { id: "u1", role: "user" })).toBe(true);
    expect(canCancelImport(job, { id: "x", role: "admin" })).toBe(true);
    expect(canCancelImport(job, { id: "u2", role: "user" })).toBe(false);
    expect(canCancelImport(job, null)).toBe(false);
  });
});
