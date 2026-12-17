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

import { processOne } from "../jobs/worker";

const job = { id: "j1", type: "export_csv", attempts: 1, correlationId: "req-42", payload: { version: 1 } };

beforeEach(() => {
  vi.clearAllMocks();
  queue.claimNextJob.mockResolvedValue(job);
});

describe("job correlation", () => {
  it.each([
    ["job.completed", () => handler.mockResolvedValue(undefined)],
    ["job.failed", () => handler.mockRejectedValue(new Error("secret wallet G123"))],
  ])("logs the request's correlation ID on %s", async (event, arrange) => {
    arrange();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await processOne("w1");

      const line = String(log.mock.calls.at(-1)?.[0]);
      expect(JSON.parse(line)).toMatchObject({ event, correlationId: "req-42", jobId: "j1", attempt: 2 });
      expect(line).not.toContain("G123");
    } finally {
      log.mockRestore();
    }
  });
});
