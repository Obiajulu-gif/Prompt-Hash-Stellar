/**
 * Job queue resilience: legacy-record compatibility (#1326), dependency outage
 * fallback (#1329), attempt/lease invariants (#1330) and safe dead-letter
 * tooling (#1331).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import express from "express";
import type { Server } from "http";
import type { AddressInfo } from "net";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

vi.mock("../middleware/adminAuth", () => ({
  requireAdminScope: (scope: string) => (req: any, res: any, next: any) => {
    const header = req.headers["x-test-admin"];
    if (!header) return res.status(401).json({ error: "Unauthorized" });
    const [sub, scopes = ""] = String(header).split("|");
    const granted = scopes.split(",");
    // The real middleware answers a missing scope with 401 too.
    if (!granted.includes(scope))
      return res.status(401).json({ error: "Unauthorized" });
    req.admin = { sub, scope: granted };
    next();
  },
}));

const handler = vi.hoisted(() => vi.fn());
vi.mock("../jobs/handlers/retentionCleanup", () => ({
  handleRetentionCleanup: handler,
}));

import JobRecord from "../models/JobRecord";
import {
  DEFAULT_MAX_OUTAGE_DEFERRALS,
  JobLeaseLostError,
  checkJobInvariants,
  claimNextJob,
  enqueueJob,
  getJobById,
  markJobCompleted,
  markJobFailed,
  recoverStaleJobs,
  requeueDeadLetter,
  scanJobInvariants,
} from "../jobs/jobQueue";
import { processOne } from "../jobs/worker";
import { jobRouter } from "../routes/jobRoutes";
import { DependencyFailureError } from "../services/dependencyFallbackPolicy";

const WALLET = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const READ = { "x-test-admin": "ops|jobs:read" };
const WRITE = {
  "x-test-admin": "ops|jobs:read,jobs:write",
  "content-type": "application/json",
};

let mongod: MongoMemoryServer;
let server: Server;
let base: string;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  const app = express();
  app.use(express.json());
  app.use("/api/jobs", jobRouter);
  await new Promise<void>((resolve) => (server = app.listen(0, resolve)));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/jobs`;
}, 60_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await JobRecord.deleteMany({});
  handler.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

let seq = 0;
const enqueue = (maxAttempts = 3) =>
  enqueueJob("retention_cleanup", { version: 1, n: seq++ } as never, {
    maxAttempts,
  });

/**
 * Legacy fixtures (#1326): records written before payloadVersion,
 * correlationId, attemptHistory, archivedAt, retention holds and
 * outageDeferrals existed. Inserted raw so mongoose defaults do not fill them.
 */
const LEGACY_FIXTURES = {
  pending: { status: "pending", attempts: 0 },
  retrying: { status: "pending", attempts: 2, lastError: "timeout" },
  deadLetter: {
    status: "dead_letter",
    attempts: 3,
    lastError: `wallet ${WALLET} rejected`,
  },
} as const;

async function insertLegacy(
  fixture: keyof typeof LEGACY_FIXTURES,
): Promise<string> {
  const { insertedId } = await JobRecord.collection.insertOne({
    type: "retention_cleanup",
    payload: { version: 1, wallet: WALLET },
    maxAttempts: 3,
    nextRunAt: new Date(Date.now() - 1_000),
    createdAt: new Date("2025-01-01T00:00:00Z"),
    updatedAt: new Date("2025-01-01T00:00:00Z"),
    ...LEGACY_FIXTURES[fixture],
  });
  return String(insertedId);
}

describe("legacy record compatibility (#1326)", () => {
  it("every fixture passes the invariant check as stored", async () => {
    for (const name of Object.keys(LEGACY_FIXTURES) as Array<
      keyof typeof LEGACY_FIXTURES
    >) {
      await insertLegacy(name);
    }
    expect(await scanJobInvariants()).toEqual([]);
  });

  it("a legacy pending job is claimed, processed and completed", async () => {
    const id = await insertLegacy("pending");
    handler.mockResolvedValue(undefined);
    expect((await processOne("w1"))?.id).toBe(id);
    expect(await getJobById(id)).toMatchObject({
      status: "completed",
      outageDeferrals: 0,
      correlationId: null,
    });
  });

  it("a legacy retrying job dead-letters on its last attempt", async () => {
    const id = await insertLegacy("retrying");
    handler.mockRejectedValue(new Error("still broken"));
    await processOne("w1");
    expect(await getJobById(id)).toMatchObject({
      status: "dead_letter",
      attempts: 3,
    });
  });

  it("a legacy dead-letter job (no archivedAt field) can be requeued", async () => {
    const id = await insertLegacy("deadLetter");
    expect(await requeueDeadLetter(id, { requestedBy: "ops" })).toMatchObject({
      status: "pending",
      attempts: 0,
    });
  });

  it("stale recovery handles a legacy processing job with no attemptHistory", async () => {
    const id = await insertLegacy("pending");
    await claimNextJob("dead-worker");
    expect(await recoverStaleJobs(1, new Date(Date.now() + 1_000))).toEqual({
      requeued: 1,
      deadLettered: 0,
    });
    expect(await getJobById(id)).toMatchObject({
      status: "pending",
      attempts: 1,
    });
  });
});

describe("dependency outage fallback (#1329)", () => {
  const outage = () =>
    new DependencyFailureError("stellar_rpc", "connection_refused");

  it("defers without spending an attempt", async () => {
    const job = await enqueue(1);
    handler.mockRejectedValue(outage());
    await processOne("w1");
    const after = await getJobById(job.id);
    expect(after).toMatchObject({
      status: "pending",
      attempts: 0,
      outageDeferrals: 1,
    });
    expect(after!.nextRunAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("recovers normally once the dependency is back", async () => {
    const job = await enqueue(1);
    handler.mockRejectedValueOnce(outage()).mockResolvedValueOnce(undefined);
    await processOne("w1");
    await JobRecord.updateOne(
      { _id: job.id },
      { $set: { nextRunAt: new Date(0) } },
    );
    await processOne("w1");
    expect(await getJobById(job.id)).toMatchObject({
      status: "completed",
      attempts: 0,
    });
  });

  it("counts the failure as an attempt once the deferral cap is reached", async () => {
    const job = await enqueue(1);
    await JobRecord.updateOne(
      { _id: job.id },
      { $set: { outageDeferrals: DEFAULT_MAX_OUTAGE_DEFERRALS } },
    );
    handler.mockRejectedValue(outage());
    await processOne("w1");
    expect((await getJobById(job.id))?.status).toBe("dead_letter");
  });

  it("does not defer auth failures: waiting will not fix them", async () => {
    const job = await enqueue(1);
    handler.mockRejectedValue(
      new DependencyFailureError("stellar_rpc", "auth_failure"),
    );
    await processOne("w1");
    expect(await getJobById(job.id)).toMatchObject({
      status: "dead_letter",
      outageDeferrals: 0,
    });
  });
});

describe("attempt and lease invariants (#1330)", () => {
  it("flags each broken invariant", () => {
    expect(
      checkJobInvariants({ status: "pending", attempts: 0, maxAttempts: 3 }),
    ).toEqual([]);
    expect(
      checkJobInvariants({
        status: "dead_letter",
        attempts: 4,
        maxAttempts: 3,
      }),
    ).toEqual(["attempts_exceed_max"]);
    expect(checkJobInvariants({ status: "pending", attempts: -1 })).toEqual([
      "negative_counter",
    ]);
    expect(
      checkJobInvariants({ status: "processing", lockedBy: null }),
    ).toEqual(["processing_without_owner"]);
    expect(
      checkJobInvariants({
        status: "completed",
        lockedBy: "w1",
        lockedAt: new Date(),
      }),
    ).toEqual(["owner_without_processing"]);
    expect(checkJobInvariants({ status: "lost" })).toEqual(["unknown_status"]);
  });

  it("a worker whose lease was recovered cannot overwrite the new owner's result", async () => {
    const job = await enqueue(3);
    await claimNextJob("slow-worker");
    await recoverStaleJobs(1, new Date(Date.now() + 1_000));
    await JobRecord.updateOne(
      { _id: job.id },
      { $set: { nextRunAt: new Date(0) } },
    );
    await claimNextJob("new-worker");

    expect(await markJobCompleted(job.id, "slow-worker")).toBe(false);
    await expect(
      markJobFailed(job.id, "late", { workerId: "slow-worker" }),
    ).rejects.toBeInstanceOf(JobLeaseLostError);
    expect(await getJobById(job.id)).toMatchObject({
      status: "processing",
      attempts: 1,
    });

    expect(await markJobCompleted(job.id, "new-worker")).toBe(true);
    expect(await scanJobInvariants()).toEqual([]);
  });

  it("the worker drops a result for a lease it lost instead of throwing", async () => {
    const job = await enqueue(3);
    handler.mockImplementation(async () => {
      await JobRecord.updateOne(
        { _id: job.id },
        { $set: { lockedBy: "someone-else" } },
      );
    });
    expect(await processOne("w1")).toBeNull();
    expect((await getJobById(job.id))?.status).toBe("processing");
  });

  it("the scan reports a corrupted record", async () => {
    const job = await enqueue(3);
    await JobRecord.updateOne(
      { _id: job.id },
      { $set: { status: "processing", lockedBy: null } },
    );
    const res = await fetch(`${base}/invariants`, { headers: READ });
    expect(await res.json()).toEqual({
      ok: false,
      violations: [
        {
          id: job.id,
          type: "retention_cleanup",
          status: "processing",
          violations: ["processing_without_owner"],
        },
      ],
    });
  });
});

describe("dead-letter inspection and requeue (#1331)", () => {
  const deadLetter = async () => {
    const id = await insertLegacy("deadLetter");
    return id;
  };

  it("lists dead letters redacted for jobs:read", async () => {
    await deadLetter();
    const res = await fetch(`${base}/dead-letter`, { headers: READ });
    const [row] = await res.json();
    expect(row).toMatchObject({
      payloadKeys: ["version", "wallet"],
      payloadVersion: 1,
      lastError: "wallet G… rejected",
    });
    expect(JSON.stringify(row)).not.toContain(WALLET);
  });

  it("full detail needs jobs:write", async () => {
    await deadLetter();
    expect(
      (await fetch(`${base}/dead-letter?detail=full`, { headers: READ }))
        .status,
    ).toBe(403);
    const res = await fetch(`${base}/dead-letter?detail=full`, {
      headers: WRITE,
    });
    expect((await res.json())[0].payload.wallet).toBe(WALLET);
  });

  it("rejects unauthenticated and read-only callers", async () => {
    const id = await deadLetter();
    expect((await fetch(`${base}/dead-letter`)).status).toBe(401);
    expect(
      (await fetch(`${base}/${id}/requeue`, { method: "POST", headers: READ }))
        .status,
    ).toBe(401);
    expect((await getJobById(id))?.status).toBe("dead_letter");
  });

  it("no read route hands raw payloads or errors to a jobs:read caller", async () => {
    const id = await deadLetter();
    const bodies = await Promise.all(
      [
        `${base}`,
        `${base}?status=dead_letter`,
        `${base}/${id}`,
        `${base}/dead-letter`,
      ].map(async (url) =>
        JSON.stringify(await (await fetch(url, { headers: READ })).json()),
      ),
    );
    for (const body of bodies) {
      expect(body).toContain(id);
      expect(body).not.toContain(WALLET);
    }
    const raw = await (await fetch(`${base}/${id}`, { headers: WRITE })).json();
    expect(raw.payload.wallet).toBe(WALLET);
  });

  it("requeues once, records who did it, and refuses a repeat", async () => {
    const id = await deadLetter();
    const post = () =>
      fetch(`${base}/${id}/requeue`, {
        method: "POST",
        headers: WRITE,
        body: JSON.stringify({ reason: "rpc fixed" }),
      });
    const [a, b] = await Promise.all([post(), post()]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const doc = await JobRecord.findById(id).lean<any>();
    expect(doc.attemptHistory.at(-1).error).toBe("Requeued by ops: rpc fixed");
  });

  it("returns 404 for a missing job and 409 for an archived one", async () => {
    const missing = new mongoose.Types.ObjectId().toString();
    expect(
      (
        await fetch(`${base}/${missing}/requeue`, {
          method: "POST",
          headers: WRITE,
        })
      ).status,
    ).toBe(404);
    const id = await deadLetter();
    await JobRecord.updateOne(
      { _id: id },
      { $set: { archivedAt: new Date() } },
    );
    expect(
      (await fetch(`${base}/${id}/requeue`, { method: "POST", headers: WRITE }))
        .status,
    ).toBe(409);
  });
});
