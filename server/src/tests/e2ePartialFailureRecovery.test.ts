import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { OperationCheckpoint } from "../models/OperationCheckpoint";
import ExternalSideEffectCheckpoint from "../models/ExternalSideEffectCheckpoint";
import IdempotencyRecord from "../models/IdempotencyRecord";
import { AuditLog } from "../models/AuditLog";
import { OperationRecoveryService } from "../services/operationRecoveryService";
import {
  SideEffectCheckpointError,
  reconcileSideEffect,
  rollbackSideEffect,
  runDurableSideEffect,
} from "../services/durableSideEffectCheckpoint";
import {
  PermissionEpochRegistry,
  getCachedPermissionDecision,
  invalidatePermissionCaches,
  setCachedPermissionDecision,
  type PermissionCacheBackend,
} from "../services/permissionCacheInvalidation";
import {
  UserOperationHistoryService,
  projectCheckpointToHistoryEvent,
} from "../services/userOperationHistoryService";
import { CACHE_KEYS } from "../services/cacheService";
import { createAdminToken } from "../services/adminToken";
import { createChallengeToken } from "../lib/auth/challenge.js";
import { operationRecoveryRouter } from "../routes/operationRecoveryRoutes";
import { operationHistoryRouter } from "../routes/operationHistoryRoutes";
import { jsonCall, startHttpServer, type HttpTestServer } from "./helpers/httpApp";

/**
 * End-to-End Recovery Tests for Partial Failures (Issue #1405).
 *
 * Exercises full vertical-slice recovery across:
 *   - Express HTTP recovery & history routes (`/api/recovery/*`, `/api/operation-history/*`)
 *   - OperationRecoveryService + MongoDB checkpoints (`OperationCheckpoint`)
 *   - Durable external side-effect checkpoints (`ExternalSideEffectCheckpoint`)
 *   - Stellar Soroban RPC partial-failure semantics (`TRY_AGAIN_LATER`, `ETIMEDOUT`,
 *     expired worker lease quarantine, ledger reconciliation, compensating rollback)
 *   - Permission cache invalidation (#1404) & redacted operation history (#1409)
 */

const TEST_ADMIN_SECRET = "e2e_recovery_admin_secret_32bytes_min_1405";
const TEST_SESSION_SECRET = "e2e_recovery_session_secret_32bytes_min_1405";
const BUYER_WALLET = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const OTHER_WALLET = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBX7A";
const FAKE_SECRET_IN_ERR = "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

let mongo: MongoMemoryServer;
let server: HttpTestServer;

function createInMemoryCacheBackend(): {
  store: Map<string, string>;
  backend: PermissionCacheBackend;
} {
  const store = new Map<string, string>();
  const backend: PermissionCacheBackend = {
    del: async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) if (store.delete(k)) n += 1;
      return n;
    },
    delPattern: async (pattern: string) => {
      const re = new RegExp(
        `^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
      );
      let n = 0;
      for (const k of Array.from(store.keys())) {
        if (re.test(k)) {
          store.delete(k);
          n += 1;
        }
      }
      return n;
    },
    getJson: async <T>(key: string): Promise<T | null> => {
      const raw = store.get(key);
      return raw ? (JSON.parse(raw) as T) : null;
    },
    setJson: async <T>(key: string, value: T): Promise<void> => {
      store.set(key, JSON.stringify(value));
    },
  };
  return { store, backend };
}

beforeAll(async () => {
  process.env.ADMIN_TOKEN_SECRET = TEST_ADMIN_SECRET;
  process.env.CHALLENGE_TOKEN_SECRET = TEST_SESSION_SECRET;
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await OperationCheckpoint.init();
  await ExternalSideEffectCheckpoint.init();
  await IdempotencyRecord.init();

  server = await startHttpServer((app) => {
    app.use("/api/recovery", operationRecoveryRouter);
    app.use("/api/operation-history", operationHistoryRouter);
  });
});

afterAll(async () => {
  await server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await OperationCheckpoint.deleteMany({});
  await ExternalSideEffectCheckpoint.deleteMany({});
  await IdempotencyRecord.deleteMany({});
  await AuditLog.deleteMany({});
  UserOperationHistoryService.clearEvents();
});

describe("End-to-End Recovery Tests for Partial Failures (Issue #1405)", () => {
  it("recovers end-to-end from Stellar TRY_AGAIN_LATER + post-commit projection failure without duplicate broadcasts", async () => {
    const promptId = "prompt_e2e_1";
    const idempotencyKey = "idem_e2e_normal_recovery_1";
    const { backend } = createInMemoryCacheBackend();
    const epochRegistry = new PermissionEpochRegistry();

    // Seed stale negative entitlement cache decision prior to purchase
    const entKey = CACHE_KEYS.entitlementDecision(promptId, BUYER_WALLET);
    await setCachedPermissionDecision(
      { key: entKey, subject: BUYER_WALLET, resource: promptId },
      { hasAccess: false },
      { backend, epochRegistry },
    );

    // 1. Initiate purchase checkpoint (and verify duplicate initiation is idempotent)
    const init1 = await OperationRecoveryService.initiateOperation({
      operationType: "PROMPT_PURCHASE",
      userId: BUYER_WALLET,
      idempotencyKey,
      initialStep: "SOROBAN_BROADCAST",
      payload: { promptId, amountStroops: 25_000_000 },
      maxRetries: 3,
    });
    const init2 = await OperationRecoveryService.initiateOperation({
      operationType: "PROMPT_PURCHASE",
      userId: BUYER_WALLET,
      idempotencyKey,
      initialStep: "SOROBAN_BROADCAST",
    });
    expect(init1.isNew).toBe(true);
    expect(init2.isNew).toBe(false);
    expect(init2.checkpoint.operationId).toBe(init1.checkpoint.operationId);

    const operationId = init1.checkpoint.operationId;
    const seenReferences: string[] = [];
    let rpcCalls = 0;

    // 2. First broadcast hits Stellar RPC TRY_AGAIN_LATER (deterministic pre-commit failure)
    await expect(
      runDurableSideEffect({
        operationType: "PROMPT_PURCHASE",
        operationId,
        effectKey: "soroban_buy_prompt",
        actorId: BUYER_WALLET,
        payload: { promptId, amountStroops: 25_000_000 },
        effect: async ({ externalReference }) => {
          rpcCalls += 1;
          seenReferences.push(externalReference);
          throw new Error(`TRY_AGAIN_LATER: account sequence pending on 10.0.0.4 (${FAKE_SECRET_IN_ERR})`);
        },
      }),
    ).rejects.toThrow(/TRY_AGAIN_LATER/);

    await OperationRecoveryService.recordStep(operationId, "SOROBAN_BROADCAST", "RETRYABLE", {
      error: `TRY_AGAIN_LATER: account sequence pending on 10.0.0.4 (${FAKE_SECRET_IN_ERR})`,
    });

    // 3. Evaluate recovery plan over HTTP
    const planRes = await jsonCall(server.baseUrl, `/api/recovery/${operationId}`);
    expect(planRes.status).toBe(200);
    expect((planRes.body as any).data).toMatchObject({
      operationId,
      canResume: true,
      canonicalState: "RETRYABLE",
      recommendedAction: "RETRY",
    });

    // 4. User initiates retry via HTTP with Idempotency-Key
    const retryRes = await jsonCall(server.baseUrl, `/api/recovery/${operationId}/retry`, {
      method: "POST",
      headers: {
        "x-wallet-address": BUYER_WALLET,
        "Idempotency-Key": "retry_req_e2e_1",
      },
      body: JSON.stringify({}),
    });
    expect(retryRes.status).toBe(200);
    expect((retryRes.body as any).checkpoint.retryCount).toBe(1);

    // Replaying the exact same HTTP Idempotency-Key returns the cached reply without double-incrementing retryCount
    const retryReplay = await jsonCall(server.baseUrl, `/api/recovery/${operationId}/retry`, {
      method: "POST",
      headers: {
        "x-wallet-address": BUYER_WALLET,
        "Idempotency-Key": "retry_req_e2e_1",
      },
      body: JSON.stringify({}),
    });
    expect(retryReplay.status).toBe(200);
    expect((retryReplay.body as any).checkpoint.retryCount).toBe(1);

    // 5. Retry succeeds on Soroban with the EXACT same deterministic externalReference
    const broadcastOk = await runDurableSideEffect({
      operationType: "PROMPT_PURCHASE",
      operationId,
      effectKey: "soroban_buy_prompt",
      actorId: BUYER_WALLET,
      payload: { promptId, amountStroops: 25_000_000 },
      effect: async ({ externalReference }) => {
        rpcCalls += 1;
        seenReferences.push(externalReference);
        return { txHash: "stellar_tx_e2e_001" };
      },
      describeResult: (r) => ({ txHash: r.txHash, summary: { status: "SUCCESS" } }),
    });
    expect(broadcastOk.outcome).toBe("executed");
    expect(seenReferences).toHaveLength(2);
    expect(seenReferences[0]).toBe(seenReferences[1]);

    // Simulate partial failure AFTER on-chain commit (downstream projection crashes before RESOLVED)
    await OperationRecoveryService.recordStep(
      operationId,
      "ENTITLEMENT_PROJECTION",
      "ONCHAIN_SUBMITTED",
      { txHash: "stellar_tx_e2e_001", error: "Downstream DB write timed out" },
    );

    // Recovery plan detects recorded txHash -> instructs VERIFY_ONCHAIN_STATUS
    const onchainPlan = await OperationRecoveryService.evaluateRecovery(operationId);
    expect(onchainPlan.canResume).toBe(true);
    expect(onchainPlan.resumeStep).toBe("VERIFY_ONCHAIN_STATUS");

    // 6. Final recovery run replays the committed side effect (0 extra Soroban RPC broadcasts!)
    const replayed = await runDurableSideEffect({
      operationType: "PROMPT_PURCHASE",
      operationId,
      effectKey: "soroban_buy_prompt",
      actorId: BUYER_WALLET,
      payload: { promptId, amountStroops: 25_000_000 },
      effect: async () => {
        rpcCalls += 1;
        return { txHash: "MUST_NEVER_BE_CALLED" };
      },
    });
    expect(replayed.outcome).toBe("replayed");
    expect(rpcCalls).toBe(2); // 1 failed + 1 succeeded; 0 duplicate broadcasts

    // Invalidate stale permission cache & resolve operation
    const inv = await invalidatePermissionCaches(
      {
        changeType: "entitlement_granted",
        subject: BUYER_WALLET,
        resource: promptId,
        actor: "recovery_orchestrator",
        callerType: "system",
      },
      { backend, epochRegistry, sleep: async () => undefined },
    );
    expect(inv.ok).toBe(true);
    expect(
      await getCachedPermissionDecision(
        { key: entKey, subject: BUYER_WALLET, resource: promptId },
        { backend, epochRegistry },
      ),
    ).toBeNull();

    const finalCheckpoint = await OperationRecoveryService.recordStep(
      operationId,
      "ENTITLEMENT_PROJECTION",
      "RESOLVED",
      { txHash: "stellar_tx_e2e_001" },
    );

    // 7. Project checkpoint into user-visible history and verify redaction over HTTP
    UserOperationHistoryService.addEvent(projectCheckpointToHistoryEvent(finalCheckpoint));
    const session = createChallengeToken(
      TEST_SESSION_SECRET,
      BUYER_WALLET,
      "wallet-session",
      Date.now(),
      60_000,
      { action: "wallet_session" },
    );
    const historyRes = await jsonCall(server.baseUrl, `/api/operation-history/${BUYER_WALLET}`, {
      headers: { authorization: `Bearer ${session.token}` },
    });
    expect(historyRes.status).toBe(200);
    const ops = (historyRes.body as any).operations;
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      id: operationId,
      status: "success",
      retryable: false,
      metadata: {
        txHash: "stellar_tx_e2e_001",
        recoveryState: "RESOLVED",
      },
    });
    expect(JSON.stringify(ops[0])).not.toContain(FAKE_SECRET_IN_ERR);
    expect(JSON.stringify(ops[0])).not.toContain("10.0.0.4");
  });

  it("quarantines ambiguous network timeouts after Soroban broadcast and reconciles safely (COMMITTED and NOT_APPLIED paths)", async () => {
    // Sub-case A: ETIMEDOUT -> AMBIGUOUS -> operator verifies on-chain COMMITTED -> replay without re-broadcast
    const opA = await OperationRecoveryService.initiateOperation({
      operationType: "PAYOUT_DISTRIBUTION",
      userId: BUYER_WALLET,
      idempotencyKey: "idem_ambiguous_committed",
      initialStep: "SOROBAN_PAYOUT",
    });
    let dispatchesA = 0;

    await expect(
      runDurableSideEffect({
        operationType: "PAYOUT_DISTRIBUTION",
        operationId: opA.checkpoint.operationId,
        effectKey: "soroban_payout",
        actorId: BUYER_WALLET,
        payload: { payoutId: "pay_a" },
        effect: async () => {
          dispatchesA += 1;
          const err = Object.assign(new Error("socket timed out"), { code: "ETIMEDOUT" });
          throw err;
        },
      }),
    ).rejects.toMatchObject({ code: "SIDE_EFFECT_AMBIGUOUS" });

    // Blind retry is strictly blocked while AMBIGUOUS
    await expect(
      runDurableSideEffect({
        operationType: "PAYOUT_DISTRIBUTION",
        operationId: opA.checkpoint.operationId,
        effectKey: "soroban_payout",
        actorId: BUYER_WALLET,
        payload: { payoutId: "pay_a" },
        effect: async () => {
          dispatchesA += 1;
          return { txHash: "duplicate_must_not_run" };
        },
      }),
    ).rejects.toMatchObject({ code: "SIDE_EFFECT_AMBIGUOUS" });
    expect(dispatchesA).toBe(1);

    // Operator checks Stellar RPC getTransaction -> confirms SUCCESS -> reconciles as COMMITTED
    const reconciledA = await reconcileSideEffect({
      operationId: opA.checkpoint.operationId,
      effectKey: "soroban_payout",
      operatorId: "maintainer_ops_1",
      reason: "Confirmed tx landed in ledger 543210 via Stellar RPC getTransaction",
      outcome: "COMMITTED",
      txHash: "stellar_tx_reconciled_a",
    });
    expect(reconciledA.state).toBe("COMMITTED");

    // Subsequent call replays safely without re-broadcasting
    const replayA = await runDurableSideEffect({
      operationType: "PAYOUT_DISTRIBUTION",
      operationId: opA.checkpoint.operationId,
      effectKey: "soroban_payout",
      actorId: BUYER_WALLET,
      payload: { payoutId: "pay_a" },
      effect: async () => {
        dispatchesA += 1;
        return { txHash: "never" };
      },
    });
    expect(replayA.outcome).toBe("replayed");
    expect(dispatchesA).toBe(1);

    // Sub-case B: Worker crash (expired IN_PROGRESS lease) -> quarantined AMBIGUOUS -> reconciled NOT_APPLIED after maxTime -> safe retry succeeds
    const opB = await OperationRecoveryService.initiateOperation({
      operationType: "PAYOUT_DISTRIBUTION",
      userId: BUYER_WALLET,
      idempotencyKey: "idem_ambiguous_not_applied",
      initialStep: "SOROBAN_PAYOUT",
    });

    // Simulate a crashed worker leaving an expired IN_PROGRESS lease
    await ExternalSideEffectCheckpoint.create({
      operationType: "PAYOUT_DISTRIBUTION",
      operationId: opB.checkpoint.operationId,
      effectKey: "soroban_payout",
      actorId: BUYER_WALLET,
      externalReference: "se_fixed_ref_op_b",
      requestHash: "hash_op_b",
      state: "IN_PROGRESS",
      attemptToken: "dead_worker_token",
      attemptCount: 1,
      maxAttempts: 3,
      leasedUntil: new Date(Date.now() - 10_000),
      history: [{ state: "IN_PROGRESS", at: new Date(Date.now() - 70_000) }],
    });

    await expect(
      runDurableSideEffect({
        operationType: "PAYOUT_DISTRIBUTION",
        operationId: opB.checkpoint.operationId,
        effectKey: "soroban_payout",
        actorId: BUYER_WALLET,
        externalReference: "se_fixed_ref_op_b",
        payload: { payoutId: "pay_b" },
        effect: async () => ({ txHash: "should_quarantine_first" }),
      }),
    ).rejects.toMatchObject({ code: "SIDE_EFFECT_AMBIGUOUS" });

    // Operator verifies NOT_FOUND past maxTime -> reconciles NOT_APPLIED
    await reconcileSideEffect({
      operationId: opB.checkpoint.operationId,
      effectKey: "soroban_payout",
      operatorId: "maintainer_ops_1",
      reason: "Verified NOT_FOUND after transaction maxTime elapsed on Stellar RPC",
      outcome: "NOT_APPLIED",
    });

    // Retry now succeeds cleanly reusing the same externalReference
    const retryB = await runDurableSideEffect({
      operationType: "PAYOUT_DISTRIBUTION",
      operationId: opB.checkpoint.operationId,
      effectKey: "soroban_payout",
      actorId: BUYER_WALLET,
      externalReference: "se_fixed_ref_op_b",
      payload: { payoutId: "pay_b" },
      effect: async ({ externalReference }) => ({ txHash: `tx_${externalReference}` }),
      describeResult: (r) => ({ txHash: r.txHash }),
    });
    expect(retryB.outcome).toBe("executed");
    expect(retryB.checkpoint.state).toBe("COMMITTED");
    expect(retryB.checkpoint.attemptCount).toBe(2);
  });

  it("handles compensating rollback safely on downstream partial failure and preserves retryability if compensation fails", async () => {
    const promptId = "prompt_rollback_1";
    const { backend } = createInMemoryCacheBackend();
    const epochRegistry = new PermissionEpochRegistry();
    const entKey = CACHE_KEYS.entitlementDecision(promptId, BUYER_WALLET);

    const { checkpoint } = await OperationRecoveryService.initiateOperation({
      operationType: "ESCROW_RELEASE",
      userId: BUYER_WALLET,
      idempotencyKey: "idem_e2e_rollback_1",
      initialStep: "ESCROW_COMMIT",
    });

    await runDurableSideEffect({
      operationType: "ESCROW_RELEASE",
      operationId: checkpoint.operationId,
      effectKey: "escrow_debit",
      actorId: BUYER_WALLET,
      payload: { promptId, amount: 100 },
      effect: async () => ({ txHash: "tx_escrow_debit_1" }),
      describeResult: (r) => ({ txHash: r.txHash }),
    });

    // Cache reflects temporary active access prior to downstream failure
    await setCachedPermissionDecision(
      { key: entKey, subject: BUYER_WALLET, resource: promptId },
      { hasAccess: true },
      { backend, epochRegistry },
    );

    // 1. First compensation attempt fails -> checkpoint MUST stay COMMITTED so rollback can be retried
    await expect(
      rollbackSideEffect({
        operationId: checkpoint.operationId,
        effectKey: "escrow_debit",
        actorId: BUYER_WALLET,
        reason: "Downstream settlement failed; refund buyer",
        compensate: async () => {
          throw new Error("Horizon fee bump temporarily unavailable");
        },
      }),
    ).rejects.toMatchObject({ code: "SIDE_EFFECT_ROLLBACK_FAILED" });

    const stillCommitted = await ExternalSideEffectCheckpoint.findOne({
      operationId: checkpoint.operationId,
      effectKey: "escrow_debit",
    });
    expect(stillCommitted?.state).toBe("COMMITTED");

    // 2. Retried compensation succeeds -> ROLLED_BACK + permission cache invalidated
    const rolledBack = await rollbackSideEffect({
      operationId: checkpoint.operationId,
      effectKey: "escrow_debit",
      actorId: BUYER_WALLET,
      reason: "Downstream settlement failed; refund buyer",
      compensate: async () => undefined,
    });
    expect(rolledBack.state).toBe("ROLLED_BACK");

    await invalidatePermissionCaches(
      {
        changeType: "entitlement_revoked",
        subject: BUYER_WALLET,
        resource: promptId,
        actor: "maintainer_1",
        callerType: "admin",
        callerScopes: ["entitlements:write"],
        reason: "Rollback after downstream partial failure",
      },
      { backend, epochRegistry, sleep: async () => undefined },
    );
    expect(
      await getCachedPermissionDecision(
        { key: entKey, subject: BUYER_WALLET, resource: promptId },
        { backend, epochRegistry },
      ),
    ).toBeNull();

    // 3. Re-running the rolled-back side-effect reference is permanently blocked
    await expect(
      runDurableSideEffect({
        operationType: "ESCROW_RELEASE",
        operationId: checkpoint.operationId,
        effectKey: "escrow_debit",
        actorId: BUYER_WALLET,
        payload: { promptId, amount: 100 },
        effect: async () => ({ txHash: "must_not_reuse" }),
      }),
    ).rejects.toThrow(SideEffectCheckpointError);
  });

  it("enforces authorization paths and escalates retry-exhausted operations to maintainer recovery", async () => {
    const { checkpoint } = await OperationRecoveryService.initiateOperation({
      operationType: "PROMPT_PURCHASE",
      userId: BUYER_WALLET,
      idempotencyKey: "idem_e2e_auth_exhaust",
      initialStep: "SUBMIT_TX",
      maxRetries: 1,
    });
    const operationId = checkpoint.operationId;

    // 1. Cross-user HTTP retry is denied with 403 and does not mutate retryCount
    const wrongUserRetry = await jsonCall(server.baseUrl, `/api/recovery/${operationId}/retry`, {
      method: "POST",
      headers: {
        "x-wallet-address": OTHER_WALLET,
        "Idempotency-Key": "retry_wrong_user",
      },
      body: JSON.stringify({}),
    });
    expect(wrongUserRetry.status).toBe(403);

    // Cross-actor durable side effect is denied with zero dispatches
    let sideEffectCalls = 0;
    await runDurableSideEffect({
      operationType: "PROMPT_PURCHASE",
      operationId,
      effectKey: "auth_check_effect",
      actorId: BUYER_WALLET,
      payload: { promptId: "p_auth" },
      effect: async () => {
        sideEffectCalls += 1;
        throw new Error("pre-dispatch validation failure");
      },
    }).catch(() => undefined);

    await expect(
      runDurableSideEffect({
        operationType: "PROMPT_PURCHASE",
        operationId,
        effectKey: "auth_check_effect",
        actorId: OTHER_WALLET,
        payload: { promptId: "p_auth" },
        effect: async () => {
          sideEffectCalls += 1;
          return { ok: true };
        },
      }),
    ).rejects.toMatchObject({ code: "SIDE_EFFECT_AUTHORIZATION_DENIED" });
    expect(sideEffectCalls).toBe(1);

    // 2. Owner exhausts retry budget (maxRetries = 1)
    const firstRetry = await jsonCall(server.baseUrl, `/api/recovery/${operationId}/retry`, {
      method: "POST",
      headers: {
        "x-wallet-address": BUYER_WALLET,
        "Idempotency-Key": "retry_owner_1",
      },
      body: JSON.stringify({}),
    });
    expect(firstRetry.status).toBe(200);

    const secondRetry = await jsonCall(server.baseUrl, `/api/recovery/${operationId}/retry`, {
      method: "POST",
      headers: {
        "x-wallet-address": BUYER_WALLET,
        "Idempotency-Key": "retry_owner_2",
      },
      body: JSON.stringify({}),
    });
    expect(secondRetry.status).toBe(409);

    // Age checkpoint so it appears in stuck diagnostics
    await OperationCheckpoint.updateOne(
      { operationId },
      { $set: { updatedAt: new Date(Date.now() - 30 * 60 * 1000) } },
    );

    // 3. Unauthenticated or under-scoped admin cannot view stuck operations or resolve
    const unauthStuck = await jsonCall(server.baseUrl, "/api/recovery/stuck");
    expect(unauthStuck.status).toBe(401);

    const readOnlyAdmin = createAdminToken(TEST_ADMIN_SECRET, {
      sub: "admin_reader",
      scope: ["support:read"],
      iss: "test-suite",
      aud: "prompt-hash-admin",
    });
    const stuckRes = await jsonCall(server.baseUrl, "/api/recovery/stuck?thresholdMinutes=15", {
      headers: { authorization: `Bearer ${readOnlyAdmin.token}` },
    });
    expect(stuckRes.status).toBe(200);
    expect((stuckRes.body as any).data.totalStuck).toBe(1);
    expect((stuckRes.body as any).data.diagnostics[0]).toMatchObject({
      operationId,
      canonicalState: "MANUALLY_REVIEWED",
      recommendedAction: "MANUAL_REVIEW",
    });

    // Read-only admin cannot resolve (missing support:write) -> 401
    const deniedResolve = await jsonCall(server.baseUrl, `/api/recovery/${operationId}/resolve`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${readOnlyAdmin.token}`,
        "Idempotency-Key": "resolve_denied_1",
      },
      body: JSON.stringify({ action: "RESOLVE", reason: "Attempt without write scope" }),
    });
    expect(deniedResolve.status).toBe(401);

    // Scoped maintainer resolves with mandatory justification -> 200 & attributed accurately
    const writeAdmin = createAdminToken(TEST_ADMIN_SECRET, {
      sub: "maintainer_alice",
      scope: ["support:write"],
      iss: "test-suite",
      aud: "prompt-hash-admin",
    });
    const missingReason = await jsonCall(server.baseUrl, `/api/recovery/${operationId}/resolve`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${writeAdmin.token}`,
        "Idempotency-Key": "resolve_missing_reason",
      },
      body: JSON.stringify({ action: "RESOLVE", reason: "   " }),
    });
    expect(missingReason.status).toBe(400);

    const resolved = await jsonCall(server.baseUrl, `/api/recovery/${operationId}/resolve`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${writeAdmin.token}`,
        "Idempotency-Key": "resolve_valid_1",
      },
      body: JSON.stringify({
        action: "RESOLVE",
        reason: "Verified final settlement on Stellar mainnet ledger",
      }),
    });
    expect(resolved.status).toBe(200);
    expect((resolved.body as any).checkpoint.overallState).toBe("RESOLVED");
    const lastStep = (resolved.body as any).checkpoint.steps.at(-1);
    expect(lastStep.data.maintainerId).toBe("maintainer_alice");
  });
});
