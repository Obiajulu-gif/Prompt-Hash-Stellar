import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";

/**
 * Deterministic duplicate-submission concurrency coverage (#1357).
 *
 * Uses an atomic in-memory backing store that faithfully enforces MongoDB's
 * unique `(scope, key)` index (throwing E11000 on duplicate insert) so these
 * tests never skip in environments without `mongodb-memory-server` while
 * exercising the real Express middleware, real HTTP transport, and real
 * `idempotencyService` state transitions across:
 *   - normal concurrent storms & sequential replay
 *   - failure paths (payload conflict, expired key, handler 5xx, store outage)
 *   - retry paths (in-flight 409 -> replay after settlement, new key after expiry)
 *   - authorization paths (401/403 before gate never poisons keys; actor-scoped
 *     isolation prevents cross-principal response leakage)
 */

interface StoredRecord {
  _id: string;
  scope: string;
  key: string;
  requestHash: string;
  status: "processing" | "succeeded" | "failed";
  statusCode?: number;
  responseBody?: unknown;
  expiresAt: Date;
}

const idempotencyStore = vi.hoisted(() => {
  const records = new Map<string, StoredRecord>();
  let seq = 0;
  let failNextCreate: Error | null = null;

  const compositeKey = (scope: string, key: string) => `${scope}\u0000${key}`;

  const model = {
    create: vi.fn(async (doc: Omit<StoredRecord, "_id">) => {
      if (failNextCreate) {
        const err = failNextCreate;
        failNextCreate = null;
        throw err;
      }
      const ck = compositeKey(doc.scope, doc.key);
      if (records.has(ck)) {
        const dup = new Error("E11000 duplicate key error") as Error & { code: number };
        dup.code = 11000;
        throw dup;
      }
      const stored: StoredRecord = { ...doc, _id: `rec-${++seq}` };
      records.set(ck, stored);
      return stored;
    }),
    findOne: vi.fn(async (query: { scope: string; key: string }) => {
      return records.get(compositeKey(query.scope, query.key)) ?? null;
    }),
    findByIdAndUpdate: vi.fn(
      async (id: string, update: { $set: Partial<StoredRecord> }) => {
        for (const rec of records.values()) {
          if (rec._id === id) {
            Object.assign(rec, update.$set);
            return rec;
          }
        }
        return null;
      },
    ),
  };

  return {
    records,
    model,
    reset: () => {
      records.clear();
      failNextCreate = null;
      vi.clearAllMocks();
    },
    injectCreateError: (err: Error) => {
      failNextCreate = err;
    },
    seed: (doc: Omit<StoredRecord, "_id">) => {
      const stored: StoredRecord = { ...doc, _id: `rec-${++seq}` };
      records.set(compositeKey(doc.scope, doc.key), stored);
      return stored;
    },
  };
});

vi.mock("../models/IdempotencyRecord", () => ({
  default: idempotencyStore.model,
}));

import {
  createIdempotencyMiddleware,
  requireIdempotency,
} from "../middleware/idempotency";
import { hashIdempotentRequest } from "../services/idempotencyService";
import { jsonCall, startHttpServer, type HttpTestServer } from "./helpers/httpApp";

const ROUTE_CONCURRENT = "/api/v1/purchases/submit";
const ROUTE_SCOPED = "/api/v1/purchases/scoped";
const ROUTE_FAILING = "/api/v1/purchases/fail";

describe("duplicate-submission concurrency coverage (#1357)", () => {
  let server: HttpTestServer;
  let submitExecutions = 0;
  let scopedExecutions = 0;
  let failingExecutions = 0;
  let releaseInFlight: (() => void) | null = null;
  let holdInFlight = false;

  beforeAll(async () => {
    server = await startHttpServer((app) => {
      app.post(ROUTE_CONCURRENT, requireIdempotency, async (req, res) => {
        submitExecutions += 1;
        const executionNumber = submitExecutions;
        if (holdInFlight) {
          await new Promise<void>((resolve) => {
            releaseInFlight = resolve;
          });
        }
        res.status(201).json({
          ok: true,
          executionNumber,
          promptId: req.body?.promptId ?? null,
        });
      });

      const requireWalletAuth = (req: Request, res: Response, next: NextFunction) => {
        const wallet = req.get("x-wallet-actor");
        if (!wallet) {
          res.status(401).json({ code: "UNAUTHORIZED", error: "Wallet authentication required." });
          return;
        }
        if (wallet === "banned-wallet") {
          res.status(403).json({ code: "FORBIDDEN", error: "Wallet is not authorized." });
          return;
        }
        next();
      };

      const scopedGate = createIdempotencyMiddleware({
        getActor: (req) => req.get("x-wallet-actor") ?? undefined,
      });

      app.post(ROUTE_SCOPED, requireWalletAuth, scopedGate, (req, res) => {
        scopedExecutions += 1;
        res.status(201).json({
          ok: true,
          actor: req.get("x-wallet-actor"),
          executionNumber: scopedExecutions,
          promptId: req.body?.promptId,
        });
      });

      app.post(ROUTE_FAILING, requireIdempotency, (_req, res) => {
        failingExecutions += 1;
        res.status(502).json({
          error: "Upstream Stellar RPC error",
          attempt: failingExecutions,
        });
      });

      app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
        res.status(500).json({ code: "INTERNAL_ERROR", error: err.message });
      });
    });
  });

  afterAll(async () => {
    await server?.close();
  });

  beforeEach(() => {
    idempotencyStore.reset();
    submitExecutions = 0;
    scopedExecutions = 0;
    failingExecutions = 0;
    holdInFlight = false;
    releaseInFlight = null;
  });

  it("normal & retry path: holds concurrent duplicates with 409 in-flight and replays exact JSON once winner settles", async () => {
    holdInFlight = true;
    const payload = { promptId: "prompt-101", amountXlm: 12 };
    const headers = { "Idempotency-Key": "concurrent-storm-1" };

    // Launch winner and wait until handler is actively executing
    const winnerPromise = jsonCall(server.baseUrl, ROUTE_CONCURRENT, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });

    // Wait briefly so winner acquires the unique lock and enters handler
    while (!releaseInFlight) {
      await new Promise((r) => setTimeout(r, 5));
    }

    // Fire 5 concurrent duplicates while the winner is still in flight
    const inFlightDuplicates = await Promise.all(
      Array.from({ length: 5 }, () =>
        jsonCall(server.baseUrl, ROUTE_CONCURRENT, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
        }),
      ),
    );

    for (const dup of inFlightDuplicates) {
      expect(dup.status).toBe(409);
      expect(dup.body.code).toBe("IDEMPOTENCY_REQUEST_IN_PROGRESS");
    }
    expect(submitExecutions).toBe(1);

    // Release winner so it completes and persists the stored response
    releaseInFlight();
    const winner = await winnerPromise;
    expect(winner.status).toBe(201);
    expect(winner.body).toEqual({ ok: true, executionNumber: 1, promptId: "prompt-101" });

    // Client retries after receiving 409 -> receives exact original JSON object (not double-encoded)
    const retry = await jsonCall(server.baseUrl, ROUTE_CONCURRENT, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    expect(retry.status).toBe(201);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect(retry.body).toEqual(winner.body);
    expect(typeof retry.body).toBe("object");
    expect(submitExecutions).toBe(1);
  });

  it("failure path: rejects concurrent payload mismatch with 409 conflict without double execution", async () => {
    const key = "mismatch-key-1";
    const first = await jsonCall(server.baseUrl, ROUTE_CONCURRENT, {
      method: "POST",
      headers: { "Idempotency-Key": key },
      body: JSON.stringify({ promptId: "p-original" }),
    });
    expect(first.status).toBe(201);

    const conflicting = await jsonCall(server.baseUrl, ROUTE_CONCURRENT, {
      method: "POST",
      headers: { "Idempotency-Key": key },
      body: JSON.stringify({ promptId: "p-tampered" }),
    });
    expect(conflicting.status).toBe(409);
    expect(conflicting.body.code).toBe("IDEMPOTENCY_KEY_CONFLICT");
    expect(submitExecutions).toBe(1);
  });

  it("failure & retry path: persists 5xx handler failure so duplicate retries do not re-trigger side effects, and recovers from transient store outage", async () => {
    const key = "failed-downstream-1";
    const first = await jsonCall(server.baseUrl, ROUTE_FAILING, {
      method: "POST",
      headers: { "Idempotency-Key": key },
      body: JSON.stringify({ promptId: "p-fail" }),
    });
    expect(first.status).toBe(502);
    expect(failingExecutions).toBe(1);

    const replay = await jsonCall(server.baseUrl, ROUTE_FAILING, {
      method: "POST",
      headers: { "Idempotency-Key": key },
      body: JSON.stringify({ promptId: "p-fail" }),
    });
    expect(replay.status).toBe(502);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(replay.body).toEqual(first.body);
    expect(failingExecutions).toBe(1);

    // Transient store outage fails safely before handler execution, then retry succeeds
    idempotencyStore.injectCreateError(new Error("Mongo network timeout"));
    const transientFail = await jsonCall(server.baseUrl, ROUTE_CONCURRENT, {
      method: "POST",
      headers: { "Idempotency-Key": "transient-retry-key" },
      body: JSON.stringify({ promptId: "p-retry" }),
    });
    expect(transientFail.status).toBe(500);
    expect(submitExecutions).toBe(0);

    const recovered = await jsonCall(server.baseUrl, ROUTE_CONCURRENT, {
      method: "POST",
      headers: { "Idempotency-Key": "transient-retry-key" },
      body: JSON.stringify({ promptId: "p-retry" }),
    });
    expect(recovered.status).toBe(201);
    expect(submitExecutions).toBe(1);
  });

  it("retry path: expired key is rejected with 409 and regenerating a fresh key succeeds", async () => {
    const payload = { promptId: "p-expired" };
    idempotencyStore.seed({
      scope: ROUTE_CONCURRENT,
      key: "expired-key-1",
      requestHash: hashIdempotentRequest({
        method: "POST",
        scope: ROUTE_CONCURRENT,
        body: payload,
      }),
      status: "succeeded",
      statusCode: 201,
      responseBody: { ok: true },
      expiresAt: new Date(Date.now() - 5_000),
    });

    const expired = await jsonCall(server.baseUrl, ROUTE_CONCURRENT, {
      method: "POST",
      headers: { "Idempotency-Key": "expired-key-1" },
      body: JSON.stringify(payload),
    });
    expect(expired.status).toBe(409);
    expect(expired.body.code).toBe("IDEMPOTENCY_KEY_EXPIRED");
    expect(submitExecutions).toBe(0);

    const regenerated = await jsonCall(server.baseUrl, ROUTE_CONCURRENT, {
      method: "POST",
      headers: { "Idempotency-Key": "fresh-key-2" },
      body: JSON.stringify(payload),
    });
    expect(regenerated.status).toBe(201);
    expect(submitExecutions).toBe(1);
  });

  it("authorization path: unauthorized requests never poison keys and actor-scoped middleware isolates concurrent principals", async () => {
    const sharedKey = "same-client-key-001";
    const body = JSON.stringify({ promptId: "prompt-shared" });

    // Unauthenticated (401) and forbidden (403) callers are rejected before the gate
    const unauth = await jsonCall(server.baseUrl, ROUTE_SCOPED, {
      method: "POST",
      headers: { "Idempotency-Key": sharedKey },
      body,
    });
    expect(unauth.status).toBe(401);

    const forbidden = await jsonCall(server.baseUrl, ROUTE_SCOPED, {
      method: "POST",
      headers: { "Idempotency-Key": sharedKey, "x-wallet-actor": "banned-wallet" },
      body,
    });
    expect(forbidden.status).toBe(403);
    expect(idempotencyStore.records.size).toBe(0);

    // Two distinct authorized actors concurrently submit with the exact same Idempotency-Key
    const [alice, bob] = await Promise.all([
      jsonCall(server.baseUrl, ROUTE_SCOPED, {
        method: "POST",
        headers: { "Idempotency-Key": sharedKey, "x-wallet-actor": "G_ALICE" },
        body,
      }),
      jsonCall(server.baseUrl, ROUTE_SCOPED, {
        method: "POST",
        headers: { "Idempotency-Key": sharedKey, "x-wallet-actor": "G_BOB" },
        body,
      }),
    ]);

    expect(alice.status).toBe(201);
    expect(bob.status).toBe(201);
    expect(alice.body.actor).toBe("G_ALICE");
    expect(bob.body.actor).toBe("G_BOB");
    expect(scopedExecutions).toBe(2);

    // Replaying Alice's key only replays Alice's response
    const aliceReplay = await jsonCall(server.baseUrl, ROUTE_SCOPED, {
      method: "POST",
      headers: { "Idempotency-Key": sharedKey, "x-wallet-actor": "G_ALICE" },
      body,
    });
    expect(aliceReplay.headers.get("idempotent-replayed")).toBe("true");
    expect(aliceReplay.body.actor).toBe("G_ALICE");
    expect(scopedExecutions).toBe(2);
  });
});
