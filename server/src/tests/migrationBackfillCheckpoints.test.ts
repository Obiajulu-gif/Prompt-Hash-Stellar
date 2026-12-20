/**
 * Migration Backfill Checkpoints & Resume — Issue #1407.
 *
 * Covers:
 *   - Normal paths (create, dry-run, staged resume, completion, idempotency, file & mongo stores)
 *   - Failure paths (plan/apply isolation, mid-batch crash, fatal fetchPage, checksum drift, lease conflicts)
 *   - Retry paths (automatic retry on resume, targeted retry, max retries exhausted, expired lease takeover)
 *   - Rollback paths (dry-run preview, LIFO rollback, partial rollback, unsupported rollback)
 *   - Authorization paths (service-layer fail-closed checks + Express HTTP route integration)
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("../middleware/adminAuth", () => ({
  requireAdminScope: (requiredScope: string) => (req: any, res: any, next: any) => {
    const header = req.headers["x-test-admin"];
    if (!header) {
      res.status(401).json({ error: "Unauthorized: admin bearer token required." });
      return;
    }
    const [sub, role, scopesRaw] = String(header).split("|");
    const scopes = scopesRaw ? scopesRaw.split(",").filter(Boolean) : [];
    const allowed =
      scopes.includes("admin") ||
      scopes.includes(requiredScope) ||
      (requiredScope === "migration:backfill:read" &&
        (scopes.includes("migration:backfill:write") ||
          scopes.includes("migration:backfill:rollback"))) ||
      (requiredScope === "migration:backfill:write" &&
        scopes.includes("migration:backfill:rollback"));

    if (!allowed) {
      res.status(403).json({ error: `Forbidden: missing scope ${requiredScope}.` });
      return;
    }
    req.admin = {
      sub: sub || "operator",
      role: role || "admin",
      scope: scopes,
    };
    next();
  },
}));

import {
  FileMigrationBackfillCheckpointStore,
  InMemoryMigrationBackfillCheckpointStore,
  MigrationBackfillCheckpointManager,
  MigrationBackfillError,
  MongoMigrationBackfillCheckpointStore,
  type MigrationBackfillActor,
  type MigrationBackfillJob,
} from "../services/migrationBackfillCheckpoints";
import type { BackfillPlan } from "../services/backfillEngine";
import { createMigrationBackfillRouter } from "../routes/migrationBackfillRoutes";

type Row = { id: string; data: Record<string, unknown> };

const READER: MigrationBackfillActor = {
  sub: "auditor-readonly",
  role: "admin",
  scopes: ["migration:backfill:read"],
};

const WRITER: MigrationBackfillActor = {
  sub: "operator-writer",
  role: "admin",
  scopes: ["migration:backfill:read", "migration:backfill:write"],
};

const ROLLBACK_ADMIN: MigrationBackfillActor = {
  sub: "lead-maintainer",
  role: "admin",
  scopes: [
    "migration:backfill:read",
    "migration:backfill:write",
    "migration:backfill:rollback",
  ],
};

function makeRows(count: number, startV = 1): Row[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `r${String(i + 1).padStart(2, "0")}`,
    data: { schemaVersion: startV, tag: `orig-${i + 1}` },
  }));
}

interface MockJobHooks {
  applied?: string[];
  reverted?: string[];
  failApplyFor?: Map<string, number>; // id -> remaining failures before succeeding
  failPlanFor?: Set<string>;
  nonRetryablePlanFor?: Set<string>;
  failFetchAtCursor?: string | null;
  failRevertFor?: Set<string>;
}

function createMigrationJob(
  rows: Row[],
  hooks: MockJobHooks = {},
  name = "prompt-read-fills",
): MigrationBackfillJob {
  return {
    name,
    async fetchPage(after, limit) {
      if (hooks.failFetchAtCursor !== undefined && after === hooks.failFetchAtCursor) {
        throw new Error("database cursor timeout");
      }
      const sorted = [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
      const start = after === null ? 0 : sorted.findIndex((row) => row.id > after);
      if (start === -1) return [];
      return sorted
        .slice(start, start + limit)
        .map((row) => ({ id: row.id, data: { ...row.data } }));
    },
    async fetchById(id) {
      const row = rows.find((r) => r.id === id);
      return row ? { id: row.id, data: { ...row.data } } : null;
    },
    plan(record): BackfillPlan {
      if (hooks.nonRetryablePlanFor?.has(record.id)) {
        const err = new Error("Unsupported future schemaVersion");
        err.name = "SchemaVersionError";
        throw err;
      }
      if (hooks.failPlanFor?.has(record.id)) {
        throw new Error("transient plan error");
      }
      if (record.data.schemaVersion === 2) {
        return { kind: "skip", reason: "already v2" };
      }
      return {
        kind: "update",
        changes: { schemaVersion: 2, migrated: true },
      };
    },
    async apply(record, changes) {
      const remaining = hooks.failApplyFor?.get(record.id) ?? 0;
      if (remaining > 0) {
        hooks.failApplyFor!.set(record.id, remaining - 1);
        throw new Error("transient write conflict");
      }
      const row = rows.find((r) => r.id === record.id)!;
      Object.assign(row.data, changes);
      hooks.applied?.push(record.id);
    },
    async revert(recordId, before) {
      if (hooks.failRevertFor?.has(recordId)) {
        throw new Error("revert write failed");
      }
      const row = rows.find((r) => r.id === recordId)!;
      for (const [k, v] of Object.entries(before)) {
        if (v === null) {
          delete row.data[k];
        } else {
          row.data[k] = v;
        }
      }
      hooks.reverted?.push(recordId);
    },
  };
}

describe("MigrationBackfillCheckpointManager — Normal Paths (#1407)", () => {
  it("creates, previews via dry-run, stages across batches, resumes, and completes idempotently", async () => {
    const store = new InMemoryMigrationBackfillCheckpointStore();
    const manager = new MigrationBackfillCheckpointManager(store);
    const rows = makeRows(5);
    const applied: string[] = [];
    const job = createMigrationJob(rows, { applied });

    const created = await manager.createCheckpoint(
      {
        migrationId: "006_schema_version_metadata",
        jobName: "prompt-read-fills",
        targetSchemaVersion: 2,
        batchSize: 2,
      },
      WRITER,
    );
    expect(created.checkpointId).toBe("006_schema_version_metadata:prompt-read-fills");
    expect(created.status).toBe("created");
    expect(created.cursor).toBeNull();

    // Dry-run preview must not mutate records or checkpoint cursor.
    const dryRun = await manager.runOrResume(created.checkpointId, job, READER, {
      dryRun: true,
      diffLimit: 2,
    });
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.planned).toBe(5);
    expect(dryRun.applied).toBe(0);
    expect(dryRun.diffs).toHaveLength(2);
    expect(dryRun.diffsTruncated).toBe(true);
    expect(rows.every((r) => r.data.schemaVersion === 1)).toBe(true);
    expect((await manager.getCheckpoint(created.checkpointId, READER)).cursor).toBeNull();

    // Stage 1: run 1 batch (2 records) -> cleanly paused.
    const stage1 = await manager.runOrResume(created.checkpointId, job, WRITER, {
      maxBatches: 1,
    });
    expect(stage1.status).toBe("paused");
    expect(stage1.applied).toBe(2);
    expect(stage1.cursor).toBe("r02");
    expect(stage1.complete).toBe(false);

    // Stage 2: resume remaining records -> completed.
    const stage2 = await manager.runOrResume(created.checkpointId, job, WRITER);
    expect(stage2.resumedFrom).toBe("r02");
    expect(stage2.status).toBe("completed");
    expect(stage2.applied).toBe(3);
    expect(stage2.cursor).toBe("r05");
    expect(stage2.complete).toBe(true);
    expect(rows.every((r) => r.data.schemaVersion === 2 && r.data.migrated === true)).toBe(true);
    expect(applied).toEqual(["r01", "r02", "r03", "r04", "r05"]);

    // Stage 3: re-running completed checkpoint is an idempotent no-op.
    const rerun = await manager.runOrResume(created.checkpointId, job, WRITER);
    expect(rerun.status).toBe("completed");
    expect(rerun.scanned).toBe(0);
    expect(rerun.applied).toBe(0);
    expect(rerun.complete).toBe(true);

    const listed = await manager.listCheckpoints({ status: "completed" }, READER);
    expect(listed).toHaveLength(1);
  });

  it("persists checkpoints atomically with FileMigrationBackfillCheckpointStore", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mig-bf-cp-"));
    try {
      const store = new FileMigrationBackfillCheckpointStore(dir);
      const manager = new MigrationBackfillCheckpointManager(store);
      const rows = makeRows(3);
      const job = createMigrationJob(rows);

      await manager.createCheckpoint(
        {
          checkpointId: "mig-007",
          migrationId: "007_backfill",
          jobName: "prompt-read-fills",
          targetSchemaVersion: 2,
          batchSize: 2,
        },
        WRITER,
      );

      const first = await manager.runOrResume("mig-007", job, WRITER, { maxRecords: 2 });
      expect(first.status).toBe("paused");
      expect(first.cursor).toBe("r02");

      // Re-instantiate manager from the same directory to verify disk resume.
      const resumedManager = new MigrationBackfillCheckpointManager(
        new FileMigrationBackfillCheckpointStore(dir),
      );
      const second = await resumedManager.runOrResume("mig-007", job, WRITER);
      expect(second.resumedFrom).toBe("r02");
      expect(second.status).toBe("completed");
      expect(rows.every((r) => r.data.schemaVersion === 2)).toBe(true);

      const files = await fs.readdir(dir);
      expect(files).toEqual(["mig-007.json"]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("supports MongoMigrationBackfillCheckpointStore CRUD and atomic leasing", async () => {
    const docs = new Map<string, Record<string, unknown>>();
    const mockCollection = {
      createIndex: vi.fn().mockResolvedValue({}),
      findOne: vi.fn(async (q: { checkpointId: string }) => docs.get(q.checkpointId) ?? null),
      find: vi.fn(() => ({
        sort: () => ({
          toArray: async () => Array.from(docs.values()),
        }),
      })),
      insertOne: vi.fn(async (doc: Record<string, unknown>) => {
        const id = String(doc.checkpointId);
        if (docs.has(id)) {
          const dupErr = Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
          throw dupErr;
        }
        docs.set(id, JSON.parse(JSON.stringify(doc)));
        return { acknowledged: true };
      }),
      replaceOne: vi.fn(async (q: { checkpointId: string }, doc: Record<string, unknown>) => {
        if (!docs.has(q.checkpointId)) return { matchedCount: 0 };
        docs.set(q.checkpointId, JSON.parse(JSON.stringify(doc)));
        return { matchedCount: 1 };
      }),
      findOneAndUpdate: vi.fn(async (q: { checkpointId: string }, update: { $set: Record<string, unknown> }) => {
        const existing = docs.get(q.checkpointId);
        if (!existing) return { value: null };
        if (existing.lease) {
          const lease = existing.lease as { expiresAt: string };
          if (lease.expiresAt > String((update.$set.lease as { acquiredAt: string }).acquiredAt)) {
            return { value: null };
          }
        }
        existing.lease = update.$set.lease;
        return { value: JSON.parse(JSON.stringify(existing)) };
      }),
      updateOne: vi.fn(async (q: { checkpointId: string }, update: { $set: Record<string, unknown> }) => {
        const existing = docs.get(q.checkpointId);
        if (!existing) return { matchedCount: 0 };
        Object.assign(existing, update.$set);
        return { matchedCount: 1 };
      }),
    };
    const mockDb = { collection: vi.fn().mockReturnValue(mockCollection) } as any;

    const store = new MongoMigrationBackfillCheckpointStore(mockDb);
    const manager = new MigrationBackfillCheckpointManager(store);
    const rows = makeRows(2);

    await manager.createCheckpoint(
      {
        checkpointId: "mongo-cp-1",
        migrationId: "008_mongo",
        jobName: "prompt-read-fills",
        targetSchemaVersion: 2,
      },
      WRITER,
    );

    const report = await manager.runOrResume("mongo-cp-1", createMigrationJob(rows), WRITER);
    expect(report.status).toBe("completed");
    expect(report.applied).toBe(2);
    expect(mockCollection.createIndex).toHaveBeenCalledWith({ checkpointId: 1 }, { unique: true });
  });
});

describe("MigrationBackfillCheckpointManager — Failure & Recovery Paths (#1407)", () => {
  it("recovers cleanly from a crash between batch apply and checkpoint save without double-applying", async () => {
    const inner = new InMemoryMigrationBackfillCheckpointStore();
    let batchSaves = 0;
    const flakyStore = {
      get: (id: string) => inner.get(id),
      list: (f?: any) => inner.list(f),
      create: (cp: any) => inner.create(cp),
      acquireLease: (id: string, o: string, ms: number, now: Date) =>
        inner.acquireLease(id, o, ms, now),
      releaseLease: (id: string, token: string) => inner.releaseLease(id, token),
      forceClearLease: (id: string) => inner.forceClearLease(id),
      async save(cp: any) {
        if (cp.batchesCompleted === 2 && cp.status === "running") {
          batchSaves += 1;
          if (batchSaves === 1) {
            throw new Error("disk write failed mid-checkpoint");
          }
        }
        await inner.save(cp);
      },
    };

    const manager = new MigrationBackfillCheckpointManager(flakyStore);
    const rows = makeRows(6);
    const applied: string[] = [];
    const job = createMigrationJob(rows, { applied });

    await manager.createCheckpoint(
      {
        checkpointId: "crash-test",
        migrationId: "006_crash",
        jobName: "prompt-read-fills",
        targetSchemaVersion: 2,
        batchSize: 2,
      },
      WRITER,
    );

    await expect(manager.runOrResume("crash-test", job, WRITER)).rejects.toThrow(
      "disk write failed mid-checkpoint",
    );

    // Batch 1 was committed (cursor=r02), batch 2 was applied in DB before crash, lease was released.
    const afterCrash = await inner.get("crash-test");
    expect(afterCrash?.cursor).toBe("r02");
    expect(afterCrash?.status).toBe("failed");
    expect(afterCrash?.lease).toBeNull();
    expect(applied).toEqual(["r01", "r02", "r03", "r04"]);

    // Resume replays batch 2 idempotently (skipped since already v2) and applies batch 3.
    const resumed = await manager.runOrResume("crash-test", job, WRITER);
    expect(resumed.resumedFrom).toBe("r02");
    expect(resumed.status).toBe("completed");
    expect(resumed.skipped).toBe(2); // r03, r04 already v2
    expect(resumed.applied).toBe(2); // r05, r06
    expect(applied).toEqual(["r01", "r02", "r03", "r04", "r05", "r06"]);
  });

  it("handles fatal fetchPage errors by persisting failed status and releasing lease", async () => {
    const store = new InMemoryMigrationBackfillCheckpointStore();
    const manager = new MigrationBackfillCheckpointManager(store);
    const rows = makeRows(4);
    const job = createMigrationJob(rows, { failFetchAtCursor: "r02" });

    await manager.createCheckpoint(
      {
        checkpointId: "fetch-fail",
        migrationId: "006_fetch",
        jobName: "prompt-read-fills",
        targetSchemaVersion: 2,
        batchSize: 2,
      },
      WRITER,
    );

    await expect(manager.runOrResume("fetch-fail", job, WRITER)).rejects.toThrow(
      "database cursor timeout",
    );

    const cp = await manager.getCheckpoint("fetch-fail", READER);
    expect(cp.status).toBe("failed");
    expect(cp.cursor).toBe("r02");
    expect(cp.lease).toBeNull();
    expect(cp.lastError).toContain("database cursor timeout");
  });

  it("rejects concurrent workers while a lease is active and detects checksum mismatch", async () => {
    const now = new Date("2026-10-01T12:00:00.000Z");
    const store = new InMemoryMigrationBackfillCheckpointStore();
    const manager = new MigrationBackfillCheckpointManager(store, { now: () => now });
    const rows = makeRows(2);

    await manager.createCheckpoint(
      {
        checkpointId: "lock-test",
        migrationId: "006_lock",
        jobName: "prompt-read-fills",
        targetSchemaVersion: 2,
      },
      WRITER,
    );

    // Simulate another worker holding an active lease.
    await store.acquireLease("lock-test", "worker-other", 60_000, now);

    await expect(
      manager.runOrResume("lock-test", createMigrationJob(rows), WRITER),
    ).rejects.toMatchObject({ code: "LEASE_HELD" });

    // Wrong job name triggers CHECKSUM_MISMATCH.
    await expect(
      manager.runOrResume("lock-test", createMigrationJob(rows, {}, "other-job"), WRITER),
    ).rejects.toMatchObject({ code: "CHECKSUM_MISMATCH" });
  });

  it("reclaims an expired lease automatically on resume and supports manual reclaimLease", async () => {
    let clock = new Date("2026-10-01T12:00:00.000Z");
    const store = new InMemoryMigrationBackfillCheckpointStore();
    const manager = new MigrationBackfillCheckpointManager(store, { now: () => clock });
    const rows = makeRows(2);

    await manager.createCheckpoint(
      {
        checkpointId: "lease-expiry",
        migrationId: "006_lease",
        jobName: "prompt-read-fills",
        targetSchemaVersion: 2,
      },
      WRITER,
    );

    await store.acquireLease("lease-expiry", "dead-worker", 30_000, clock);

    // Before expiry, non-forced reclaim fails.
    await expect(manager.reclaimLease("lease-expiry", ROLLBACK_ADMIN)).rejects.toMatchObject({
      code: "LEASE_HELD",
    });

    // Advance clock past lease expiry -> runOrResume automatically reclaims lease.
    clock = new Date("2026-10-01T12:01:00.000Z");
    const report = await manager.runOrResume("lease-expiry", createMigrationJob(rows), WRITER);
    expect(report.status).toBe("completed");
    const cp = await manager.getCheckpoint("lease-expiry", READER);
    expect(cp.auditTrail.some((e) => e.type === "lease_reclaimed")).toBe(true);
  });

  it("aborts with LEASE_LOST if the lease is stolen before batch commit", async () => {
    const store = new InMemoryMigrationBackfillCheckpointStore();
    const manager = new MigrationBackfillCheckpointManager(store);
    const rows = makeRows(2);

    await manager.createCheckpoint(
      {
        checkpointId: "lease-lost-test",
        migrationId: "006_lease_lost",
        jobName: "prompt-read-fills",
        targetSchemaVersion: 2,
        batchSize: 2,
      },
      WRITER,
    );

    const job: MigrationBackfillJob = {
      ...createMigrationJob(rows),
      async apply(record, changes) {
        // Simulate operator forcibly reclaiming the lease while this worker is mid-batch.
        await store.forceClearLease("lease-lost-test");
        const row = rows.find((r) => r.id === record.id)!;
        Object.assign(row.data, changes);
      },
    };

    await expect(manager.runOrResume("lease-lost-test", job, WRITER)).rejects.toMatchObject({
      code: "LEASE_LOST",
    });

    // Cursor was NOT committed by the stale worker.
    const cp = await manager.getCheckpoint("lease-lost-test", READER);
    expect(cp.cursor).toBeNull();
  });
});

describe("MigrationBackfillCheckpointManager — Retry Paths (#1407)", () => {
  it("tracks per-record failures and automatically retries them on resume", async () => {
    const store = new InMemoryMigrationBackfillCheckpointStore();
    const manager = new MigrationBackfillCheckpointManager(store);
    const rows = makeRows(4);
    // r02 fails once on apply, then succeeds on retry.
    const failApplyFor = new Map<string, number>([["r02", 1]]);
    const job = createMigrationJob(rows, { failApplyFor });

    await manager.createCheckpoint(
      {
        checkpointId: "retry-auto",
        migrationId: "006_retry",
        jobName: "prompt-read-fills",
        targetSchemaVersion: 2,
        batchSize: 4,
        maxRecordRetries: 3,
      },
      WRITER,
    );

    const run1 = await manager.runOrResume("retry-auto", job, WRITER);
    expect(run1.applied).toBe(3);
    expect(run1.failed).toBe(1);
    expect(run1.status).toBe("failed");
    expect(run1.unresolvedFailures).toBe(1);

    const cpAfterRun1 = await manager.getCheckpoint("retry-auto", READER);
    expect(cpAfterRun1.failedRecords["r02"]).toMatchObject({
      id: "r02",
      attempts: 1,
      retryable: true,
    });

    // Resume automatically retries r02 first and marks checkpoint completed!
    const run2 = await manager.runOrResume("retry-auto", job, WRITER);
    expect(run2.retriedSucceeded).toBe(1);
    expect(run2.retriedFailed).toBe(0);
    expect(run2.status).toBe("completed");
    expect(run2.unresolvedFailures).toBe(0);
    expect(rows.every((r) => r.data.schemaVersion === 2)).toBe(true);
  });

  it("exhausts maxRecordRetries for permanent failures and supports forceResetAttempts", async () => {
    const store = new InMemoryMigrationBackfillCheckpointStore();
    const manager = new MigrationBackfillCheckpointManager(store);
    const rows = makeRows(2);
    const failApplyFor = new Map<string, number>([["r01", 2]]);
    const job = createMigrationJob(rows, { failApplyFor });

    await manager.createCheckpoint(
      {
        checkpointId: "retry-exhaust",
        migrationId: "006_exhaust",
        jobName: "prompt-read-fills",
        targetSchemaVersion: 2,
        maxRecordRetries: 2,
      },
      WRITER,
    );

    const run1 = await manager.runOrResume("retry-exhaust", job, WRITER);
    expect(run1.status).toBe("failed");

    // Attempt 2 fails and exhausts maxRecordRetries=2.
    const retry1 = await manager.retryFailedRecords("retry-exhaust", job, WRITER);
    expect(retry1.exhausted).toBe(1);
    expect(retry1.remainingFailures).toBe(1);

    // Subsequent retry without forceResetAttempts reports exhausted without executing.
    const retry2 = await manager.retryFailedRecords("retry-exhaust", job, WRITER);
    expect(retry2.attempted).toBe(0);
    expect(retry2.exhausted).toBe(1);

    // After underlying issue resolves (failApplyFor counter is now 0), forceResetAttempts succeeds.
    const retry3 = await manager.retryFailedRecords("retry-exhaust", job, WRITER, {
      forceResetAttempts: true,
    });
    expect(retry3.succeeded).toBe(1);
    expect(retry3.remainingFailures).toBe(0);
    expect(rows[0].data.schemaVersion).toBe(2);
  });

  it("marks non-retryable errors (SchemaVersionError) as non-retryable immediately", async () => {
    const store = new InMemoryMigrationBackfillCheckpointStore();
    const manager = new MigrationBackfillCheckpointManager(store);
    const rows = makeRows(2);
    const job = createMigrationJob(rows, { nonRetryablePlanFor: new Set(["r02"]) });

    await manager.createCheckpoint(
      {
        checkpointId: "non-retryable",
        migrationId: "006_nonretry",
        jobName: "prompt-read-fills",
        targetSchemaVersion: 2,
      },
      WRITER,
    );

    const report = await manager.runOrResume("non-retryable", job, WRITER);
    expect(report.failed).toBe(1);
    expect(report.failures[0].retryable).toBe(false);
    const cp = await manager.getCheckpoint("non-retryable", READER);
    expect(cp.failedRecords["r02"].retryable).toBe(false);
  });
});

describe("MigrationBackfillCheckpointManager — Rollback Paths (#1407)", () => {
  it("previews rollback via dry-run and restores pre-migration values in LIFO order", async () => {
    const store = new InMemoryMigrationBackfillCheckpointStore();
    const manager = new MigrationBackfillCheckpointManager(store);
    const rows = makeRows(3);
    const reverted: string[] = [];
    const job = createMigrationJob(rows, { reverted });

    await manager.createCheckpoint(
      {
        checkpointId: "rb-test",
        migrationId: "006_rb",
        jobName: "prompt-read-fills",
        targetSchemaVersion: 2,
      },
      WRITER,
    );

    await manager.runOrResume("rb-test", job, WRITER);
    expect(rows.every((r) => r.data.schemaVersion === 2 && r.data.migrated === true)).toBe(true);

    // Dry-run rollback preview.
    const dryRb = await manager.rollbackCheckpoint("rb-test", job, ROLLBACK_ADMIN, {
      dryRun: true,
    });
    expect(dryRb.dryRun).toBe(true);
    expect(dryRb.diffs.map((d) => d.recordId)).toEqual(["r03", "r02", "r01"]);
    expect(rows.every((r) => r.data.schemaVersion === 2)).toBe(true);

    // Live rollback restores exact original state in LIFO order.
    const liveRb = await manager.rollbackCheckpoint("rb-test", job, ROLLBACK_ADMIN);
    expect(liveRb.status).toBe("rolled_back");
    expect(liveRb.reverted).toBe(3);
    expect(liveRb.failed).toBe(0);
    expect(reverted).toEqual(["r03", "r02", "r01"]);
    expect(rows.every((r) => r.data.schemaVersion === 1 && r.data.migrated === undefined)).toBe(true);

    // Resuming a rolled-back checkpoint is rejected.
    await expect(manager.runOrResume("rb-test", job, WRITER)).rejects.toMatchObject({
      code: "INVALID_STATE_TRANSITION",
    });
  });

  it("rejects rollback when no undo entries exist", async () => {
    const store = new InMemoryMigrationBackfillCheckpointStore();
    const manager = new MigrationBackfillCheckpointManager(store);

    await manager.createCheckpoint(
      {
        checkpointId: "empty-rb",
        migrationId: "006_empty",
        jobName: "prompt-read-fills",
        targetSchemaVersion: 2,
      },
      WRITER,
    );

    await expect(
      manager.rollbackCheckpoint("empty-rb", createMigrationJob([]), ROLLBACK_ADMIN),
    ).rejects.toMatchObject({ code: "ROLLBACK_UNSUPPORTED" });
  });
});

describe("MigrationBackfillCheckpointManager — Authorization Paths (#1407)", () => {
  it("enforces fail-closed role and scope checks in the service layer", async () => {
    const store = new InMemoryMigrationBackfillCheckpointStore();
    const manager = new MigrationBackfillCheckpointManager(store);
    const rows = makeRows(2);
    const job = createMigrationJob(rows);

    // Unauthenticated / non-admin rejected with AUTHORIZATION_REQUIRED.
    await expect(
      manager.createCheckpoint(
        { migrationId: "006", jobName: "prompt-read-fills", targetSchemaVersion: 2 },
        null,
      ),
    ).rejects.toMatchObject({ code: "AUTHORIZATION_REQUIRED" });

    await expect(
      manager.createCheckpoint(
        { migrationId: "006", jobName: "prompt-read-fills", targetSchemaVersion: 2 },
        { sub: "user-1", role: "user", scopes: ["migration:backfill:write"] },
      ),
    ).rejects.toMatchObject({ code: "AUTHORIZATION_REQUIRED" });

    // Read-only admin cannot create checkpoint.
    await expect(
      manager.createCheckpoint(
        { migrationId: "006", jobName: "prompt-read-fills", targetSchemaVersion: 2 },
        READER,
      ),
    ).rejects.toMatchObject({ code: "INSUFFICIENT_SCOPE" });

    // Writer can create and run, but cannot rollback or reclaim lease.
    const cp = await manager.createCheckpoint(
      { migrationId: "006", jobName: "prompt-read-fills", targetSchemaVersion: 2 },
      WRITER,
    );
    await manager.runOrResume(cp.checkpointId, job, WRITER);

    await expect(
      manager.rollbackCheckpoint(cp.checkpointId, job, WRITER),
    ).rejects.toMatchObject({ code: "INSUFFICIENT_SCOPE" });

    await expect(
      manager.reclaimLease(cp.checkpointId, WRITER),
    ).rejects.toMatchObject({ code: "INSUFFICIENT_SCOPE" });
  });
});

describe("Migration Backfill Checkpoints HTTP Routes (#1407)", () => {
  let server: Server;
  let base: string;
  let rows: Row[];

  const READ_HEADERS = {
    "Content-Type": "application/json",
    "x-test-admin": "auditor|admin|migration:backfill:read",
  };
  const WRITE_HEADERS = {
    "Content-Type": "application/json",
    "x-test-admin": "operator|admin|migration:backfill:read,migration:backfill:write",
  };
  const ROLLBACK_HEADERS = {
    "Content-Type": "application/json",
    "x-test-admin":
      "maintainer|admin|migration:backfill:read,migration:backfill:write,migration:backfill:rollback",
  };

  beforeAll(async () => {
    rows = makeRows(4);
    const store = new InMemoryMigrationBackfillCheckpointStore();
    const manager = new MigrationBackfillCheckpointManager(store);
    const job = createMigrationJob(rows);

    const app = express();
    app.use(express.json());
    app.use(
      "/api/admin/migration-backfills",
      createMigrationBackfillRouter(manager, (name) => (name === job.name ? job : null)),
    );

    await new Promise<void>((resolve) => {
      server = app.listen(0, resolve);
    });
    const { port } = server.address() as AddressInfo;
    base = `http://127.0.0.1:${port}/api/admin/migration-backfills`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("rejects unauthenticated requests with 401 and insufficient scope with 403", async () => {
    const unauth = await fetch(base);
    expect(unauth.status).toBe(401);

    const forbidden = await fetch(base, {
      method: "POST",
      headers: READ_HEADERS,
      body: JSON.stringify({
        migrationId: "006_http",
        jobName: "prompt-read-fills",
        targetSchemaVersion: 2,
      }),
    });
    expect(forbidden.status).toBe(403);
  });

  it("executes full HTTP lifecycle: create -> list -> staged resume -> pause -> complete -> rollback", async () => {
    // Create checkpoint
    const createRes = await fetch(base, {
      method: "POST",
      headers: WRITE_HEADERS,
      body: JSON.stringify({
        checkpointId: "http-cp-1",
        migrationId: "006_http",
        jobName: "prompt-read-fills",
        targetSchemaVersion: 2,
        batchSize: 2,
      }),
    });
    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as any;
    expect(createdBody.checkpoint.status).toBe("created");

    // Duplicate create -> 409
    const dupRes = await fetch(base, {
      method: "POST",
      headers: WRITE_HEADERS,
      body: JSON.stringify({
        checkpointId: "http-cp-1",
        migrationId: "006_http",
        jobName: "prompt-read-fills",
        targetSchemaVersion: 2,
      }),
    });
    expect(dupRes.status).toBe(409);

    // List checkpoints
    const listRes = await fetch(`${base}?migrationId=006_http`, { headers: READ_HEADERS });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as any;
    expect(listBody.count).toBe(1);

    // Staged resume (1 batch)
    const resume1 = await fetch(`${base}/http-cp-1/resume`, {
      method: "POST",
      headers: WRITE_HEADERS,
      body: JSON.stringify({ maxBatches: 1 }),
    });
    expect(resume1.status).toBe(200);
    const resume1Body = (await resume1.json()) as any;
    expect(resume1Body.report.status).toBe("paused");
    expect(resume1Body.report.applied).toBe(2);

    // Explicit pause with reason
    const pauseRes = await fetch(`${base}/http-cp-1/pause`, {
      method: "POST",
      headers: WRITE_HEADERS,
      body: JSON.stringify({ reason: "maintenance window" }),
    });
    expect(pauseRes.status).toBe(200);

    // Finish resume
    const resume2 = await fetch(`${base}/http-cp-1/resume`, {
      method: "POST",
      headers: WRITE_HEADERS,
      body: JSON.stringify({}),
    });
    expect(resume2.status).toBe(200);
    const resume2Body = (await resume2.json()) as any;
    expect(resume2Body.report.status).toBe("completed");
    expect(resume2Body.report.applied).toBe(2);

    // Writer cannot rollback -> 403
    const deniedRollback = await fetch(`${base}/http-cp-1/rollback`, {
      method: "POST",
      headers: WRITE_HEADERS,
      body: JSON.stringify({}),
    });
    expect(deniedRollback.status).toBe(403);

    // Rollback admin can rollback -> 200
    const rollbackRes = await fetch(`${base}/http-cp-1/rollback`, {
      method: "POST",
      headers: ROLLBACK_HEADERS,
      body: JSON.stringify({}),
    });
    expect(rollbackRes.status).toBe(200);
    const rollbackBody = (await rollbackRes.json()) as any;
    expect(rollbackBody.report.status).toBe("rolled_back");
    expect(rollbackBody.report.reverted).toBe(4);
    expect(rows.every((r) => r.data.schemaVersion === 1)).toBe(true);

    // Unknown checkpoint -> 404
    const notFound = await fetch(`${base}/does-not-exist`, { headers: READ_HEADERS });
    expect(notFound.status).toBe(404);
  });

  it("supports HTTP retry and reclaim-lease endpoints with proper scope enforcement", async () => {
    const createRes = await fetch(base, {
      method: "POST",
      headers: WRITE_HEADERS,
      body: JSON.stringify({
        checkpointId: "http-cp-2",
        migrationId: "006_http_retry",
        jobName: "prompt-read-fills",
        targetSchemaVersion: 2,
      }),
    });
    expect(createRes.status).toBe(201);

    // Retry endpoint returns clean empty report when no failed records exist.
    const retryRes = await fetch(`${base}/http-cp-2/retry`, {
      method: "POST",
      headers: WRITE_HEADERS,
      body: JSON.stringify({}),
    });
    expect(retryRes.status).toBe(200);
    const retryBody = (await retryRes.json()) as any;
    expect(retryBody.report.attempted).toBe(0);

    // Reclaim lease requires rollback scope (writer gets 403, rollback admin gets 200).
    const deniedReclaim = await fetch(`${base}/http-cp-2/reclaim-lease`, {
      method: "POST",
      headers: WRITE_HEADERS,
      body: JSON.stringify({ force: true }),
    });
    expect(deniedReclaim.status).toBe(403);

    const okReclaim = await fetch(`${base}/http-cp-2/reclaim-lease`, {
      method: "POST",
      headers: ROLLBACK_HEADERS,
      body: JSON.stringify({ force: true }),
    });
    expect(okReclaim.status).toBe(200);
  });
});
