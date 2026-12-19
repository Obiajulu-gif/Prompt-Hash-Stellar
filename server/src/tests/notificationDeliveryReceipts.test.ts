import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import NotificationDeliveryReceipt from "../models/NotificationDeliveryReceipt";
import {
  MAX_DELIVERY_ATTEMPTS,
  canRetryDelivery,
  clearDeliveryTransports,
  getDeliveryTransport,
  listDeliveryReceipts,
  nextRetryAtFor,
  openDeliveryReceipt,
  openDeliveryReceiptsForNotification,
  recordDeliveryOutcome,
  registerDeliveryTransport,
  retryDeliveryReceipt,
} from "../services/notificationDeliveryReceipts";
import { up as migrateUp, down as migrateDown } from "../db/migrations/009_notification_delivery_receipts";

// The controllers and middleware audit every privileged action; the trail is
// not what these tests assert, so keep it inert and DB-free.
vi.mock("../services/auditTrail", () => ({
  recordAuditEvent: vi.fn().mockResolvedValue(undefined),
}));
// Controllers call `connectDb()` before touching models. The suite already
// owns a live in-memory connection, so short-circuit the cached-connection
// helper instead of letting it re-dial MONGODB_URI.
vi.mock("../db/connectDb", () => ({
  default: vi.fn().mockResolvedValue({}),
}));

import { notificationRouter } from "../routes/notificationRoutes";
import { createAdminToken } from "../services/adminToken";
import { startHttpServer, jsonCall } from "./helpers/httpApp";

let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await NotificationDeliveryReceipt.init();
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  vi.clearAllMocks();
  await NotificationDeliveryReceipt.deleteMany({});
  // Reset the transport registry to the module baseline (in-app no-op) so a
  // transport registered in one test never leaks into the next.
  clearDeliveryTransports();
  registerDeliveryTransport("in_app", async () => {});
});

const baseOpen = {
  notificationId: "notif-1",
  recipientWallet: " Alice ",
  type: "purchase_receipt" as const,
  channel: "in_app" as const,
};

describe("delivery receipt service — open", () => {
  it("opens a pending receipt and collapses a repeat open to the same row", async () => {
    const first = await openDeliveryReceipt(baseOpen);
    expect(first.created).toBe(true);
    expect(first.receipt.status).toBe("pending");
    expect(first.receipt.recipientWallet).toBe("alice");
    expect(first.receipt.attempts).toBe(0);

    const second = await openDeliveryReceipt({ ...baseOpen, channel: "in_app" });
    expect(second.created).toBe(false);
    expect(second.receipt.id).toBe(first.receipt.id);
    expect(await NotificationDeliveryReceipt.countDocuments()).toBe(1);
  });

  it("scopes receipts by channel for the same notification", async () => {
    const inApp = await openDeliveryReceipt(baseOpen);
    const email = await openDeliveryReceipt({ ...baseOpen, channel: "email" });
    expect(inApp.created).toBe(true);
    expect(email.created).toBe(true);
    expect(await NotificationDeliveryReceipt.countDocuments()).toBe(2);
  });

  it("rejects a missing id, wallet, or unknown channel before writing", async () => {
    await expect(
      openDeliveryReceipt({ ...baseOpen, notificationId: "  " }),
    ).rejects.toThrow(/notificationId/);
    await expect(
      openDeliveryReceipt({ ...baseOpen, recipientWallet: " " }),
    ).rejects.toThrow(/wallet/);
    await expect(
      openDeliveryReceipt({ ...baseOpen, channel: "carrier_pigeon" as never }),
    ).rejects.toThrow(/channel/);
    expect(await NotificationDeliveryReceipt.countDocuments()).toBe(0);
  });
});

describe("delivery receipt service — outcomes", () => {
  it("marks a successful attempt delivered and stamps deliveredAt", async () => {
    await openDeliveryReceipt(baseOpen);
    const receipt = await recordDeliveryOutcome({
      notificationId: "notif-1",
      channel: "in_app",
      success: true,
    });
    expect(receipt.status).toBe("delivered");
    expect(receipt.attempts).toBe(1);
    expect(receipt.deliveredAt).toBeInstanceOf(Date);
    expect(receipt.nextRetryAt).toBeNull();
  });

  it("records a failure, bounds the error, and schedules a retry", async () => {
    await openDeliveryReceipt(baseOpen);
    const receipt = await recordDeliveryOutcome({
      notificationId: "notif-1",
      channel: "in_app",
      success: false,
      error: new Error("x".repeat(900)),
    });
    expect(receipt.status).toBe("failed");
    expect(receipt.attempts).toBe(1);
    expect((receipt.lastError ?? "").length).toBeLessThanOrEqual(500);
    expect(receipt.nextRetryAt).toBeInstanceOf(Date);
  });

  it("stops scheduling retries once attempts are exhausted", async () => {
    await openDeliveryReceipt({ ...baseOpen, maxAttempts: 1 });
    const receipt = await recordDeliveryOutcome({
      notificationId: "notif-1",
      channel: "in_app",
      success: false,
      error: new Error("permanent"),
    });
    expect(receipt.status).toBe("failed");
    expect(receipt.nextRetryAt).toBeNull();
  });

  it("throws when asked to record an outcome for a missing receipt", async () => {
    await expect(
      recordDeliveryOutcome({
        notificationId: "ghost",
        channel: "in_app",
        success: true,
      }),
    ).rejects.toThrow(/No delivery receipt/);
  });
});

describe("openDeliveryReceiptsForNotification", () => {
  it("confirms in-app delivery and leaves email pending", async () => {
    const receipts = await openDeliveryReceiptsForNotification({
      notificationId: "n-1",
      recipientWallet: "GUSER",
      type: "security_alert",
      channels: { inApp: true, email: true },
      dedupeKey: "evt-1",
    });
    const byChannel = Object.fromEntries(
      receipts.map((r) => [r.channel, r.status]),
    );
    expect(byChannel.in_app).toBe("delivered");
    expect(byChannel.email).toBe("pending");
    expect(await NotificationDeliveryReceipt.countDocuments()).toBe(2);
  });

  it("is idempotent so a replayed event never inflates attempts", async () => {
    const input = {
      notificationId: "n-2",
      recipientWallet: "GUSER",
      type: "prompt_update" as const,
      channels: { inApp: true, email: false },
    };
    await openDeliveryReceiptsForNotification(input);
    await openDeliveryReceiptsForNotification(input);
    const rows = await listDeliveryReceipts({ notificationId: "n-2" });
    expect(rows).toHaveLength(1);
    expect(rows[0].attempts).toBe(1);
    expect(rows[0].status).toBe("delivered");
  });

  it("returns an empty list when no notification id is available", async () => {
    const receipts = await openDeliveryReceiptsForNotification({
      notificationId: "",
      recipientWallet: "GUSER",
      type: "prompt_update",
      channels: { inApp: true, email: true },
    });
    expect(receipts).toEqual([]);
    expect(await NotificationDeliveryReceipt.countDocuments()).toBe(0);
  });
});

describe("retryDeliveryReceipt", () => {
  async function failedReceipt(overrides: Partial<{ maxAttempts: number }> = {}) {
    const opened = await openDeliveryReceipt({
      ...baseOpen,
      maxAttempts: overrides.maxAttempts,
    });
    await recordDeliveryOutcome({
      notificationId: "notif-1",
      channel: "in_app",
      success: false,
      error: new Error("first failure"),
    });
    return opened.receipt;
  }

  it("delivers on a successful retry", async () => {
    const { id } = await failedReceipt();
    registerDeliveryTransport("in_app", async () => {});
    const result = await retryDeliveryReceipt(id, getDeliveryTransport("in_app")!);
    expect(result.retried).toBe(true);
    expect(result.delivered).toBe(true);
    expect(result.receipt?.status).toBe("delivered");
    expect(result.receipt?.attempts).toBe(2);
  });

  it("keeps the receipt failed and counts the attempt when the retry fails", async () => {
    const { id } = await failedReceipt();
    const result = await retryDeliveryReceipt(id, async () => {
      throw new Error("receiver down");
    });
    expect(result.retried).toBe(true);
    expect(result.delivered).toBe(false);
    expect(result.receipt?.status).toBe("failed");
    expect(result.receipt?.attempts).toBe(2);
    expect(result.receipt?.lastError).toContain("receiver down");
  });

  it("reports not_found for an unknown id without throwing", async () => {
    const result = await retryDeliveryReceipt(
      new mongoose.Types.ObjectId().toString(),
      async () => {},
    );
    expect(result).toEqual({ retried: false, reason: "not_found", delivered: false });
  });

  it("skips an already delivered receipt", async () => {
    await openDeliveryReceipt(baseOpen);
    await recordDeliveryOutcome({
      notificationId: "notif-1",
      channel: "in_app",
      success: true,
    });
    const row = (await listDeliveryReceipts({ notificationId: "notif-1" }))[0];
    const result = await retryDeliveryReceipt(String(row._id), async () => {
      throw new Error("should not run");
    });
    expect(result.retried).toBe(false);
    expect(result.reason).toBe("already_delivered");
    expect(result.delivered).toBe(true);
  });

  it("skips a receipt that is not in the failed state", async () => {
    const { id } = await openDeliveryReceipt(baseOpen);
    const result = await retryDeliveryReceipt(id, async () => {});
    expect(result.retried).toBe(false);
    expect(result.reason).toBe("not_failed");
  });

  it("skips a receipt whose attempts are exhausted", async () => {
    const { id } = await failedReceipt({ maxAttempts: 1 });
    const result = await retryDeliveryReceipt(id, async () => {});
    expect(result.retried).toBe(false);
    expect(result.reason).toBe("attempts_exhausted");
  });
});

describe("retry eligibility helpers (pure)", () => {
  it("only a failed receipt under the attempt ceiling is retryable", () => {
    expect(canRetryDelivery("failed", 1, MAX_DELIVERY_ATTEMPTS)).toBe(true);
    expect(canRetryDelivery("failed", 3, 3)).toBe(false);
    expect(canRetryDelivery("delivered", 0, 3)).toBe(false);
    expect(canRetryDelivery("pending", 0, 3)).toBe(false);
  });

  it("schedules the next retry only while attempts remain", () => {
    const now = 1_700_000_000_000;
    expect(nextRetryAtFor(1, 3, now)).toEqual(new Date(now + 60_000));
    expect(nextRetryAtFor(3, 3, now)).toBeNull();
  });
});

describe("listDeliveryReceipts", () => {
  it("filters by status, channel, wallet, and notification id", async () => {
    await openDeliveryReceipt(baseOpen);
    await openDeliveryReceipt({ ...baseOpen, notificationId: "notif-2" });
    await recordDeliveryOutcome({
      notificationId: "notif-2",
      channel: "in_app",
      success: false,
      error: new Error("nope"),
    });

    expect(await listDeliveryReceipts({ status: "failed" })).toHaveLength(1);
    expect(await listDeliveryReceipts({ status: "pending" })).toHaveLength(1);
    expect(await listDeliveryReceipts({ channel: "in_app" })).toHaveLength(2);
    expect(await listDeliveryReceipts({ wallet: "ALICE" })).toHaveLength(2);
    expect(await listDeliveryReceipts({ notificationId: "notif-2" })).toHaveLength(1);
    expect(await listDeliveryReceipts({ channel: "email" })).toHaveLength(0);
  });
});

describe("delivery receipt retention migration (#1344)", () => {
  it("builds the unique dedupe index plus the operator query indexes", async () => {
    const collection = {
      createIndex: vi.fn().mockResolvedValue("index"),
    };
    await migrateUp({ collection: () => collection } as never);
    expect(collection.createIndex).toHaveBeenCalledWith(
      { notificationId: 1, channel: 1 },
      { unique: true, name: "notificationId_1_channel_1" },
    );
    expect(collection.createIndex).toHaveBeenCalledWith(
      { status: 1, nextRetryAt: 1 },
      { name: "status_1_nextRetryAt_1" },
    );
    expect(collection.createIndex).toHaveBeenCalledWith(
      { recipientWallet: 1, createdAt: -1 },
      { name: "recipientWallet_1_createdAt_-1" },
    );
  });

  it("rolls back every index it created and tolerates missing ones", async () => {
    const dropIndex = vi
      .fn()
      .mockResolvedValueOnce("dropped")
      .mockRejectedValueOnce(new Error("index not found"))
      .mockResolvedValueOnce("dropped");
    await migrateDown({ collection: () => ({ dropIndex }) } as never);
    expect(dropIndex.mock.calls.map((c) => c[0])).toEqual([
      "notificationId_1_channel_1",
      "status_1_nextRetryAt_1",
      "recipientWallet_1_createdAt_-1",
    ]);
  });
});

describe("delivery receipt authorization (#1344)", () => {
  const originalSecret = process.env.ADMIN_TOKEN_SECRET;
  const originalAudience = process.env.ADMIN_TOKEN_AUDIENCE;
  let server: Awaited<ReturnType<typeof startHttpServer>>;

  beforeAll(async () => {
    process.env.ADMIN_TOKEN_SECRET = "a-sufficiently-long-admin-secret";
    process.env.ADMIN_TOKEN_AUDIENCE = "receipts-admin-test";
    server = await startHttpServer((app) =>
      app.use("/api/notifications", notificationRouter),
    );
  });

  afterAll(async () => {
    await server.close();
    process.env.ADMIN_TOKEN_SECRET = originalSecret;
    process.env.ADMIN_TOKEN_AUDIENCE = originalAudience;
  });

  function token(scope: string[]): string {
    return createAdminToken(process.env.ADMIN_TOKEN_SECRET!, {
      sub: "ops",
      scope,
      iss: "ops-cli",
      aud: "receipts-admin-test",
    }).token;
  }

  it("rejects an unauthenticated receipts read with 401", async () => {
    const res = await jsonCall(server.baseUrl, "/api/notifications/receipts");
    expect(res.status).toBe(401);
  });

  it("rejects a read-scoped token on the retry route with 401", async () => {
    const res = await jsonCall(
      server.baseUrl,
      `/api/notifications/receipts/${new mongoose.Types.ObjectId()}/retry`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token(["notification:read"])}`,
          "idempotency-key": "k1",
        },
      },
    );
    expect(res.status).toBe(401);
  });

  it("fails closed when admin auth is unconfigured", async () => {
    delete process.env.ADMIN_TOKEN_SECRET;
    const res = await jsonCall(server.baseUrl, "/api/notifications/receipts");
    expect(res.status).toBe(503);
    process.env.ADMIN_TOKEN_SECRET = "a-sufficiently-long-admin-secret";
  });

  it("mounts the admin guard on both receipt routes", () => {
    for (const [method, path] of [
      ["get", "/receipts"],
      ["post", "/receipts/:id/retry"],
    ] as const) {
      const layer = (notificationRouter as any).stack.find(
        (entry: any) =>
          entry.route?.path === path && entry.route.methods[method],
      );
      expect(layer, `${method} ${path}`).toBeTruthy();
      expect(layer.route.stack.map((s: any) => s.name)).toContain(
        "adminAuthMiddleware",
      );
    }
  });

  it("lists receipts for an operator holding notification:read", async () => {
    await openDeliveryReceipt(baseOpen);
    const res = await jsonCall(server.baseUrl, "/api/notifications/receipts", {
      headers: { authorization: `Bearer ${token(["notification:read"])}` },
    });
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(1);
    expect(res.body.receipts[0].notificationId).toBe("notif-1");
  });

  it("rejects an invalid status filter with 400", async () => {
    const res = await jsonCall(
      server.baseUrl,
      "/api/notifications/receipts?status=bogus",
      { headers: { authorization: `Bearer ${token(["notification:read"])}` } },
    );
    expect(res.status).toBe(400);
  });

  it("retries a failed receipt for a writer and reports the outcome", async () => {
    await openDeliveryReceipt(baseOpen);
    await recordDeliveryOutcome({
      notificationId: "notif-1",
      channel: "in_app",
      success: false,
      error: new Error("first attempt failed"),
    });
    const row = (await listDeliveryReceipts({ notificationId: "notif-1" }))[0];

    const res = await jsonCall(
      server.baseUrl,
      `/api/notifications/receipts/${row._id}/retry`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token(["notification:write"])}`,
          "idempotency-key": "retry-1",
        },
      },
    );
    expect(res.status).toBe(200);
    expect(res.body.retried).toBe(true);
    expect(res.body.delivered).toBe(true);
    expect(res.body.receipt.status).toBe("delivered");
  });

  it("returns 404 when the receipt does not exist", async () => {
    const res = await jsonCall(
      server.baseUrl,
      `/api/notifications/receipts/${new mongoose.Types.ObjectId()}/retry`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token(["notification:write"])}`,
          "idempotency-key": "retry-404",
        },
      },
    );
    expect(res.status).toBe(404);
  });

  it("returns 422 when no transport is configured for the receipt channel", async () => {
    await openDeliveryReceipt({ ...baseOpen, channel: "email" });
    await recordDeliveryOutcome({
      notificationId: "notif-1",
      channel: "email",
      success: false,
      error: new Error("smtp down"),
    });
    const row = (await listDeliveryReceipts({ notificationId: "notif-1" }))[0];

    const res = await jsonCall(
      server.baseUrl,
      `/api/notifications/receipts/${row._id}/retry`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token(["notification:write"])}`,
          "idempotency-key": "retry-422",
        },
      },
    );
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("NO_DELIVERY_TRANSPORT");
  });

  it("returns 409 when the receipt is not retryable", async () => {
    const { id } = await openDeliveryReceipt(baseOpen);
    const res = await jsonCall(
      server.baseUrl,
      `/api/notifications/receipts/${id}/retry`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token(["notification:write"])}`,
          "idempotency-key": "retry-409",
        },
      },
    );
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("DELIVERY_NOT_RETRYABLE");
    expect(res.body.reason).toBe("not_failed");
  });
});
