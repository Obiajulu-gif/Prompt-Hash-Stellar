/**
 * Automated test suite for Deployment Rollback Verification (#1351).
 *
 * Covers all acceptance criteria:
 *   1. Normal path     — plan is ready, upgrade with the previous hash, live
 *                        hash matches the target.
 *   2. Failure path    — missing target, unavailable blob, incompatible change
 *                        without a snapshot, post-rollback hash mismatch.
 *   3. Retry path      — transient (retryable) errors retried with backoff;
 *                        already-at-target runs are idempotent.
 *   4. Authorization   — only `deployment:rollback` / privileged roles pass.
 *   5. CLI + adapter   — argument parsing, exit codes, stellar-cli commands.
 *
 * Usage:
 *   node --test scripts/deployment-rollback.test.mjs
 */

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  ROLLBACK_PERMISSION,
  authorizeRollbackActor,
  buildRollbackPlan,
  classifyChange,
  computeIdempotencyKey,
  createStellarCliAdapter,
  DeploymentRollbackError,
  executeRollback,
  formatReadinessReport,
  runCli,
  runSelfCheck,
  verifyPostRollbackInvariants,
  verifyRollbackReadiness,
} from "./deployment-rollback.mjs";

const CONTRACT_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

const BASE_RECORD = {
  network: "testnet",
  contract_id: CONTRACT_ID,
  live_wasm_hash: "hash_new",
  previous_wasm_hash: "hash_prev",
  change_class: "additive",
};

const ADMIN = { id: "ops-admin", role: "admin", permissions: new Set(["admin"]) };
const VIEWER = { id: "viewer", role: "viewer", permissions: new Set(["prompts:read"]) };

/** In-memory chain adapter driven by a mutable `state.live`. */
function makeAdapter(state, overrides = {}) {
  return {
    async getLiveWasmHash() {
      return state.live;
    },
    async wasmBlobExists() {
      return true;
    },
    async rollbackToWasm({ wasmHash }) {
      state.live = wasmHash;
    },
    ...overrides,
  };
}

describe("Deployment Rollback Verification (#1351)", () => {
  // -------------------------------------------------------------------------
  describe("Plan construction", () => {
    it("normalizes a valid rollback record and derives a deterministic key", () => {
      const plan = buildRollbackPlan({ rollbackRecord: BASE_RECORD });
      assert.equal(plan.contractId, CONTRACT_ID);
      assert.equal(plan.network, "testnet");
      assert.equal(plan.currentWasmHash, "hash_new");
      assert.equal(plan.targetWasmHash, "hash_prev");
      assert.equal(plan.changeClass, "additive");
      assert.equal(plan.idempotencyKey, computeIdempotencyKey(plan));
      assert.equal(plan.idempotencyKey.length, 64);
    });

    it("classifies a manifest with breaking changes as incompatible", () => {
      const plan = buildRollbackPlan({
        manifest: { breaking_changes: ["function `buy` was removed"] },
        rollbackRecord: { ...BASE_RECORD, change_class: undefined },
      });
      assert.equal(plan.changeClass, "incompatible");
    });

    it("prefers an explicit change_class over manifest inference", () => {
      assert.equal(
        classifyChange({ breaking_changes: ["x"] }, { change_class: "additive" }),
        "additive",
      );
    });

    it("rejects a record missing the rollback target", () => {
      assert.throws(
        () => buildRollbackPlan({ rollbackRecord: { ...BASE_RECORD, previous_wasm_hash: undefined } }),
        (err) => err instanceof DeploymentRollbackError && err.code === "missing_rollback_target",
      );
    });

    it("rejects a record missing the contract id or network", () => {
      assert.throws(
        () => buildRollbackPlan({ rollbackRecord: { ...BASE_RECORD, contract_id: undefined } }),
        (err) => err instanceof DeploymentRollbackError && err.code === "missing_contract_id",
      );
      assert.throws(
        () => buildRollbackPlan({ rollbackRecord: { ...BASE_RECORD, network: undefined } }),
        (err) => err instanceof DeploymentRollbackError && err.code === "missing_network",
      );
    });

    it("rejects an unknown change class", () => {
      assert.throws(
        () => buildRollbackPlan({ rollbackRecord: { ...BASE_RECORD, change_class: "surprise" } }),
        (err) => err instanceof DeploymentRollbackError && err.code === "invalid_change_class",
      );
    });
  });

  // -------------------------------------------------------------------------
  describe("Authorization path", () => {
    it("authorizes admin, maintainer, and permission-holders", () => {
      assert.equal(authorizeRollbackActor({ id: "a", role: "admin" }).authorized, true);
      assert.equal(authorizeRollbackActor({ id: "m", role: "maintainer" }).authorized, true);
      assert.equal(
        authorizeRollbackActor({ id: "bot", role: "operator", permissions: [ROLLBACK_PERMISSION] }).authorized,
        true,
      );
    });

    it("denies unprivileged or unidentified actors", () => {
      const denied = authorizeRollbackActor(VIEWER);
      assert.equal(denied.authorized, false);
      assert.match(denied.reason, /deployment:rollback/);

      const anonymous = authorizeRollbackActor({ role: "admin" });
      assert.equal(anonymous.authorized, false);
      assert.match(anonymous.reason, /Actor identifier is required/);
    });

    it("blocks readiness for an unauthorized actor", async () => {
      const plan = buildRollbackPlan({ rollbackRecord: BASE_RECORD });
      const report = await verifyRollbackReadiness(plan, { adapter: makeAdapter({ live: "hash_new" }), actor: VIEWER });
      assert.equal(report.canRollback, false);
      assert.ok(report.blockers.some((b) => b.code === "unauthorized"));
    });
  });

  // -------------------------------------------------------------------------
  describe("Readiness verification (normal + failure)", () => {
    it("reports ready on the normal path", async () => {
      const plan = buildRollbackPlan({ rollbackRecord: BASE_RECORD });
      const report = await verifyRollbackReadiness(plan, { adapter: makeAdapter({ live: "hash_new" }), actor: ADMIN });
      assert.equal(report.canRollback, true);
      assert.equal(report.blockers.length, 0);
      assert.match(report.procedure, /upgrade --new_wasm_hash hash_prev/);
    });

    it("blocks when the live hash already equals the target", async () => {
      const plan = buildRollbackPlan({ rollbackRecord: { ...BASE_RECORD, live_wasm_hash: "hash_prev" } });
      const report = await verifyRollbackReadiness(plan, { adapter: makeAdapter({ live: "hash_prev" }), actor: ADMIN });
      assert.ok(report.blockers.some((b) => b.code === "no_rollback_target"));
    });

    it("blocks an incompatible change with no snapshot and passes a remediation hint", async () => {
      const plan = buildRollbackPlan({
        rollbackRecord: { ...BASE_RECORD, change_class: "incompatible", snapshot_restore_available: false },
      });
      const report = await verifyRollbackReadiness(plan, { adapter: makeAdapter({ live: "hash_new" }), actor: ADMIN });
      const blocker = report.blockers.find((b) => b.code === "requires_snapshot_restore");
      assert.ok(blocker);
      assert.ok(blocker.remediation);
    });

    it("warns (does not block) when an incompatible change has a snapshot available", async () => {
      const plan = buildRollbackPlan({
        rollbackRecord: { ...BASE_RECORD, change_class: "incompatible", snapshot_restore_available: true },
      });
      const report = await verifyRollbackReadiness(plan, { adapter: makeAdapter({ live: "hash_new" }), actor: ADMIN });
      assert.equal(report.canRollback, true);
      assert.ok(report.warnings.some((w) => w.code === "snapshot_restore_required"));
    });

    it("blocks when the target Wasm blob is no longer addressable", async () => {
      const plan = buildRollbackPlan({ rollbackRecord: BASE_RECORD });
      const adapter = makeAdapter({ live: "hash_new" }, { async wasmBlobExists() { return false; } });
      const report = await verifyRollbackReadiness(plan, { adapter, actor: ADMIN });
      assert.ok(report.blockers.some((b) => b.code === "target_blob_unavailable"));
    });

    it("warns on live-hash drift without blocking", async () => {
      const plan = buildRollbackPlan({ rollbackRecord: BASE_RECORD });
      const adapter = makeAdapter({ live: "hash_something_else" });
      const report = await verifyRollbackReadiness(plan, { adapter, actor: ADMIN });
      assert.equal(report.canRollback, true);
      assert.ok(report.warnings.some((w) => w.code === "live_hash_drift"));
    });
  });

  // -------------------------------------------------------------------------
  describe("Execution (normal, failure, retry, idempotency)", () => {
    it("executes and verifies the normal path", async () => {
      const plan = buildRollbackPlan({ rollbackRecord: BASE_RECORD });
      const state = { live: "hash_new" };
      const result = await executeRollback(plan, { adapter: makeAdapter(state), actor: ADMIN });
      assert.equal(result.status, "success");
      assert.equal(result.verified, true);
      assert.equal(result.hashVerification, "performed");
      assert.equal(result.attempts, 1);
      assert.equal(state.live, "hash_prev");
    });

    it("does not mutate state on a dry run", async () => {
      const plan = buildRollbackPlan({ rollbackRecord: BASE_RECORD });
      const state = { live: "hash_new" };
      const result = await executeRollback(plan, { adapter: makeAdapter(state), actor: ADMIN, dryRun: true });
      assert.equal(result.status, "dry_run");
      assert.equal(result.verified, false);
      assert.equal(state.live, "hash_new");
      assert.equal(result.plannedTargetWasmHash, "hash_prev");
    });

    it("returns blocked (no mutation) when readiness fails", async () => {
      const plan = buildRollbackPlan({ rollbackRecord: BASE_RECORD });
      const state = { live: "hash_new" };
      const result = await executeRollback(plan, { adapter: makeAdapter(state), actor: VIEWER });
      assert.equal(result.status, "blocked");
      assert.equal(state.live, "hash_new");
    });

    it("fails closed on a non-retryable error", async () => {
      const plan = buildRollbackPlan({ rollbackRecord: BASE_RECORD });
      const adapter = makeAdapter(
        { live: "hash_new" },
        {
          async rollbackToWasm() {
            const err = new Error("ContractIsPaused");
            err.retryable = false;
            throw err;
          },
        },
      );
      const result = await executeRollback(plan, { adapter, actor: ADMIN });
      assert.equal(result.status, "failed");
      assert.equal(result.attempts, 1);
      assert.equal(result.error.retryable, false);
    });

    it("retries transient errors with backoff then succeeds", async () => {
      const plan = buildRollbackPlan({ rollbackRecord: BASE_RECORD });
      const state = { live: "hash_new", calls: 0 };
      const backoffs = [];
      const adapter = makeAdapter(state, {
        async rollbackToWasm({ wasmHash }) {
          state.calls += 1;
          if (state.calls < 3) {
            const err = new Error("RPC timeout");
            err.retryable = true;
            throw err;
          }
          state.live = wasmHash;
        },
      });
      const result = await executeRollback(plan, {
        adapter,
        actor: ADMIN,
        maxAttempts: 3,
        backoffMs: 5,
        sleep: async (ms) => backoffs.push(ms),
      });
      assert.equal(result.status, "success");
      assert.equal(result.attempts, 3);
      assert.deepEqual(backoffs, [5, 10]);
    });

    it("fails closed after exhausting retries", async () => {
      const plan = buildRollbackPlan({ rollbackRecord: BASE_RECORD });
      const adapter = makeAdapter(
        { live: "hash_new" },
        {
          async rollbackToWasm() {
            const err = new Error("RPC down");
            err.retryable = true;
            throw err;
          },
        },
      );
      const result = await executeRollback(plan, { adapter, actor: ADMIN, maxAttempts: 2 });
      assert.equal(result.status, "failed");
      assert.equal(result.attempts, 2);
      assert.equal(result.error.retryable, true);
    });

    it("is idempotent when the target is already live", async () => {
      const plan = buildRollbackPlan({ rollbackRecord: BASE_RECORD });
      let rollbackCalled = false;
      const adapter = makeAdapter(
        { live: "hash_prev" },
        {
          async rollbackToWasm() {
            rollbackCalled = true;
          },
        },
      );
      const result = await executeRollback(plan, { adapter, actor: ADMIN });
      assert.equal(result.status, "already_rolled_back");
      assert.equal(result.verified, true);
      assert.equal(result.idempotent, true);
      assert.equal(rollbackCalled, false);
    });

    it("reports verification_failed when the live hash does not match after execution", async () => {
      const plan = buildRollbackPlan({ rollbackRecord: BASE_RECORD });
      let reads = 0;
      const adapter = makeAdapter(
        { live: "hash_new" },
        {
          async getLiveWasmHash() {
            reads += 1;
            return reads === 1 ? "hash_new" : "hash_unexpected";
          },
          async rollbackToWasm() {},
        },
      );
      const result = await executeRollback(plan, { adapter, actor: ADMIN });
      assert.equal(result.status, "verification_failed");
      assert.equal(result.verified, false);
      assert.equal(result.liveWasmHash, "hash_unexpected");
    });

    it("marks hash verification unavailable when the adapter cannot read the live hash", async () => {
      const plan = buildRollbackPlan({ rollbackRecord: BASE_RECORD });
      let called = false;
      const adapter = {
        async wasmBlobExists() {
          return true;
        },
        async rollbackToWasm() {
          called = true;
        },
      };
      const result = await executeRollback(plan, { adapter, actor: ADMIN });
      assert.equal(result.status, "success");
      assert.equal(result.hashVerification, "unavailable");
      assert.equal(called, true);
    });
  });

  // -------------------------------------------------------------------------
  describe("Post-rollback state preservation", () => {
    it("passes when invariants are preserved", async () => {
      const adapter = { async readInvariant() { return 42; } };
      const result = await verifyPostRollbackInvariants({}, { adapter, invariants: { promptCount: 42 } });
      assert.equal(result.ok, true);
      assert.deepEqual(result.checks, [{ name: "promptCount", status: "pass", expected: 42, actual: 42 }]);
    });

    it("fails when an invariant drifted", async () => {
      const adapter = { async readInvariant() { return 41; } };
      const result = await verifyPostRollbackInvariants({}, { adapter, invariants: { promptCount: 42 } });
      assert.equal(result.ok, false);
      assert.equal(result.checks[0].status, "fail");
    });

    it("skips checks when the adapter exposes no invariant reader", async () => {
      const result = await verifyPostRollbackInvariants({}, { adapter: {}, invariants: { promptCount: 42 } });
      assert.equal(result.ok, true);
      assert.equal(result.checks[0].status, "skipped");
    });
  });

  // -------------------------------------------------------------------------
  describe("stellar-cli adapter", () => {
    it("builds the upgrade invocation with the target hash", async () => {
      const calls = [];
      const adapter = createStellarCliAdapter({
        network: "testnet",
        source: "admin_main",
        exec: (cmd) => {
          calls.push(cmd);
          return "";
        },
      });
      await adapter.rollbackToWasm({ contractId: CONTRACT_ID, wasmHash: "hash_prev" });
      assert.match(calls[0], /stellar contract invoke --id .* --source admin_main --network testnet/);
      assert.match(calls[0], /upgrade --new_wasm_hash hash_prev/);
    });

    it("reports blob availability from the fetch exit status", async () => {
      const okAdapter = createStellarCliAdapter({ exec: () => "wasm" });
      assert.equal(await okAdapter.wasmBlobExists("hash_prev"), true);

      const missingAdapter = createStellarCliAdapter({
        exec: () => {
          throw new Error("not found");
        },
      });
      assert.equal(await missingAdapter.wasmBlobExists("hash_prev"), false);
    });
  });

  // -------------------------------------------------------------------------
  describe("CLI + reporting", () => {
    function writeRecord(extra = {}, filename = "rollback.json") {
      const dir = mkdtempSync(join(tmpdir(), "rollback-"));
      const path = join(dir, filename);
      writeFileSync(path, JSON.stringify({ ...BASE_RECORD, ...extra }));
      return path;
    }

    it("prints help and returns 0", async () => {
      assert.equal(await runCli(["--help"]), 0);
    });

    it("returns 2 for an unknown command", async () => {
      assert.equal(await runCli(["frobnicate"]), 2);
    });

    it("returns 2 when the rollback record is omitted", async () => {
      assert.equal(await runCli(["verify"]), 2);
    });

    it("verifies a ready plan and returns 0", async () => {
      const path = writeRecord();
      const code = await runCli(["verify", "--rollback-record", path, "--actor", "ops", "--role", "admin", "--json"]);
      assert.equal(code, 0);
    });

    it("returns 1 for an unauthorized verify", async () => {
      const path = writeRecord();
      const code = await runCli(["verify", "--rollback-record", path, "--actor", "viewer", "--role", "viewer"]);
      assert.equal(code, 1);
    });

    it("returns 1 for a record pointing at the already-live hash", async () => {
      const path = writeRecord({ live_wasm_hash: "hash_prev" });
      const code = await runCli(["verify", "--rollback-record", path, "--actor", "ops", "--role", "admin"]);
      assert.equal(code, 1);
    });

    it("emits parseable JSON from the readiness formatter", async () => {
      const plan = buildRollbackPlan({ rollbackRecord: BASE_RECORD });
      const report = await verifyRollbackReadiness(plan, { adapter: makeAdapter({ live: "hash_new" }), actor: ADMIN });
      const parsed = JSON.parse(formatReadinessReport(report, { json: true }));
      assert.equal(parsed.canRollback, true);
      assert.equal(parsed.targetWasmHash, "hash_prev");
    });

    it("self-check passes all scenarios", async () => {
      const lines = [];
      const code = await runSelfCheck({ log: (m) => lines.push(m), error: (m) => lines.push(m) });
      assert.equal(code, 0);
      assert.ok(lines.some((l) => l.includes("All rollback verification scenarios passed.")));
    });
  });
});
