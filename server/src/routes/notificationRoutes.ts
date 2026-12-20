/**
 * Notification routes — in-app notification center (#notification-center).
 *
 * All routes are wallet-scoped. The walletAddress path parameter identifies
 * the recipient; no additional auth middleware is applied here because the
 * server is a read-through cache and notifications contain no sensitive data.
 * Production deployments may add wallet-signature verification ahead of these
 * routes via requireWalletAuth if needed.
 */

import express from "express";
import {
  GetNotifications,
  GetUnreadCount,
  MarkAsRead,
  ClearNotifications,
  GetNotificationPreferences,
  UpdateNotificationPreferences,
  ListNotificationDeliveryReceipts,
  RetryNotificationDelivery,
} from "../controllers/notificationControllers";
import { requireAdminScope } from "../middleware/adminAuth";
import { requireIdempotency } from "../middleware/idempotency";

export const notificationRouter = express.Router();

// ── Delivery receipts (admin) — notification deduplication + receipts (#1344)
// Registered before the generic `/:walletAddress` routes so the literal
// `/receipts` prefix always wins the match (a single-segment `/:walletAddress`
// would otherwise capture `GET /receipts`).
notificationRouter.get(
  "/receipts",
  requireAdminScope("notification:read"),
  ListNotificationDeliveryReceipts,
);
notificationRouter.post(
  "/receipts/:id/retry",
  requireAdminScope("notification:write"),
  requireIdempotency,
  RetryNotificationDelivery,
);

// Preference routes are registered before the generic wallet routes for
// clarity; Express only matches `/:walletAddress` for a single path segment,
// so `/x/preferences` never falls through to the notifications list.
notificationRouter.get(
  "/:walletAddress/preferences",
  GetNotificationPreferences,
);
notificationRouter.put(
  "/:walletAddress/preferences",
  UpdateNotificationPreferences,
);

notificationRouter.get("/:walletAddress", GetNotifications);

// Unread badge count
notificationRouter.get("/:walletAddress/unread-count", GetUnreadCount);

// Mark all (or a single notification via body.notificationId) as read
notificationRouter.post("/:walletAddress/mark-read", MarkAsRead);

// Hard-delete all notifications for the wallet (does not touch AuditLog)
notificationRouter.delete("/:walletAddress", ClearNotifications);

// Preferences CRUD
notificationRouter.get(
  "/:walletAddress/preferences",
  GetNotificationPreferences,
);
notificationRouter.put(
  "/:walletAddress/preferences",
  UpdateNotificationPreferences,
);
