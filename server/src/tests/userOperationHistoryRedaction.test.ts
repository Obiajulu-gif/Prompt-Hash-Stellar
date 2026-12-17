import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HISTORY_READ_ADMIN_SCOPE,
  OperationHistoryError,
  UserOperationHistoryService,
  projectCheckpointToHistoryEvent,
  queryOperationHistoryWithRetry,
  redactInternalMetadata,
  scrubSensitiveText,
} from "../services/userOperationHistoryService";
import { createAdminToken } from "../services/adminToken";
import { createChallengeToken } from "../lib/auth/challenge.js";
import { globalSessionRevocationRegistry } from "../services/sessionRevocationService";
import { operationHistoryRouter } from "../routes/operationHistoryRoutes";
import { jsonCall, startHttpServer, type HttpTestServer } from "./helpers/httpApp";

vi.mock("../services/auditTrail", () => ({
  recordAuditEvent: vi.fn().mockResolvedValue(undefined),
}));

const TEST_ADMIN_SECRET = "test_admin_secret_at_least_32_bytes_long_1409";
const TEST_SESSION_SECRET = "test_session_secret_at_least_32_bytes_long_1409";
const ALICE_WALLET = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const BOB_WALLET = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBX7A";
const FAKE_STELLAR_SECRET = "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

let server: HttpTestServer;

beforeAll(async () => {
  process.env.ADMIN_TOKEN_SECRET = TEST_ADMIN_SECRET;
  process.env.CHALLENGE_TOKEN_SECRET = TEST_SESSION_SECRET;
  server = await startHttpServer((app) =>
    app.use("/api/operation-history", operationHistoryRouter),
  );
});

afterAll(async () => {
  await server?.close();
});

beforeEach(() => {
  UserOperationHistoryService.clearEvents();
  globalSessionRevocationRegistry.__resetForTests();
});

describe("User-Visible Operation History with Redaction (Issue #1409)", () => {
  describe("deep bounded redaction & secret scrubbing", () => {
    it("scrubs Stellar secret seeds, JWTs, Bearer tokens, DB URIs, and internal IPs from text", () => {
      const raw =
        `Failed signing with ${FAKE_STELLAR_SECRET} using Bearer super_secret_token_99 ` +
        `jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abc123def456 ` +
        `on mongodb+srv://user:pass@cluster.internal/db via 10.24.0.8`;

      const scrubbed = scrubSensitiveText(raw);
      expect(scrubbed).not.toContain(FAKE_STELLAR_SECRET);
      expect(scrubbed).not.toContain("super_secret_token_99");
      expect(scrubbed).not.toContain("eyJhbGciOiJIUzI1NiJ9");
      expect(scrubbed).not.toContain("mongodb+srv://");
      expect(scrubbed).not.toContain("10.24.0.8");
      expect(scrubbed).toContain("[REDACTED_SECRET]");
      expect(scrubbed).toContain("[REDACTED_TOKEN]");
      expect(scrubbed).toContain("[REDACTED_URI]");
      expect(scrubbed).toContain("[REDACTED_IP]");
    });

    it("handles nested objects, arrays, circular references, and excessive depth safely", () => {
      const circular: Record<string, unknown> = {
        promptId: "p_1",
        adminToken: "tok_secret",
        items: [
          {
            step: "broadcast",
            privateKey: FAKE_STELLAR_SECRET,
            note: `used ${FAKE_STELLAR_SECRET}`,
          },
        ],
      };
      circular.self = circular;

      // Build depth > 6
      let deep: Record<string, unknown> = { leaf: "ok" };
      for (let i = 0; i < 8; i += 1) {
        deep = { nested: deep };
      }
      circular.deep = deep;

      const redacted = redactInternalMetadata(circular)!;
      expect(redacted.promptId).toBe("p_1");
      expect(redacted).not.toHaveProperty("adminToken");
      expect(redacted.self).toBe("[CIRCULAR]");

      const items = redacted.items as Array<Record<string, unknown>>;
      expect(items[0]).not.toHaveProperty("privateKey");
      expect(items[0].note).toBe("used [REDACTED_SECRET]");
      expect(JSON.stringify(redacted.deep)).toContain("[TRUNCATED]");
    });

    it("projects OperationCheckpoint state into user-safe redacted history events", () => {
      const event = projectCheckpointToHistoryEvent({
        operationId: "op_1409_1",
        operationType: "PROMPT_PURCHASE",
        userId: ALICE_WALLET,
        overallState: "RETRYABLE",
        currentStep: "SUBMIT_SOROBAN_TX",
        retryCount: 1,
        maxRetries: 3,
        lastError: `RPC timeout on 10.0.1.9 with ${FAKE_STELLAR_SECRET}`,
        steps: [{ txHash: "0xtx_hash_visible", stepName: "SUBMIT_SOROBAN_TX", state: "ONCHAIN_SUBMITTED" }],
        updatedAt: new Date("2026-10-01T12:00:00Z"),
      });

      UserOperationHistoryService.addEvent(event);
      const history = UserOperationHistoryService.getUserOperationHistory({
        userId: ALICE_WALLET,
        callingUserId: ALICE_WALLET,
      });

      expect(history.operations).toHaveLength(1);
      const op = history.operations[0];
      expect(op.status).toBe("pending");
      expect(op.retryable).toBe(true);
      expect(op.attemptCount).toBe(2);
      expect(op.metadata).toMatchObject({
        currentStep: "SUBMIT_SOROBAN_TX",
        txHash: "0xtx_hash_visible",
      });
      expect(op.failureReason).not.toContain(FAKE_STELLAR_SECRET);
      expect(op.failureReason).not.toContain("10.0.1.9");
      expect(op.failureReason).toContain("[REDACTED_SECRET]");
    });
  });

  describe("retry & failure paths", () => {
    it("retries transient backend failures with exponential backoff and succeeds", async () => {
      let attempts = 0;
      const delays: number[] = [];

      const value = await queryOperationHistoryWithRetry(
        async () => {
          attempts += 1;
          if (attempts < 3) {
            throw new Error("ECONNRESET mongo primary stepped down");
          }
          return { ok: true };
        },
        {
          maxAttempts: 3,
          baseDelayMs: 5,
          sleep: async (ms) => {
            delays.push(ms);
          },
        },
      );

      expect(value).toEqual({ ok: true });
      expect(attempts).toBe(3);
      expect(delays).toEqual([5, 10]);
    });

    it("returns sanitized 503 TRANSIENT_FAILURE without leaking internal backend errors", async () => {
      let caught: unknown;
      try {
        await queryOperationHistoryWithRetry(
          async () => {
            throw new Error("mongodb+srv://root:pw@10.0.0.2/prod connection failed");
          },
          { maxAttempts: 2, baseDelayMs: 0, sleep: async () => undefined },
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(OperationHistoryError);
      const e = caught as OperationHistoryError;
      expect(e.code).toBe("TRANSIENT_FAILURE");
      expect(e.status).toBe(503);
      expect(e.message).not.toContain("mongodb+srv");
      expect(e.message).not.toContain("10.0.0.2");
    });

    it("does not retry deterministic 403 authorization errors", async () => {
      let attempts = 0;
      await expect(
        queryOperationHistoryWithRetry(
          async () => {
            attempts += 1;
            throw new OperationHistoryError("UNAUTHORIZED", "Forbidden", 403);
          },
          { maxAttempts: 3, sleep: async () => undefined },
        ),
      ).rejects.toThrow("Forbidden");
      expect(attempts).toBe(1);
    });
  });

  describe("HTTP route authorization & visibility paths", () => {
    beforeEach(() => {
      UserOperationHistoryService.seedEvents([
        {
          id: "op_visible_1",
          userId: ALICE_WALLET,
          eventType: "PROMPT_PURCHASE",
          timestamp: "2026-10-01T10:00:00Z",
          status: "success",
          summary: `Purchased prompt; node 10.0.0.5`,
          metadata: { promptId: "p_1", encryptionIv: "secret-iv", stackTrace: "Error at line 1" },
        },
        {
          id: "op_internal_1",
          userId: ALICE_WALLET,
          eventType: "MAINTAINER_FLAG",
          timestamp: "2026-10-01T11:00:00Z",
          status: "pending",
          summary: "Flagged for spam",
          isInternalOnly: true,
        },
        {
          id: "op_deleted_1",
          userId: ALICE_WALLET,
          eventType: "PROMPT_PUBLISH",
          timestamp: "2026-10-01T12:00:00Z",
          status: "failed",
          summary: "Deleted draft",
          isDeleted: true,
        },
      ]);
    });

    it("rejects unauthenticated requests with 401 and cross-user wallet tokens with 403", async () => {
      const noAuth = await jsonCall(server.baseUrl, `/api/operation-history/${ALICE_WALLET}`);
      expect(noAuth.status).toBe(401);

      const bobSession = createChallengeToken(
        TEST_SESSION_SECRET,
        BOB_WALLET,
        "wallet-session",
        Date.now(),
        60_000,
        { action: "wallet_session" },
      );

      const crossUser = await jsonCall(server.baseUrl, `/api/operation-history/${ALICE_WALLET}`, {
        headers: {
          authorization: `Bearer ${bobSession.token}`,
          "x-wallet-address": BOB_WALLET,
        },
      });
      expect(crossUser.status).toBe(403);
    });

    it("allows authenticated wallet owners to read only their redacted, non-internal operations", async () => {
      const aliceSession = createChallengeToken(
        TEST_SESSION_SECRET,
        ALICE_WALLET,
        "wallet-session",
        Date.now(),
        60_000,
        { action: "wallet_session" },
      );

      const listRes = await jsonCall(server.baseUrl, `/api/operation-history/${ALICE_WALLET}`, {
        headers: { authorization: `Bearer ${aliceSession.token}` },
      });
      expect(listRes.status).toBe(200);
      const body = listRes.body as {
        operations: Array<{ id: string; summary: string; metadata?: Record<string, unknown> }>;
      };
      expect(body.operations).toHaveLength(1);
      expect(body.operations[0].id).toBe("op_visible_1");
      expect(body.operations[0].summary).not.toContain("10.0.0.5");
      expect(body.operations[0].metadata).toEqual({ promptId: "p_1" });

      // Internal or deleted record returns 404 (no existence leak)
      const internalLookup = await jsonCall(
        server.baseUrl,
        `/api/operation-history/${ALICE_WALLET}/op_internal_1`,
        { headers: { authorization: `Bearer ${aliceSession.token}` } },
      );
      expect(internalLookup.status).toBe(404);
    });

    it("allows scoped admin (history:read) to inspect redacted history and rejects unscoped admin", async () => {
      const unscopedAdmin = createAdminToken(TEST_ADMIN_SECRET, {
        sub: "admin_no_history",
        scope: ["support:read"],
        iss: "test-suite",
        aud: "prompt-hash-admin",
      });
      const denied = await jsonCall(server.baseUrl, `/api/operation-history/${ALICE_WALLET}`, {
        headers: { authorization: `Bearer ${unscopedAdmin.token}` },
      });
      expect(denied.status).toBe(401);

      const scopedAdmin = createAdminToken(TEST_ADMIN_SECRET, {
        sub: "admin_auditor",
        scope: [HISTORY_READ_ADMIN_SCOPE],
        iss: "test-suite",
        aud: "prompt-hash-admin",
      });
      const allowed = await jsonCall(server.baseUrl, `/api/operation-history/${ALICE_WALLET}`, {
        headers: { authorization: `Bearer ${scopedAdmin.token}` },
      });
      expect(allowed.status).toBe(200);
      const body = allowed.body as { operations: Array<{ id: string }> };
      expect(body.operations.map((o) => o.id)).toEqual(["op_visible_1"]);
    });

    it("rejects revoked wallet sessions with 401", async () => {
      const aliceSession = createChallengeToken(
        TEST_SESSION_SECRET,
        ALICE_WALLET,
        "wallet-session",
        Date.now(),
        60_000,
        { action: "wallet_session" },
      );
      globalSessionRevocationRegistry.recordSecurityEvent({
        type: "wallet_compromise",
        targetSubject: ALICE_WALLET,
        targetNonce: aliceSession.nonce,
        reason: "Revoked test session",
        actor: { id: "security-admin", permissions: new Set(["security:revoke"]) },
      });

      const res = await jsonCall(server.baseUrl, `/api/operation-history/${ALICE_WALLET}`, {
        headers: { authorization: `Bearer ${aliceSession.token}` },
      });
      expect(res.status).toBe(401);
    });
  });
});
