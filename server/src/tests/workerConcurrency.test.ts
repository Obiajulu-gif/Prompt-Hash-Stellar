import { beforeEach, describe, expect, it, vi } from "vitest";

const queue = vi.hoisted(() => ({
  claimNextJob: vi.fn(),
  markJobCompleted: vi.fn(),
  markJobFailed: vi.fn(),
}));
const handler = vi.hoisted(() => vi.fn());

vi.mock("../jobs/jobQueue", () => queue);
vi.mock("../jobs/handlers/settlementPoll", () => ({ handleSettlementPoll: vi.fn() }));
vi.mock("../jobs/handlers/entitlementRepair", () => ({ handleEntitlementRepair: vi.fn() }));
vi.mock("../jobs/handlers/analyticsAggregate", () => ({ handleAnalyticsAggregate: vi.fn() }));
vi.mock("../jobs/handlers/exportCsv", () => ({ handleExportCsv: handler }));
vi.mock("../jobs/handlers/staleDisputeCleanup", () => ({ handleStaleDisputeCleanup: vi.fn() }));
vi.mock("../jobs/handlers/retentionCleanup", () => ({ handleRetentionCleanup: vi.fn() }));
vi.mock("../jobs/handlers/staleCacheRepair", () => ({ handleStaleCacheRepair: vi.fn() }));

import { MAX_WORKER_CONCURRENCY, resolveConcurrency, startWorker } from "../jobs/worker";

beforeEach(() => vi.clearAllMocks());

describe("worker concurrency", () => {
  it("clamps the configured value", () => {
    expect(resolveConcurrency(undefined)).toBe(1);
    expect(resolveConcurrency("0")).toBe(1);
    expect(resolveConcurrency("2.5")).toBe(1);
    expect(resolveConcurrency("4")).toBe(4);
    expect(resolveConcurrency(1000)).toBe(MAX_WORKER_CONCURRENCY);
  });

  it("never runs more jobs than the limit, and a failure frees its slot", async () => {
    const pending = ["a", "b", "c"].map((id) => ({ id, type: "export_csv" }));
    queue.claimNextJob.mockImplementation(async () => pending.shift() ?? null);
    const releases: Array<(err?: Error) => void> = [];
    handler.mockImplementation(
      () => new Promise<void>((resolve, reject) => releases.push((err) => (err ? reject(err) : resolve())))
    );

    const worker = startWorker({ concurrency: 2, pollIntervalMs: 5 });
    try {
      await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(handler).toHaveBeenCalledTimes(2);

      releases[0](new Error("boom"));
      await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(3));
      expect(queue.markJobFailed).toHaveBeenCalledWith("a", "boom", { workerId: expect.any(String) });
    } finally {
      worker.stop();
      releases.forEach((release) => release());
    }
  });
});
