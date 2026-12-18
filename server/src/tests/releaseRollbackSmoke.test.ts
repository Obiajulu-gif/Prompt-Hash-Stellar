import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import mongoose from "mongoose";
import Module from "module";
import ts from "typescript";
import { MongoMemoryServer } from "mongodb-memory-server";
import { getMigrationFiles, runMigrations } from "../db/migrationRunner";
import { checkRollbackPlan, evaluateReleaseReadiness } from "../../../scripts/release-readiness.mjs";

/**
 * Release smoke tests for rollback paths (#1400).
 *
 * Runs the shipped migrations against a real (in-memory) MongoDB:
 *   - normal: every migration goes up, fully down, and up again
 *   - partial: `down --target N` only reverts versions above N
 *   - failure: a throwing down() stops the rollback and keeps the version applied
 *   - retry: re-running the rollback after the fix completes it
 *   - authorization: an unauthorized or untested rollback blocks the release
 */

vi.mock("../db/connectDb", () => ({ default: () => Promise.resolve(mongoose.connection) }));

let mongo: MongoMemoryServer;

// `yarn db:migrate` runs under ts-node, which lets a migration require other
// .ts modules (003_prompt_provenance imports services/provenance). Plain Node
// cannot, so register the same transpile step for the duration of this file.
type TsLoader = (module: Module & { _compile(code: string, file: string): void }, file: string) => void;
const extensions = (Module as unknown as { _extensions: Record<string, TsLoader> })._extensions;
const previousTsLoader = extensions[".ts"];
extensions[".ts"] = (module, file) => {
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  module._compile(outputText, file);
};

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
}, 120_000);

afterAll(async () => {
  extensions[".ts"] = previousTsLoader;
  await mongoose.disconnect();
  await mongo?.stop();
});

afterEach(async () => {
  await mongoose.connection.db!.dropDatabase();
});

const db = () => mongoose.connection.db!;
const appliedVersions = async () =>
  (await db().collection("migrations").find().sort({ version: 1 }).toArray()).map((m) => m.version);
const appliedNames = async () =>
  (await db().collection("migrations").find().sort({ name: 1 }).toArray()).map((m) => m.name);

const FORWARD_ONLY = "Notification deduplication requires forward rollback";

describe("shipped migrations: rollback smoke (#1400)", () => {
  it("applies every migration, including files that share a version prefix", async () => {
    const files = await getMigrationFiles();
    expect(new Set(files.map((f) => f.version)).size).toBeLessThan(files.length);

    await runMigrations(undefined, "up");
    expect(await appliedNames()).toEqual(files.map((f) => f.name).sort());
    expect(await db().collection("migration_leases").countDocuments()).toBe(0);

    // Re-running up is a no-op, not a duplicate-key failure.
    await runMigrations(undefined, "up");
    expect(await appliedNames()).toEqual(files.map((f) => f.name).sort());
  });

  it("rolls every reversible migration down and re-applies it", async () => {
    await db().collection("users").insertOne({ walletAddress: "gsmoke" });
    await runMigrations(undefined, "up", 6);
    const applied = await appliedNames();
    expect(applied.length).toBeGreaterThan(0);

    await runMigrations(undefined, "down");
    expect(await appliedNames()).toEqual([]);
    expect(await db().collection("users").findOne({ walletAddress: "gsmoke" })).not.toHaveProperty("displayName");

    await runMigrations(undefined, "up", 6);
    expect(await appliedNames()).toEqual(applied);
  });

  it("partial rollback with --target only reverts newer versions", async () => {
    await runMigrations(undefined, "up");
    await runMigrations(undefined, "down", 7);
    const versions = await appliedVersions();
    expect(Math.max(...versions)).toBe(7);
    expect(versions).toContain(3);
  });

  it("stops at a forward-only migration and leaves it applied", async () => {
    await runMigrations(undefined, "up");
    await expect(runMigrations(undefined, "down")).rejects.toThrow(FORWARD_ONLY);
    expect(Math.max(...(await appliedVersions()))).toBe(7);
    const checkpoint = await db().collection("migration_checkpoints").findOne({ version: 7, direction: "down" });
    expect(checkpoint?.status).toBe("failed");
  });

  it("dry-run rollback changes nothing", async () => {
    await runMigrations(undefined, "up");
    const before = await appliedNames();
    await runMigrations(undefined, "down", undefined, { dryRun: true });
    expect(await appliedNames()).toEqual(before);
  });

  it("upgrades a database that still has the legacy unique version index", async () => {
    await db().collection("migrations").createIndex({ version: 1 }, { unique: true });
    await db().collection("migration_checkpoints").createIndex({ version: 1, direction: 1 }, { unique: true });
    await runMigrations(undefined, "up", 3);
    expect((await appliedVersions()).filter((v) => v === 3).length).toBeGreaterThan(1);
    expect(await db().collection("migrations").indexExists("version_1")).toBe(false);
  });
});

describe("rollback failure and retry (#1400)", () => {
  let dir: string;
  let flag: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rollback-smoke-"));
    flag = path.join(dir, "fail-down");
    const migration = (n: number, failable: boolean) => `
      const fs = require("fs");
      export async function up(db: any) { await db.collection("smoke").insertOne({ v: ${n} }); }
      export async function down(db: any) {
        ${failable ? `if (fs.existsSync(${JSON.stringify(flag)})) throw new Error("down ${n} failed");` : ""}
        await db.collection("smoke").deleteOne({ v: ${n} });
      }`;
    fs.writeFileSync(path.join(dir, "001_first.ts"), migration(1, false));
    fs.writeFileSync(path.join(dir, "002_second.ts"), migration(2, true));
  });

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("stops on a failing down(), keeps the version applied, then completes on retry", async () => {
    await runMigrations(dir, "up");
    fs.writeFileSync(flag, "1");

    await expect(runMigrations(dir, "down")).rejects.toThrow("down 2 failed");
    expect(await appliedVersions()).toEqual([1, 2]);
    const checkpoint = await db().collection("migration_checkpoints").findOne({ version: 2, direction: "down" });
    expect(checkpoint).toMatchObject({ status: "failed", error: "down 2 failed" });
    // The lease is released, so the retry is not blocked by the failed run.
    expect(await db().collection("migration_leases").countDocuments()).toBe(0);

    fs.rmSync(flag);
    await runMigrations(dir, "down");
    expect(await appliedVersions()).toEqual([]);
    expect(await db().collection("smoke").countDocuments()).toBe(0);
  });

  it("refuses to roll back while another worker holds the lease", async () => {
    await runMigrations(dir, "up");
    await db().collection("migration_leases").insertOne({
      name: "global",
      token: "other-worker",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await expect(runMigrations(dir, "down")).rejects.toThrow("Another migration worker holds the lease");
    expect(await appliedVersions()).toEqual([1, 2]);
  });
});

describe("rollback release gate: authorization (#1400)", () => {
  const ok = {
    migrations: [{ name: "001", hasDown: true, dryRunPassed: true }],
    smoke: { api: "pass" },
    rollback: { strategy: "migration-rollback", commandDocumented: true, tested: true },
  };

  it("passes an authorized, rehearsed rollback", () => {
    expect(evaluateReleaseReadiness({ ...ok, authorized: { adminScope: true, reason: "hotfix" } }).ready).toBe(true);
  });

  it("blocks an unauthorized release even when the rollback is ready", () => {
    const result = evaluateReleaseReadiness({ ...ok, authorized: { adminScope: false, reason: "" } });
    expect(result.ready).toBe(false);
    expect(result.failures.join()).toContain("missing admin scope");
  });

  it("blocks a rollback that was never rehearsed", () => {
    expect(checkRollbackPlan({ ...ok.rollback, tested: false }).pass).toBe(false);
  });
});
