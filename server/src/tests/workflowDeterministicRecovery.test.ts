import { describe, it, expect } from "vitest";
import {
  DeterministicWorkflowRunner,
  MAINTAINER_RECOVERY_SCOPE,
  MAINTAINER_RETRY_SCOPE,
  WorkflowRecoveryError,
  type WorkflowActor,
  type WorkflowStepDefinition,
  type WorkflowFaultRule,
} from "../services/workflowRecoveryHarness";

function createPurchaseWorkflowSteps(): WorkflowStepDefinition[] {
  return [
    {
      name: "RESERVE_BALANCE",
      hasExternalSideEffect: false,
      apply: ({ state }) => ({
        ...state,
        balanceReserved: true,
        reservedAmountStroops: Number(state.amountStroops ?? 0),
      }),
      compensate: ({ state }) => {
        state.balanceReserved = false;
        state.reservedAmountStroops = 0;
        state.reservationRolledBack = true;
      },
    },
    {
      name: "BROADCAST_SOROBAN_SETTLEMENT",
      hasExternalSideEffect: true,
      apply: ({ externalReference, state }) => ({
        ...state,
        settlementTxRef: externalReference,
        settledOnChain: true,
      }),
    },
    {
      name: "GRANT_ENTITLEMENT",
      hasExternalSideEffect: true,
      apply: ({ externalReference, state }) => ({
        ...state,
        entitlementRef: externalReference,
        entitlementGranted: true,
      }),
    },
  ];
}

const buyer: WorkflowActor = { actorId: "GBUYER_WALLET_001" };
const otherUser: WorkflowActor = { actorId: "GATTACKER_WALLET_999" };
const supportRetryAgent: WorkflowActor = {
  actorId: "support-ops-1",
  scopes: [MAINTAINER_RETRY_SCOPE],
};
const maintainer: WorkflowActor = {
  actorId: "maintainer-admin-1",
  scopes: [MAINTAINER_RECOVERY_SCOPE],
};

function runUninterruptedBaseline(idempotencyKey = "idem_purchase_baseline") {
  const runner = new DeterministicWorkflowRunner(createPurchaseWorkflowSteps());
  const { record } = runner.initiate({
    workflowType: "PROMPT_PURCHASE",
    idempotencyKey,
    actor: buyer,
    initialState: { promptId: "prompt_42", amountStroops: 15_000_000 },
  });
  return runner.execute(record.operationId, buyer);
}

describe("Deterministic Workflow Recovery (Issue #1116)", () => {
  describe("normal execution & idempotency", () => {
    it("executes all steps to RESOLVED with deterministic fingerprint and exactly-once external effects", () => {
      const run1 = runUninterruptedBaseline("idem_deterministic_1");
      const run2 = runUninterruptedBaseline("idem_deterministic_1");

      expect(run1.record.canonicalState).toBe("RESOLVED");
      expect(run1.fingerprint).toBe(run2.fingerprint);
      expect(run1.externalExecutions).toEqual({
        BROADCAST_SOROBAN_SETTLEMENT: 1,
        GRANT_ENTITLEMENT: 1,
      });
      expect(run1.record.state).toMatchObject({
        balanceReserved: true,
        settledOnChain: true,
        entitlementGranted: true,
      });
    });

    it("returns existing workflow on duplicate initiate with same idempotencyKey", () => {
      const runner = new DeterministicWorkflowRunner(createPurchaseWorkflowSteps());
      const first = runner.initiate({
        workflowType: "PROMPT_PURCHASE",
        idempotencyKey: "idem_dup_001",
        actor: buyer,
        initialState: { promptId: "p1", amountStroops: 5_000_000 },
      });
      const second = runner.initiate({
        workflowType: "PROMPT_PURCHASE",
        idempotencyKey: "idem_dup_001",
        actor: buyer,
        initialState: { promptId: "p1", amountStroops: 5_000_000 },
      });

      expect(first.isNew).toBe(true);
      expect(second.isNew).toBe(false);
      expect(second.record.operationId).toBe(first.record.operationId);
    });
  });

  describe("deterministic recovery across interruption boundaries", () => {
    it("recovers from PRE_DISPATCH_ERROR to identical baseline fingerprint", () => {
      const baseline = runUninterruptedBaseline("idem_pre_dispatch");
      const faults: WorkflowFaultRule[] = [
        {
          stepName: "BROADCAST_SOROBAN_SETTLEMENT",
          onAttempt: 1,
          kind: "PRE_DISPATCH_ERROR",
          message: "RPC endpoint temporarily unavailable",
        },
      ];
      const runner = new DeterministicWorkflowRunner(createPurchaseWorkflowSteps(), faults);
      const { record } = runner.initiate({
        workflowType: "PROMPT_PURCHASE",
        idempotencyKey: "idem_pre_dispatch",
        actor: buyer,
        initialState: { promptId: "prompt_42", amountStroops: 15_000_000 },
      });

      const interrupted = runner.execute(record.operationId, buyer);
      expect(interrupted.record.canonicalState).toBe("RETRYABLE");
      expect(interrupted.record.steps[0].status).toBe("COMMITTED");
      expect(interrupted.record.steps[1].status).toBe("FAILED");
      expect(interrupted.externalExecutions).toEqual({});

      const recovered = runner.retry(record.operationId, buyer);
      expect(recovered.record.canonicalState).toBe("RESOLVED");
      expect(recovered.record.retryCount).toBe(1);
      expect(recovered.fingerprint).toBe(baseline.fingerprint);
      expect(recovered.externalExecutions).toEqual({
        BROADCAST_SOROBAN_SETTLEMENT: 1,
        GRANT_ENTITLEMENT: 1,
      });
    });

    it("blocks blind retry on AMBIGUOUS_TIMEOUT and recovers without duplicate side effect after reconcile", () => {
      const baseline = runUninterruptedBaseline("idem_ambiguous_1");
      const faults: WorkflowFaultRule[] = [
        {
          stepName: "BROADCAST_SOROBAN_SETTLEMENT",
          onAttempt: 1,
          kind: "AMBIGUOUS_TIMEOUT",
          message: "ETIMEDOUT waiting for Soroban broadcast confirmation",
        },
      ];
      const runner = new DeterministicWorkflowRunner(createPurchaseWorkflowSteps(), faults);
      const { record } = runner.initiate({
        workflowType: "PROMPT_PURCHASE",
        idempotencyKey: "idem_ambiguous_1",
        actor: buyer,
        initialState: { promptId: "prompt_42", amountStroops: 15_000_000 },
      });

      const interrupted = runner.execute(record.operationId, buyer);
      expect(interrupted.record.canonicalState).toBe("RETRYABLE");
      expect(interrupted.record.steps[1].status).toBe("AMBIGUOUS");

      // Blind retry must be blocked while ambiguous
      expect(() => runner.retry(record.operationId, buyer)).toThrowError(
        WorkflowRecoveryError,
      );
      try {
        runner.retry(record.operationId, buyer);
      } catch (err) {
        expect((err as WorkflowRecoveryError).code).toBe(
          "WORKFLOW_AMBIGUOUS_REQUIRES_RECONCILE",
        );
      }

      // Reconcile against remote ledger confirms commit without re-executing
      const reconciled = runner.reconcileAmbiguousStep(record.operationId, buyer);
      expect(reconciled.record.steps[1].status).toBe("COMMITTED");

      // Resume remaining steps
      const finished = runner.retry(record.operationId, buyer);
      expect(finished.record.canonicalState).toBe("RESOLVED");
      expect(finished.fingerprint).toBe(baseline.fingerprint);
      expect(finished.externalExecutions).toEqual({
        BROADCAST_SOROBAN_SETTLEMENT: 1,
        GRANT_ENTITLEMENT: 1,
      });
    });

    it("recovers from POST_COMMIT_CRASH by replaying remote idempotent reference", () => {
      const baseline = runUninterruptedBaseline("idem_post_commit");
      const faults: WorkflowFaultRule[] = [
        {
          stepName: "GRANT_ENTITLEMENT",
          onAttempt: 1,
          kind: "POST_COMMIT_CRASH",
          message: "Process crashed before writing local checkpoint",
        },
      ];
      const runner = new DeterministicWorkflowRunner(createPurchaseWorkflowSteps(), faults);
      const { record } = runner.initiate({
        workflowType: "PROMPT_PURCHASE",
        idempotencyKey: "idem_post_commit",
        actor: buyer,
        initialState: { promptId: "prompt_42", amountStroops: 15_000_000 },
      });

      const crashed = runner.execute(record.operationId, buyer);
      expect(crashed.record.canonicalState).toBe("RETRYABLE");
      expect(crashed.record.steps[2].status).toBe("PENDING");
      expect(crashed.externalExecutions.GRANT_ENTITLEMENT).toBe(1);

      const recovered = runner.retry(record.operationId, buyer);
      expect(recovered.record.canonicalState).toBe("RESOLVED");
      expect(recovered.fingerprint).toBe(baseline.fingerprint);
      // Crucially, GRANT_ENTITLEMENT was NOT executed a second time
      expect(recovered.externalExecutions).toEqual({
        BROADCAST_SOROBAN_SETTLEMENT: 1,
        GRANT_ENTITLEMENT: 1,
      });
    });
  });

  describe("failure, rollback, and retry exhaustion paths", () => {
    it("rolls back reversible prior steps on NON_RETRYABLE_ERROR and marks workflow FAILED", () => {
      const faults: WorkflowFaultRule[] = [
        {
          stepName: "BROADCAST_SOROBAN_SETTLEMENT",
          onAttempt: 1,
          kind: "NON_RETRYABLE_ERROR",
          message: "Listing was revoked before settlement",
        },
      ];
      const runner = new DeterministicWorkflowRunner(createPurchaseWorkflowSteps(), faults);
      const { record } = runner.initiate({
        workflowType: "PROMPT_PURCHASE",
        idempotencyKey: "idem_rollback_1",
        actor: buyer,
        initialState: { promptId: "prompt_42", amountStroops: 15_000_000 },
      });

      const failed = runner.execute(record.operationId, buyer);
      expect(failed.record.canonicalState).toBe("FAILED");
      expect(failed.record.steps[0].status).toBe("ROLLED_BACK");
      expect(failed.record.steps[1].status).toBe("FAILED");
      expect(failed.record.state).toMatchObject({
        balanceReserved: false,
        reservedAmountStroops: 0,
        reservationRolledBack: true,
      });

      // Terminal FAILED workflow cannot be retried
      expect(() => runner.retry(record.operationId, buyer)).toThrowError(
        WorkflowRecoveryError,
      );
    });

    it("transitions to MANUALLY_REVIEWED when maxRetries is exhausted", () => {
      const faults: WorkflowFaultRule[] = [
        { stepName: "BROADCAST_SOROBAN_SETTLEMENT", onAttempt: 1, kind: "PRE_DISPATCH_ERROR" },
        { stepName: "BROADCAST_SOROBAN_SETTLEMENT", onAttempt: 2, kind: "PRE_DISPATCH_ERROR" },
        { stepName: "BROADCAST_SOROBAN_SETTLEMENT", onAttempt: 3, kind: "PRE_DISPATCH_ERROR" },
      ];
      const runner = new DeterministicWorkflowRunner(createPurchaseWorkflowSteps(), faults);
      const { record } = runner.initiate({
        workflowType: "PROMPT_PURCHASE",
        idempotencyKey: "idem_exhaust_1",
        actor: buyer,
        maxRetries: 2,
      });

      runner.execute(record.operationId, buyer);
      runner.retry(record.operationId, buyer); // retry #1
      runner.retry(record.operationId, buyer); // retry #2

      expect(() => runner.retry(record.operationId, buyer)).toThrowError(
        WorkflowRecoveryError,
      );
      const current = runner.getRecord(record.operationId)!;
      expect(current.canonicalState).toBe("MANUALLY_REVIEWED");
    });
  });

  describe("authorization paths", () => {
    it("denies unauthorized actors from initiating with another user's idempotency key or retrying", () => {
      const faults: WorkflowFaultRule[] = [
        { stepName: "BROADCAST_SOROBAN_SETTLEMENT", onAttempt: 1, kind: "PRE_DISPATCH_ERROR" },
      ];
      const runner = new DeterministicWorkflowRunner(createPurchaseWorkflowSteps(), faults);
      const { record } = runner.initiate({
        workflowType: "PROMPT_PURCHASE",
        idempotencyKey: "idem_auth_1",
        actor: buyer,
      });

      expect(() =>
        runner.initiate({
          workflowType: "PROMPT_PURCHASE",
          idempotencyKey: "idem_auth_1",
          actor: otherUser,
        }),
      ).toThrowError(WorkflowRecoveryError);

      runner.execute(record.operationId, buyer);

      expect(() => runner.retry(record.operationId, otherUser)).toThrowError(
        WorkflowRecoveryError,
      );

      // State remains intact and AUTH_DENIED is audited
      const inspected = runner.getRecord(record.operationId)!;
      expect(inspected.retryCount).toBe(0);
      expect(inspected.auditLog.some((e) => e.action === "AUTH_DENIED")).toBe(true);
    });

    it("allows support agent with recovery:retry to retry, but requires recovery:override for forceResolve", () => {
      const faults: WorkflowFaultRule[] = [
        { stepName: "BROADCAST_SOROBAN_SETTLEMENT", onAttempt: 1, kind: "PRE_DISPATCH_ERROR" },
        { stepName: "BROADCAST_SOROBAN_SETTLEMENT", onAttempt: 2, kind: "PRE_DISPATCH_ERROR" },
      ];
      const runner = new DeterministicWorkflowRunner(createPurchaseWorkflowSteps(), faults);
      const { record } = runner.initiate({
        workflowType: "PROMPT_PURCHASE",
        idempotencyKey: "idem_auth_maintainer",
        actor: buyer,
        maxRetries: 1,
      });

      runner.execute(record.operationId, buyer);
      // Support agent with recovery:retry can retry
      const afterSupportRetry = runner.retry(record.operationId, supportRetryAgent);
      expect(afterSupportRetry.record.retryCount).toBe(1);

      // Support agent WITHOUT recovery:override cannot forceResolve
      expect(() =>
        runner.forceResolve(
          record.operationId,
          supportRetryAgent,
          "MARK_RESOLVED",
          "unauthorized override",
        ),
      ).toThrowError(WorkflowRecoveryError);

      // Maintainer WITH recovery:override can forceResolve
      const resolved = runner.forceResolve(
        record.operationId,
        maintainer,
        "MARK_RESOLVED",
        "Confirmed settlement on Stellar explorer",
      );
      expect(resolved.record.canonicalState).toBe("RESOLVED");
      expect(
        resolved.record.auditLog.some(
          (e) =>
            e.action === "FORCE_RESOLVED" && e.actorId === maintainer.actorId,
        ),
      ).toBe(true);
    });
  });
});
