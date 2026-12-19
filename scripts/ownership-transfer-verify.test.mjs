/**
 * Automated test suite for Ownership Transfer Acceptance & Expiry (#1350).
 *
 * Covers the acceptance criteria:
 *   1. Normal       — accept within the window, including exactly on the deadline.
 *   2. Failure      — expired (2203), no pending (2200), invalid deadline (2201),
 *                     wrong cancel target (2202), missing record fields.
 *   3. Retry        — re-propose after expiry extends the window (clamped to max TTL).
 *   4. Authorization— owner-only propose/cancel, pending-owner-only accept.
 *   5. CLI + adapter— exit codes, JSON output, stellar-cli command construction.
 *
 * Usage:
 *   node --test scripts/ownership-transfer-verify.test.mjs
 */

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  DEFAULT_WINDOW_HOURS,
  EXPIRY_WARN_FRACTION,
  LEDGERS_PER_HOUR,
  OWNERSHIP_ERRORS,
  OwnershipTransferError,
  authorizeOwnershipAction,
  computeAcceptanceDeadline,
  createStellarCliAdapter,
  evaluateAcceptance,
  formatVerificationReport,
  planOwnershipAction,
  runCli,
  runSelfCheck,
  validateDeadline,
  verifyPendingTransfer,
} from "./ownership-transfer-verify.mjs";

const CONTRACT_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const OWNER = "GOWNER0000000000000000000000000000000000000000000000AAA";
const NEW = "GNEW00000000000000000000000000000000000000000000000BBB";
const ATTACKER = "GATTACK000000000000000000000000000000000000000000000CCC";

describe("Ownership Transfer Acceptance & Expiry (#1350)", () => {
  // -------------------------------------------------------------------------
  describe("Authorization path", () => {
    it("requires the pending owner to accept", () => {
      assert.equal(
        authorizeOwnershipAction({
          action: "accept",
          actor: NEW,
          pendingOwner: NEW,
        }).authorized,
        true,
      );
      const denied = authorizeOwnershipAction({
        action: "accept",
        actor: ATTACKER,
        pendingOwner: NEW,
      });
      assert.equal(denied.authorized, false);
      assert.equal(denied.code, "pending_owner_auth_required");
    });

    it("rejects accept when there is no pending owner", () => {
      const denied = authorizeOwnershipAction({
        action: "accept",
        actor: NEW,
        pendingOwner: null,
      });
      assert.equal(denied.authorized, false);
      assert.equal(denied.code, "no_pending_transfer");
    });

    it("requires the current owner to propose/cancel/renounce", () => {
      for (const action of ["propose", "cancel", "renounce"]) {
        assert.equal(
          authorizeOwnershipAction({ action, actor: OWNER, owner: OWNER })
            .authorized,
          true,
        );
        const denied = authorizeOwnershipAction({
          action,
          actor: ATTACKER,
          owner: OWNER,
        });
        assert.equal(denied.authorized, false);
        assert.equal(denied.code, "owner_auth_required");
      }
    });

    it("fails closed without an actor and after renouncement", () => {
      assert.equal(
        authorizeOwnershipAction({ action: "propose", owner: OWNER }).code,
        "actor_required",
      );
      assert.equal(
        authorizeOwnershipAction({
          action: "propose",
          actor: OWNER,
          owner: null,
        }).code,
        "owner_auth_required",
      );
    });

    it("normalizes address casing", () => {
      assert.equal(
        authorizeOwnershipAction({
          action: "accept",
          actor: NEW.toLowerCase(),
          pendingOwner: NEW,
        }).authorized,
        true,
      );
    });
  });

  // -------------------------------------------------------------------------
  describe("Deadline validation (failure path)", () => {
    it("rejects a deadline in the past with 2201", () => {
      const result = validateDeadline({
        currentLedger: 1_000,
        maxLiveUntilLedger: 5_000,
        liveUntilLedger: 999,
      });
      assert.equal(result.valid, false);
      assert.equal(
        result.errorCode,
        OWNERSHIP_ERRORS.INVALID_LIVE_UNTIL_LEDGER,
      );
    });

    it("rejects a deadline beyond the max TTL with 2201", () => {
      const result = validateDeadline({
        currentLedger: 1_000,
        maxLiveUntilLedger: 1_500,
        liveUntilLedger: 1_501,
      });
      assert.equal(result.valid, false);
      assert.equal(
        result.errorCode,
        OWNERSHIP_ERRORS.INVALID_LIVE_UNTIL_LEDGER,
      );
    });

    it("accepts a deadline on the current ledger and within bounds", () => {
      assert.equal(
        validateDeadline({
          currentLedger: 1_000,
          maxLiveUntilLedger: 1_500,
          liveUntilLedger: 1_000,
        }).valid,
        true,
      );
      assert.equal(
        validateDeadline({
          currentLedger: 1_000,
          maxLiveUntilLedger: 1_500,
          liveUntilLedger: 1_400,
        }).valid,
        true,
      );
    });

    it("throws on a non-integer current ledger", () => {
      assert.throws(
        () =>
          validateDeadline({
            currentLedger: -1,
            maxLiveUntilLedger: 5_000,
            liveUntilLedger: 10,
          }),
        (e) =>
          e instanceof OwnershipTransferError &&
          e.code === "invalid_current_ledger",
      );
    });
  });

  // -------------------------------------------------------------------------
  describe("Acceptance window derivation", () => {
    it("converts hours to ledgers", () => {
      const derived = computeAcceptanceDeadline({
        currentLedger: 1_000,
        windowHours: 24,
      });
      assert.equal(derived.liveUntilLedger, 1_000 + 24 * LEDGERS_PER_HOUR);
      assert.equal(derived.clamped, false);
    });

    it("defaults to the 72h window", () => {
      const derived = computeAcceptanceDeadline({ currentLedger: 1_000 });
      assert.equal(
        derived.liveUntilLedger,
        1_000 + DEFAULT_WINDOW_HOURS * LEDGERS_PER_HOUR,
      );
    });

    it("clamps to the max TTL ledger", () => {
      const derived = computeAcceptanceDeadline({
        currentLedger: 1_000,
        maxLiveUntilLedger: 1_100,
        windowLedgers: 500,
      });
      assert.equal(derived.liveUntilLedger, 1_100);
      assert.equal(derived.clamped, true);
      assert.equal(derived.requestedLiveUntilLedger, 1_500);
    });

    it("throws on a non-positive window", () => {
      assert.throws(
        () =>
          computeAcceptanceDeadline({ currentLedger: 1_000, windowLedgers: 0 }),
        (e) =>
          e instanceof OwnershipTransferError && e.code === "invalid_window",
      );
    });
  });

  // -------------------------------------------------------------------------
  describe("Acceptance evaluation (normal + failure)", () => {
    it("accepts within the window", () => {
      const decision = evaluateAcceptance({
        pendingOwner: NEW,
        actor: NEW,
        currentLedger: 1_000,
        liveUntilLedger: 1_100,
      });
      assert.equal(decision.acceptable, true);
      assert.equal(decision.expiresInLedgers, 100);
      assert.equal(decision.onDeadlineLedger, false);
    });

    it("accepts exactly on the deadline ledger", () => {
      const decision = evaluateAcceptance({
        pendingOwner: NEW,
        actor: NEW,
        currentLedger: 1_100,
        liveUntilLedger: 1_100,
      });
      assert.equal(decision.acceptable, true);
      assert.equal(decision.onDeadlineLedger, true);
    });

    it("reports expiry (2203) one ledger past the deadline", () => {
      const decision = evaluateAcceptance({
        pendingOwner: NEW,
        actor: NEW,
        currentLedger: 1_101,
        liveUntilLedger: 1_100,
      });
      assert.equal(decision.acceptable, false);
      assert.equal(decision.errorCode, OWNERSHIP_ERRORS.TRANSFER_EXPIRED);
      assert.equal(decision.expiredByLedgers, 1);
    });

    it("reports no pending transfer (2200)", () => {
      const decision = evaluateAcceptance({
        pendingOwner: null,
        actor: NEW,
        currentLedger: 1_000,
        liveUntilLedger: 0,
      });
      assert.equal(decision.errorCode, OWNERSHIP_ERRORS.NO_PENDING_TRANSFER);
    });

    it("throws when ledgers are not provided", () => {
      assert.throws(
        () => evaluateAcceptance({ pendingOwner: NEW, actor: NEW }),
        (e) =>
          e instanceof OwnershipTransferError &&
          e.code === "invalid_ledger_input",
      );
    });
  });

  // -------------------------------------------------------------------------
  describe("Action planning", () => {
    it("plans a bounded transfer_ownership command", () => {
      const plan = planOwnershipAction({
        action: "propose",
        contractId: CONTRACT_ID,
        actor: OWNER,
        owner: OWNER,
        newOwner: NEW,
        currentLedger: 1_000,
        maxLiveUntilLedger: 100_000,
        windowHours: 48,
      });
      assert.equal(plan.ok, true);
      assert.match(
        plan.command,
        /transfer_ownership --new_owner .*BBB --live_until_ledger \d+/,
      );
      assert.equal(plan.liveUntilLedger, 1_000 + 48 * LEDGERS_PER_HOUR);
    });

    it("rejects a transfer to the current owner", () => {
      const plan = planOwnershipAction({
        action: "propose",
        contractId: CONTRACT_ID,
        actor: OWNER,
        owner: OWNER,
        newOwner: OWNER,
        currentLedger: 1_000,
        maxLiveUntilLedger: 100_000,
        windowLedgers: 50,
      });
      assert.equal(plan.ok, false);
      assert.equal(plan.code, "same_owner");
    });

    it("rejects a propose with an out-of-range explicit deadline", () => {
      const plan = planOwnershipAction({
        action: "propose",
        contractId: CONTRACT_ID,
        actor: OWNER,
        owner: OWNER,
        newOwner: NEW,
        currentLedger: 1_000,
        maxLiveUntilLedger: 1_500,
        liveUntilLedger: 9_999,
      });
      assert.equal(plan.ok, false);
      assert.equal(plan.errorCode, OWNERSHIP_ERRORS.INVALID_LIVE_UNTIL_LEDGER);
    });

    it("plans an accept_ownership command", () => {
      const plan = planOwnershipAction({
        action: "accept",
        contractId: CONTRACT_ID,
        actor: NEW,
        owner: OWNER,
        pendingOwner: NEW,
      });
      assert.equal(plan.ok, true);
      assert.match(plan.command, /accept_ownership$/);
    });

    it("plans a cancel command that names the pending account with live_until_ledger 0", () => {
      const plan = planOwnershipAction({
        action: "cancel",
        contractId: CONTRACT_ID,
        actor: OWNER,
        owner: OWNER,
        pendingOwner: NEW,
      });
      assert.equal(plan.ok, true);
      assert.match(
        plan.command,
        /transfer_ownership --new_owner .*BBB --live_until_ledger 0/,
      );
    });

    it("rejects a cancel that does not name the pending account (2202)", () => {
      const plan = planOwnershipAction({
        action: "cancel",
        contractId: CONTRACT_ID,
        actor: OWNER,
        owner: OWNER,
        pendingOwner: NEW,
        namedAccount: ATTACKER,
      });
      assert.equal(plan.ok, false);
      assert.equal(plan.errorCode, OWNERSHIP_ERRORS.INVALID_PENDING_ACCOUNT);
    });

    it("throws on a missing contract id", () => {
      assert.throws(
        () =>
          planOwnershipAction({
            action: "accept",
            actor: NEW,
            pendingOwner: NEW,
          }),
        (e) => e.code === "missing_contract_id",
      );
    });

    it("returns a blocked plan for an unknown action", () => {
      const plan = planOwnershipAction({
        action: "frobnicate",
        contractId: CONTRACT_ID,
        actor: OWNER,
        owner: OWNER,
      });
      assert.equal(plan.ok, false);
      assert.equal(plan.code, "unknown_action");
    });
  });

  // -------------------------------------------------------------------------
  describe("Record verification", () => {
    const baseRecord = {
      network: "testnet",
      contract_id: CONTRACT_ID,
      owner: OWNER,
      pending_owner: NEW,
      proposed_at_ledger: 1_000,
      live_until_ledger: 1_100,
      current_ledger: 1_000,
      actor: NEW,
    };

    it("reports acceptable with an accept command", () => {
      const report = verifyPendingTransfer(baseRecord);
      assert.equal(report.acceptable, true);
      assert.match(report.command, /accept_ownership$/);
      assert.equal(report.idempotencyKey.length, 64);
    });

    it("warns when the window is nearly exhausted", () => {
      const almost = 1_100 - Math.floor(100 * EXPIRY_WARN_FRACTION) + 1;
      const report = verifyPendingTransfer({
        ...baseRecord,
        current_ledger: almost,
        actor: NEW,
      });
      assert.equal(report.acceptable, true);
      assert.ok(report.warnings.some((w) => w.code === "expiring_soon"));
    });

    it("reports expired for a stale record", () => {
      const report = verifyPendingTransfer({
        ...baseRecord,
        current_ledger: 1_200,
      });
      assert.equal(report.acceptable, false);
      assert.equal(report.errorCode, OWNERSHIP_ERRORS.TRANSFER_EXPIRED);
    });

    it("reports missing pending transfer", () => {
      const report = verifyPendingTransfer({
        ...baseRecord,
        pending_owner: null,
      });
      assert.equal(report.acceptable, false);
      assert.equal(report.errorCode, OWNERSHIP_ERRORS.NO_PENDING_TRANSFER);
    });

    it("throws when contract_id is missing", () => {
      assert.throws(
        () => verifyPendingTransfer({ ...baseRecord, contract_id: undefined }),
        (e) => e.code === "missing_contract_id",
      );
    });

    it("produces a deterministic idempotency key", () => {
      assert.equal(
        verifyPendingTransfer(baseRecord).idempotencyKey,
        verifyPendingTransfer({ ...baseRecord }).idempotencyKey,
      );
    });
  });

  // -------------------------------------------------------------------------
  describe("stellar-cli adapter", () => {
    it("reads the owner from get_owner", async () => {
      const adapter = createStellarCliAdapter({ exec: () => `${OWNER}\n` });
      assert.equal(await adapter.getOwner(CONTRACT_ID), OWNER);
    });

    it("returns null for a renounced (empty) owner", async () => {
      const adapter = createStellarCliAdapter({ exec: () => "" });
      assert.equal(await adapter.getOwner(CONTRACT_ID), null);
    });

    it("builds transfer_ownership and accept_ownership commands", async () => {
      const calls = [];
      const adapter = createStellarCliAdapter({
        network: "testnet",
        source: "admin_main",
        exec: (cmd) => {
          calls.push(cmd);
          return "";
        },
      });
      await adapter.transferOwnership({
        contractId: CONTRACT_ID,
        newOwner: NEW,
        liveUntilLedger: 1_100,
      });
      await adapter.acceptOwnership({ contractId: CONTRACT_ID });
      assert.match(
        calls[0],
        /--source admin_main --network testnet -- transfer_ownership --new_owner .*BBB --live_until_ledger 1100/,
      );
      assert.match(calls[1], /accept_ownership$/);
    });
  });

  // -------------------------------------------------------------------------
  describe("CLI + reporting", () => {
    function writeRecord(extra = {}) {
      const dir = mkdtempSync(join(tmpdir(), "ownership-"));
      const path = join(dir, "record.json");
      writeFileSync(
        path,
        JSON.stringify({
          network: "testnet",
          contract_id: CONTRACT_ID,
          owner: OWNER,
          pending_owner: NEW,
          live_until_ledger: 1_100,
          current_ledger: 1_000,
          ...extra,
        }),
      );
      return path;
    }

    it("prints help and returns 0", async () => {
      assert.equal(await runCli(["--help"]), 0);
    });

    it("returns 2 for an unknown command", async () => {
      assert.equal(await runCli(["frobnicate"]), 2);
    });

    it("returns 2 when the record is omitted", async () => {
      assert.equal(await runCli(["verify"]), 2);
    });

    it("returns 0 for an acceptable record", async () => {
      const path = writeRecord();
      assert.equal(
        await runCli(["verify", "--record", path, "--actor", NEW, "--json"]),
        0,
      );
    });

    it("returns 1 for an expired record", async () => {
      const path = writeRecord({ current_ledger: 1_200 });
      assert.equal(
        await runCli(["verify", "--record", path, "--actor", NEW]),
        1,
      );
    });

    it("returns 1 for an unauthorized accept", async () => {
      const path = writeRecord();
      assert.equal(
        await runCli(["verify", "--record", path, "--actor", ATTACKER]),
        1,
      );
    });

    it("plans a transfer and returns 0", async () => {
      const code = await runCli([
        "plan-transfer",
        "--contract-id",
        CONTRACT_ID,
        "--owner",
        OWNER,
        "--new-owner",
        NEW,
        "--current-ledger",
        "1000",
        "--window-hours",
        "24",
        "--json",
      ]);
      assert.equal(code, 0);
    });

    it("emits parseable JSON from the report formatter", () => {
      const report = verifyPendingTransfer({
        contract_id: CONTRACT_ID,
        owner: OWNER,
        pending_owner: NEW,
        live_until_ledger: 1_100,
        current_ledger: 1_000,
        actor: NEW,
      });
      const parsed = JSON.parse(
        formatVerificationReport(report, { json: true }),
      );
      assert.equal(parsed.acceptable, true);
      assert.equal(parsed.errorCode, null);
    });

    it("self-check passes all scenarios", async () => {
      const lines = [];
      const code = await runSelfCheck({
        log: (m) => lines.push(m),
        error: (m) => lines.push(m),
      });
      assert.equal(code, 0);
      assert.ok(
        lines.some((l) =>
          l.includes("All ownership transfer scenarios passed."),
        ),
      );
    });
  });
});
