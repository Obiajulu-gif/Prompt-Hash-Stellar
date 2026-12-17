import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../middleware/adminAuth", () => ({
  requireAdminScope: (scope: string) => (req: any, res: any, next: any) => {
    const [sub, scopes = ""] = String(req.headers["x-test-admin"] ?? "").split("|");
    if (!scopes.split(",").includes(scope)) {
      res.status(401).json({ error: "Unauthorized: invalid or insufficient admin token." });
      return;
    }
    req.admin = { sub };
    next();
  },
}));

import JobRecord from "../models/JobRecord";
import { claimNextJob, enqueueJob } from "../jobs/jobQueue";
import { executeClaimedJob } from "../jobs/worker";
import { jobRouter } from "../routes/jobRoutes";
import { jsonCall, startHttpServer, type HttpTestServer } from "./helpers/httpApp";
import { resetRealMongo, setupRealMongo, teardownRealMongo } from "./helpers/realMongo";

let mongoUp = false;
let http: HttpTestServer | null = null;
const WRITER = { "x-test-admin": "ops-alice|jobs:write" };
const READER = { "x-test-admin": "ops-viewer|jobs:read" };

beforeAll(async () => {
  mongoUp = await setupRealMongo();
  if (mongoUp) await JobRecord.init();
  http = await startHttpServer((app) => app.use("/api/jobs", jobRouter));
}, 60_000);

afterAll(async () => {
  await http?.close();
  await teardownRealMongo();
}, 30_000);

beforeEach(async () => {
  if (mongoUp) await resetRealMongo();
});

describe("job cancellation and cleanup", () => {
  it("authorizes cancellation, validates the reason, and removes pending work from the queue", async () => {
    if (!mongoUp || !http) return;
    const job = await enqueueJob("export_csv", {
      version: 1,
      creatorWallet: "GCREATOR",
      requestedBy: "GCREATOR",
    });

    const denied = await jsonCall(http.baseUrl, `/api/jobs/${job.id}/cancel`, {
      method: "POST",
      headers: READER,
      body: JSON.stringify({ reason: "No longer needed" }),
    });
    expect(denied.status).toBe(401);
    expect((await JobRecord.findById(job.id).lean())?.status).toBe("pending");

    const missingReason = await jsonCall(http.baseUrl, `/api/jobs/${job.id}/cancel`, {
      method: "POST",
      headers: WRITER,
      body: JSON.stringify({}),
    });
    expect(missingReason.status).toBe(400);

    const cancelled = await jsonCall(http.baseUrl, `/api/jobs/${job.id}/cancel`, {
      method: "POST",
      headers: WRITER,
      body: JSON.stringify({ reason: "Creator withdrew the export request" }),
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({
      outcome: "cancelled",
      job: { id: job.id, status: "cancelled" },
    });
    expect(await claimNextJob("worker-after-cancel")).toBeNull();
  });

  it("signals a running handler and runs its cleanup callbacks in reverse order", async () => {
    if (!mongoUp || !http) return;
    const queued = await enqueueJob("export_csv", {
      version: 1,
      creatorWallet: "GCREATOR",
      requestedBy: "GCREATOR",
    });
    const claimed = await claimNextJob("worker-cancel-test");
    expect(claimed?.id).toBe(queued.id);
    if (!claimed) throw new Error("Expected the queued job to be claimed");

    let started!: () => void;
    const handlerStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const cleanupOrder: string[] = [];
    const running = executeClaimedJob(claimed, async (_job, context) => {
      context.onCancel(() => cleanupOrder.push("first"));
      context.onCancel(() => cleanupOrder.push("second"));
      started();
      await new Promise<void>((resolve) => {
        context.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });

    await handlerStarted;
    const response = await jsonCall(http.baseUrl, `/api/jobs/${queued.id}/cancel`, {
      method: "POST",
      headers: WRITER,
      body: JSON.stringify({ reason: "Operator stopped the long-running export" }),
    });
    expect(response.status).toBe(200);
    expect(response.body.outcome).toBe("requested");

    await running;
    expect(cleanupOrder).toEqual(["second", "first"]);
    expect((await JobRecord.findById(queued.id).lean())?.status).toBe("cancelled");
  });

  it("does not report failed cleanup as cancelled and allows an authorized recovery resolution", async () => {
    if (!mongoUp || !http) return;
    const queued = await enqueueJob("export_csv", {
      version: 1,
      creatorWallet: "GCREATOR",
      requestedBy: "GCREATOR",
    });
    const claimed = await claimNextJob("worker-cleanup-failure");
    if (!claimed) throw new Error("Expected the queued job to be claimed");

    let started!: () => void;
    const handlerStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const running = executeClaimedJob(claimed, async (_job, context) => {
      context.onCancel(() => {
        throw new Error("temporary file could not be removed");
      });
      started();
      await new Promise<void>((resolve) => {
        context.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });

    await handlerStarted;
    await jsonCall(http.baseUrl, `/api/jobs/${queued.id}/cancel`, {
      method: "POST",
      headers: WRITER,
      body: JSON.stringify({ reason: "Stop after worker timeout" }),
    });
    await running;

    const failed = await JobRecord.findById(queued.id).lean();
    expect(failed?.status).toBe("failed");
    expect(failed?.lastError).toContain("temporary file could not be removed");

    const unsafeResolve = await jsonCall(http.baseUrl, `/api/jobs/${queued.id}/cancel/resolve`, {
      method: "POST",
      headers: WRITER,
      body: JSON.stringify({ confirmCleanup: true, reason: "Cleanup not independently verified" }),
    });
    expect(unsafeResolve.status).toBe(400);

    const unresolved = await jsonCall(http.baseUrl, `/api/jobs/${queued.id}/cancel/resolve`, {
      method: "POST",
      headers: WRITER,
      body: JSON.stringify({
        confirmCleanup: true,
        confirmWorkerStopped: true,
        reason: "Verified and removed the temporary file",
      }),
    });
    expect(unresolved.status).toBe(200);
    expect(unresolved.body.status).toBe("cancelled");
    expect(unresolved.body.cancellationResolvedBy).toBe("ops-alice");
    expect((await JobRecord.findById(queued.id).lean())?.cancellationResolvedBy).toBe("ops-alice");
  });

  it("keeps ordinary handler failures on the existing retry path", async () => {
    if (!mongoUp) return;
    const queued = await enqueueJob("export_csv", {
      version: 1,
      creatorWallet: "GCREATOR",
      requestedBy: "GCREATOR",
    });
    const claimed = await claimNextJob("worker-retry-test");
    if (!claimed) throw new Error("Expected the queued job to be claimed");

    await executeClaimedJob(claimed, async () => {
      throw new Error("temporary database outage");
    });

    expect(await JobRecord.findById(queued.id).lean()).toMatchObject({
      status: "pending",
      attempts: 1,
      lastError: "temporary database outage",
    });
  });
});
