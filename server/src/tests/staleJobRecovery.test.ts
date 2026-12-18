import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import JobRecord from "../models/JobRecord";
import { claimNextJob, enqueueJob, getJobById, recoverStaleJobs } from "../jobs/jobQueue";

let mongod: MongoMemoryServer;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await JobRecord.deleteMany({});
});

const enqueueAndClaim = async (maxAttempts: number) => {
  const job = await enqueueJob("retention_cleanup", { version: 1 } as never, { maxAttempts });
  await claimNextJob("worker-that-dies");
  return job.id;
};

const later = () => new Date(Date.now() + 60_000);

describe("stale job recovery", () => {
  it("leaves a job alone while its lease is live", async () => {
    const id = await enqueueAndClaim(3);
    expect(await recoverStaleJobs(120_000, later())).toEqual({ requeued: 0, deadLettered: 0 });
    expect((await getJobById(id))?.status).toBe("processing");
  });

  it("requeues an abandoned job once and counts the attempt", async () => {
    const id = await enqueueAndClaim(3);
    expect(await recoverStaleJobs(1_000, later())).toEqual({ requeued: 1, deadLettered: 0 });
    expect(await recoverStaleJobs(1_000, later())).toEqual({ requeued: 0, deadLettered: 0 });
    expect(await getJobById(id)).toMatchObject({ status: "pending", attempts: 1 });
  });

  it("dead-letters a job with no attempts left", async () => {
    const id = await enqueueAndClaim(1);
    expect(await recoverStaleJobs(1_000, later())).toEqual({ requeued: 0, deadLettered: 1 });
    expect((await getJobById(id))?.status).toBe("dead_letter");
  });
});
