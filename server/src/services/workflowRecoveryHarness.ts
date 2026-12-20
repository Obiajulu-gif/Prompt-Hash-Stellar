/**
 * Deterministic workflow recovery harness for interrupted multi-step workflows (Issue #1116).
 *
 * Models multi-step marketplace workflows (prompt purchase, prompt publish,
 * escrow release, entitlement fulfillment) with durable step checkpoints,
 * deterministic external side-effect references, fault injection, retry/resume,
 * compensating rollback, and role/ownership authorization checks.
 *
 * Pure in-memory state machine: safe to run in CI and unit tests without
 * MongoDB or live Soroban RPC, while preserving the canonical recovery states
 * defined by `OperationRecoveryService` (`PENDING | RETRYABLE | FAILED | RESOLVED | MANUALLY_REVIEWED`).
 */

import { createHash } from "node:crypto";
import { canonicalJson } from "./canonicalSerialization";

export type WorkflowCanonicalState =
  | "PENDING"
  | "RETRYABLE"
  | "FAILED"
  | "RESOLVED"
  | "MANUALLY_REVIEWED";

export type WorkflowType =
  | "PROMPT_PURCHASE"
  | "PROMPT_PUBLISH"
  | "ESCROW_RELEASE"
  | "ENTITLEMENT_SYNC";

export type FaultKind =
  | "PRE_DISPATCH_ERROR"
  | "AMBIGUOUS_TIMEOUT"
  | "POST_COMMIT_CRASH"
  | "NON_RETRYABLE_ERROR";

export interface WorkflowFaultRule {
  /** Step name where the fault triggers. */
  stepName: string;
  /** 1-based attempt number on which the fault fires. */
  onAttempt: number;
  kind: FaultKind;
  message?: string;
}

export interface WorkflowActor {
  actorId: string;
  roles?: readonly string[];
  scopes?: readonly string[];
}

export interface WorkflowStepDefinition {
  name: string;
  /** True when the step crosses an external boundary (e.g. Soroban broadcast). */
  hasExternalSideEffect?: boolean;
  /**
   * Optional compensating rollback invoked when a later step fails
   * non-retryably and this step committed a reversible local reservation.
   */
  compensate?: (ctx: {
    operationId: string;
    externalReference: string;
    state: Record<string, unknown>;
  }) => void;
  /** Pure deterministic state mutation applied when the step executes. */
  apply: (ctx: {
    operationId: string;
    externalReference: string;
    attempt: number;
    state: Record<string, unknown>;
  }) => Record<string, unknown>;
}

export interface WorkflowStepCheckpoint {
  stepName: string;
  status: "PENDING" | "COMMITTED" | "AMBIGUOUS" | "FAILED" | "ROLLED_BACK";
  attempts: number;
  externalReference: string;
  lastError?: string;
}

export interface WorkflowAuditEntry {
  action:
    | "INITIATED"
    | "STEP_COMMITTED"
    | "STEP_FAILED"
    | "STEP_AMBIGUOUS"
    | "RETRIED"
    | "RECONCILED_COMMITTED"
    | "ROLLED_BACK"
    | "FORCE_RESOLVED"
    | "AUTH_DENIED";
  actorId: string;
  stepName?: string;
  detail?: string;
}

export interface WorkflowRecord {
  operationId: string;
  workflowType: WorkflowType;
  idempotencyKey: string;
  ownerId: string;
  canonicalState: WorkflowCanonicalState;
  currentStepIndex: number;
  retryCount: number;
  maxRetries: number;
  steps: WorkflowStepCheckpoint[];
  state: Record<string, unknown>;
  auditLog: WorkflowAuditEntry[];
}

export interface WorkflowExecutionResult {
  record: WorkflowRecord;
  fingerprint: string;
  externalExecutions: Record<string, number>;
}

export type WorkflowRecoveryErrorCode =
  | "WORKFLOW_NOT_FOUND"
  | "WORKFLOW_UNAUTHORIZED"
  | "WORKFLOW_INVALID_STATE"
  | "WORKFLOW_AMBIGUOUS_REQUIRES_RECONCILE"
  | "WORKFLOW_MAX_RETRIES_EXCEEDED";

export class WorkflowRecoveryError extends Error {
  constructor(
    readonly code: WorkflowRecoveryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkflowRecoveryError";
  }
}

export const MAINTAINER_RECOVERY_SCOPE = "recovery:override";
export const MAINTAINER_RETRY_SCOPE = "recovery:retry";

function deterministicOperationId(
  workflowType: WorkflowType,
  idempotencyKey: string,
): string {
  const digest = createHash("sha256")
    .update(`${workflowType}:${idempotencyKey}`)
    .digest("hex");
  return `wf_${digest.slice(0, 20)}`;
}

function deterministicExternalRef(
  operationId: string,
  stepName: string,
): string {
  const digest = createHash("sha256")
    .update(`${operationId}:${stepName}`)
    .digest("hex");
  return `ext_${digest.slice(0, 24)}`;
}

/**
 * Computes a deterministic SHA-256 fingerprint of the business outcome and
 * committed step references (independent of wall-clock timestamps).
 */
export function computeWorkflowStateFingerprint(record: WorkflowRecord): string {
  const canonicalPayload = {
    operationId: record.operationId,
    workflowType: record.workflowType,
    idempotencyKey: record.idempotencyKey,
    ownerId: record.ownerId,
    canonicalState: record.canonicalState,
    steps: record.steps.map((s) => ({
      stepName: s.stepName,
      status: s.status,
      externalReference: s.externalReference,
    })),
    state: record.state,
  };
  return createHash("sha256").update(canonicalJson(canonicalPayload)).digest("hex");
}

function isAuthorizedToRetry(record: WorkflowRecord, actor: WorkflowActor): boolean {
  if (actor.actorId.toLowerCase() === record.ownerId.toLowerCase()) {
    return true;
  }
  const scopes = actor.scopes ?? [];
  return (
    scopes.includes(MAINTAINER_RETRY_SCOPE) ||
    scopes.includes(MAINTAINER_RECOVERY_SCOPE)
  );
}

function isAuthorizedToOverride(actor: WorkflowActor): boolean {
  const scopes = actor.scopes ?? [];
  return scopes.includes(MAINTAINER_RECOVERY_SCOPE);
}

/**
 * Deterministic in-memory workflow runner that simulates durable checkpoints,
 * external idempotent side-effect ledgers, fault injection, and recovery.
 */
export class DeterministicWorkflowRunner {
  private readonly records = new Map<string, WorkflowRecord>();
  private readonly byIdempotencyKey = new Map<string, string>();
  /** Tracks remote side-effect ledger keyed by `externalReference`. */
  private readonly remoteLedger = new Map<
    string,
    { committed: boolean; executions: number; output: Record<string, unknown> }
  >();
  private readonly definitions: readonly WorkflowStepDefinition[];
  private readonly faults: WorkflowFaultRule[];

  constructor(
    definitions: readonly WorkflowStepDefinition[],
    faults: readonly WorkflowFaultRule[] = [],
  ) {
    if (definitions.length === 0) {
      throw new Error("Workflow must define at least one step");
    }
    this.definitions = definitions;
    this.faults = [...faults];
  }

  /**
   * Initiate a workflow idempotently. Repeated calls with the same
   * `idempotencyKey` return the existing workflow record without duplicating it.
   */
  initiate(params: {
    workflowType: WorkflowType;
    idempotencyKey: string;
    actor: WorkflowActor;
    initialState?: Record<string, unknown>;
    maxRetries?: number;
  }): { record: WorkflowRecord; isNew: boolean } {
    const existingId = this.byIdempotencyKey.get(params.idempotencyKey);
    if (existingId) {
      const existing = this.records.get(existingId)!;
      if (existing.ownerId.toLowerCase() !== params.actor.actorId.toLowerCase()) {
        existing.auditLog.push({
          action: "AUTH_DENIED",
          actorId: params.actor.actorId,
          detail: "Idempotency key belongs to another principal",
        });
        throw new WorkflowRecoveryError(
          "WORKFLOW_UNAUTHORIZED",
          "Caller is not authorized to access this workflow idempotency key",
        );
      }
      return { record: existing, isNew: false };
    }

    const operationId = deterministicOperationId(
      params.workflowType,
      params.idempotencyKey,
    );
    const steps: WorkflowStepCheckpoint[] = this.definitions.map((def) => ({
      stepName: def.name,
      status: "PENDING",
      attempts: 0,
      externalReference: deterministicExternalRef(operationId, def.name),
    }));

    const record: WorkflowRecord = {
      operationId,
      workflowType: params.workflowType,
      idempotencyKey: params.idempotencyKey,
      ownerId: params.actor.actorId.toLowerCase(),
      canonicalState: "PENDING",
      currentStepIndex: 0,
      retryCount: 0,
      maxRetries: params.maxRetries ?? 3,
      steps,
      state: structuredClone(params.initialState ?? {}),
      auditLog: [
        {
          action: "INITIATED",
          actorId: params.actor.actorId.toLowerCase(),
        },
      ],
    };

    this.records.set(operationId, record);
    this.byIdempotencyKey.set(params.idempotencyKey, operationId);
    return { record, isNew: true };
  }

  /**
   * Execute or continue a workflow until it either resolves, encounters a
   * fault, or stops on an ambiguous external boundary.
   */
  execute(operationId: string, actor: WorkflowActor): WorkflowExecutionResult {
    const record = this.getOrThrow(operationId);
    if (!isAuthorizedToRetry(record, actor)) {
      record.auditLog.push({
        action: "AUTH_DENIED",
        actorId: actor.actorId,
        detail: "Unauthorized execute attempt",
      });
      throw new WorkflowRecoveryError(
        "WORKFLOW_UNAUTHORIZED",
        `Actor ${actor.actorId} is not authorized to execute ${operationId}`,
      );
    }

    if (record.canonicalState === "RESOLVED") {
      return this.snapshot(record);
    }

    if (record.canonicalState === "FAILED" || record.canonicalState === "MANUALLY_REVIEWED") {
      throw new WorkflowRecoveryError(
        "WORKFLOW_INVALID_STATE",
        `Workflow ${operationId} is in terminal state ${record.canonicalState}`,
      );
    }

    const currentStep = record.steps[record.currentStepIndex];
    if (currentStep && currentStep.status === "AMBIGUOUS") {
      throw new WorkflowRecoveryError(
        "WORKFLOW_AMBIGUOUS_REQUIRES_RECONCILE",
        `Step ${currentStep.stepName} has ambiguous external outcome; reconcile before retrying`,
      );
    }

    for (let i = record.currentStepIndex; i < this.definitions.length; i += 1) {
      const def = this.definitions[i];
      const cp = record.steps[i];
      record.currentStepIndex = i;

      if (cp.status === "COMMITTED") {
        continue;
      }

      cp.attempts += 1;
      const fault = this.faults.find(
        (f) => f.stepName === def.name && f.onAttempt === cp.attempts,
      );

      if (fault?.kind === "PRE_DISPATCH_ERROR") {
        cp.status = "FAILED";
        cp.lastError = fault.message ?? `Transient pre-dispatch failure at ${def.name}`;
        record.canonicalState = "RETRYABLE";
        record.auditLog.push({
          action: "STEP_FAILED",
          actorId: actor.actorId,
          stepName: def.name,
          detail: cp.lastError,
        });
        return this.snapshot(record);
      }

      if (fault?.kind === "NON_RETRYABLE_ERROR") {
        cp.status = "FAILED";
        cp.lastError = fault.message ?? `Non-retryable validation failure at ${def.name}`;
        this.rollbackCommittedSteps(record, i - 1, actor.actorId);
        record.canonicalState = "FAILED";
        record.auditLog.push({
          action: "STEP_FAILED",
          actorId: actor.actorId,
          stepName: def.name,
          detail: cp.lastError,
        });
        return this.snapshot(record);
      }

      // Check idempotent remote ledger before applying external side effect.
      let nextState: Record<string, unknown>;
      if (def.hasExternalSideEffect) {
        const existingRemote = this.remoteLedger.get(cp.externalReference);
        if (existingRemote?.committed) {
          // Remote already committed — replay result without re-executing!
          nextState = structuredClone(existingRemote.output);
        } else {
          nextState = def.apply({
            operationId: record.operationId,
            externalReference: cp.externalReference,
            attempt: cp.attempts,
            state: structuredClone(record.state),
          });
          this.remoteLedger.set(cp.externalReference, {
            committed: true,
            executions: (existingRemote?.executions ?? 0) + 1,
            output: structuredClone(nextState),
          });
        }
      } else {
        nextState = def.apply({
          operationId: record.operationId,
          externalReference: cp.externalReference,
          attempt: cp.attempts,
          state: structuredClone(record.state),
        });
      }

      if (fault?.kind === "AMBIGUOUS_TIMEOUT") {
        // Remote side effect may have committed, but response was lost.
        cp.status = "AMBIGUOUS";
        cp.lastError = fault.message ?? `Timeout waiting for response at ${def.name}`;
        record.canonicalState = "RETRYABLE";
        record.auditLog.push({
          action: "STEP_AMBIGUOUS",
          actorId: actor.actorId,
          stepName: def.name,
          detail: cp.lastError,
        });
        return this.snapshot(record);
      }

      if (fault?.kind === "POST_COMMIT_CRASH") {
        // Remote committed, but local checkpoint save crashed before persisting.
        cp.status = "PENDING";
        cp.lastError = fault.message ?? `Process crashed before checkpoint save at ${def.name}`;
        record.canonicalState = "RETRYABLE";
        record.auditLog.push({
          action: "STEP_FAILED",
          actorId: actor.actorId,
          stepName: def.name,
          detail: cp.lastError,
        });
        return this.snapshot(record);
      }

      record.state = nextState;
      cp.status = "COMMITTED";
      cp.lastError = undefined;
      record.auditLog.push({
        action: "STEP_COMMITTED",
        actorId: actor.actorId,
        stepName: def.name,
      });
    }

    record.canonicalState = "RESOLVED";
    return this.snapshot(record);
  }

  /**
   * Reconciles an AMBIGUOUS step against the remote ledger before resuming.
   * If the remote ledger confirms the reference committed, the local checkpoint
   * is promoted to COMMITTED without re-dispatching the side effect.
   */
  reconcileAmbiguousStep(
    operationId: string,
    actor: WorkflowActor,
  ): WorkflowExecutionResult {
    const record = this.getOrThrow(operationId);
    if (!isAuthorizedToRetry(record, actor)) {
      record.auditLog.push({
        action: "AUTH_DENIED",
        actorId: actor.actorId,
        detail: "Unauthorized reconcile attempt",
      });
      throw new WorkflowRecoveryError(
        "WORKFLOW_UNAUTHORIZED",
        `Actor ${actor.actorId} is not authorized to reconcile ${operationId}`,
      );
    }

    const cp = record.steps[record.currentStepIndex];
    if (!cp || cp.status !== "AMBIGUOUS") {
      throw new WorkflowRecoveryError(
        "WORKFLOW_INVALID_STATE",
        `No ambiguous step to reconcile for ${operationId}`,
      );
    }

    const remote = this.remoteLedger.get(cp.externalReference);
    if (remote?.committed) {
      record.state = structuredClone(remote.output);
      cp.status = "COMMITTED";
      cp.lastError = undefined;
      record.currentStepIndex = Math.min(
        record.currentStepIndex + 1,
        record.steps.length - 1,
      );
      record.auditLog.push({
        action: "RECONCILED_COMMITTED",
        actorId: actor.actorId,
        stepName: cp.stepName,
        detail: `Confirmed via remote reference ${cp.externalReference}`,
      });
    } else {
      cp.status = "FAILED";
      record.auditLog.push({
        action: "STEP_FAILED",
        actorId: actor.actorId,
        stepName: cp.stepName,
        detail: "Remote reference not found; safe to retry",
      });
    }

    return this.snapshot(record);
  }

  /**
   * Deterministically retries a RETRYABLE workflow after incrementing retryCount.
   * Enforces maxRetries and transitions exhausted workflows to MANUALLY_REVIEWED.
   */
  retry(operationId: string, actor: WorkflowActor): WorkflowExecutionResult {
    const record = this.getOrThrow(operationId);
    if (!isAuthorizedToRetry(record, actor)) {
      record.auditLog.push({
        action: "AUTH_DENIED",
        actorId: actor.actorId,
        detail: "Unauthorized retry attempt",
      });
      throw new WorkflowRecoveryError(
        "WORKFLOW_UNAUTHORIZED",
        `Actor ${actor.actorId} is not authorized to retry ${operationId}`,
      );
    }

    if (record.canonicalState === "RESOLVED") {
      return this.snapshot(record);
    }

    if (record.canonicalState !== "RETRYABLE" && record.canonicalState !== "PENDING") {
      throw new WorkflowRecoveryError(
        "WORKFLOW_INVALID_STATE",
        `Workflow ${operationId} cannot be retried from state ${record.canonicalState}`,
      );
    }

    const cp = record.steps[record.currentStepIndex];
    if (cp?.status === "AMBIGUOUS") {
      throw new WorkflowRecoveryError(
        "WORKFLOW_AMBIGUOUS_REQUIRES_RECONCILE",
        `Step ${cp.stepName} is ambiguous and must be reconciled before retry`,
      );
    }

    if (record.retryCount >= record.maxRetries) {
      record.canonicalState = "MANUALLY_REVIEWED";
      throw new WorkflowRecoveryError(
        "WORKFLOW_MAX_RETRIES_EXCEEDED",
        `Workflow ${operationId} reached max retries (${record.maxRetries})`,
      );
    }

    record.retryCount += 1;
    record.auditLog.push({
      action: "RETRIED",
      actorId: actor.actorId,
      stepName: cp?.stepName,
      detail: `Retry #${record.retryCount}`,
    });

    return this.execute(operationId, actor);
  }

  /**
   * Maintainer override to force-resolve or terminate a stuck workflow.
   */
  forceResolve(
    operationId: string,
    actor: WorkflowActor,
    resolution: "MARK_RESOLVED" | "MARK_FAILED",
    reason: string,
  ): WorkflowExecutionResult {
    const record = this.getOrThrow(operationId);
    if (!isAuthorizedToOverride(actor)) {
      record.auditLog.push({
        action: "AUTH_DENIED",
        actorId: actor.actorId,
        detail: "Missing recovery:override scope for forceResolve",
      });
      throw new WorkflowRecoveryError(
        "WORKFLOW_UNAUTHORIZED",
        `Actor ${actor.actorId} lacks ${MAINTAINER_RECOVERY_SCOPE} scope`,
      );
    }

    record.canonicalState =
      resolution === "MARK_RESOLVED" ? "RESOLVED" : "FAILED";
    record.auditLog.push({
      action: "FORCE_RESOLVED",
      actorId: actor.actorId,
      detail: `${resolution}: ${reason}`,
    });
    return this.snapshot(record);
  }

  getRecord(operationId: string): WorkflowRecord | undefined {
    return this.records.get(operationId);
  }

  private rollbackCommittedSteps(
    record: WorkflowRecord,
    fromIndex: number,
    actorId: string,
  ): void {
    for (let i = fromIndex; i >= 0; i -= 1) {
      const def = this.definitions[i];
      const cp = record.steps[i];
      if (cp.status !== "COMMITTED") continue;
      if (def.compensate) {
        def.compensate({
          operationId: record.operationId,
          externalReference: cp.externalReference,
          state: record.state,
        });
        cp.status = "ROLLED_BACK";
        record.auditLog.push({
          action: "ROLLED_BACK",
          actorId,
          stepName: def.name,
        });
      }
    }
  }

  private getOrThrow(operationId: string): WorkflowRecord {
    const record = this.records.get(operationId);
    if (!record) {
      throw new WorkflowRecoveryError(
        "WORKFLOW_NOT_FOUND",
        `Workflow ${operationId} not found`,
      );
    }
    return record;
  }

  private snapshot(record: WorkflowRecord): WorkflowExecutionResult {
    const externalExecutions: Record<string, number> = {};
    for (const step of record.steps) {
      const remote = this.remoteLedger.get(step.externalReference);
      if (remote) {
        externalExecutions[step.stepName] = remote.executions;
      }
    }
    return {
      record: structuredClone(record),
      fingerprint: computeWorkflowStateFingerprint(record),
      externalExecutions,
    };
  }
}
