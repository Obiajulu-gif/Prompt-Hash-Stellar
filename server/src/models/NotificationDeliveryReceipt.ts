/**
 * Notification delivery receipt (#1344).
 *
 * Deduplication guarantees a logical event is *persisted* exactly once (see
 * `docs/operations/notification-and-webhook-deduplication.md`). A delivery
 * receipt answers the follow-up question: was that notification actually
 * *delivered* on each channel it was routed to, and if not, can it be retried?
 *
 * One receipt exists per `(notificationId, channel)` — the unique index keeps
 * concurrent writers from opening two receipts for the same channel. Receipts
 * are deliberately separate from the `Notification` row so delivery state can
 * change (and fail/retry) without rewriting the notification's content.
 *
 * Lifecycle (`status`):
 *   pending    — receipt opened, channel dispatch not yet attempted
 *   delivered  — the channel accepted the delivery (`deliveredAt` set)
 *   failed     — the last attempt failed; `nextRetryAt` is set while attempts
 *                remain, and `null` once `maxAttempts` is exhausted
 *
 * Receipts carry no sensitive payload data — only reference ids, a bounded
 * error string, and counters, mirroring the privacy contract of `Notification`.
 */

import mongoose, { Schema, Document } from "mongoose";
import { NOTIFICATION_TYPES, type NotificationType } from "./Notification";

export type DeliveryChannel = "in_app" | "email" | "webhook";
export type DeliveryReceiptStatus = "pending" | "delivered" | "failed";

export const DELIVERY_CHANNELS: DeliveryChannel[] = [
  "in_app",
  "email",
  "webhook",
];

export const DELIVERY_RECEIPT_STATUSES: DeliveryReceiptStatus[] = [
  "pending",
  "delivered",
  "failed",
];

export interface INotificationDeliveryReceipt extends Document {
  /** Id of the `Notification` row this receipt tracks. */
  notificationId: string;
  recipientWallet: string;
  type: NotificationType;
  channel: DeliveryChannel;
  status: DeliveryReceiptStatus;
  /** Number of dispatch attempts made so far. */
  attempts: number;
  /** Attempt ceiling before the receipt is permanently failed. */
  maxAttempts: number;
  /** Bounded last error string; never contains sensitive payload data. */
  lastError: string | null;
  /** Dedupe key of the originating event, retained for correlation. */
  dedupeKey: string | null;
  deliveredAt: Date | null;
  lastAttemptAt: Date | null;
  /** Scheduled time for the next automatic retry; `null` when terminal. */
  nextRetryAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const notificationDeliveryReceiptSchema = new Schema<INotificationDeliveryReceipt>(
  {
    notificationId: {
      type: String,
      required: true,
      index: true,
    },
    recipientWallet: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    type: {
      type: String,
      required: true,
      enum: NOTIFICATION_TYPES,
    },
    channel: {
      type: String,
      required: true,
      enum: DELIVERY_CHANNELS,
    },
    status: {
      type: String,
      required: true,
      enum: DELIVERY_RECEIPT_STATUSES,
      default: "pending",
      index: true,
    },
    attempts: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    maxAttempts: {
      type: Number,
      required: true,
      default: 3,
      min: 1,
    },
    lastError: {
      type: String,
      default: null,
    },
    dedupeKey: {
      type: String,
      default: null,
    },
    deliveredAt: {
      type: Date,
      default: null,
    },
    lastAttemptAt: {
      type: Date,
      default: null,
    },
    nextRetryAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true },
);

// Exactly one receipt per notification/channel; the insert-first path relies
// on this to collapse concurrent opens (duplicate-key = "already exists").
notificationDeliveryReceiptSchema.index(
  { notificationId: 1, channel: 1 },
  { unique: true },
);
// Operator queries: "what is failed and due for retry?".
notificationDeliveryReceiptSchema.index({ status: 1, nextRetryAt: 1 });
notificationDeliveryReceiptSchema.index({ recipientWallet: 1, createdAt: -1 });

const NotificationDeliveryReceipt =
  mongoose.models.NotificationDeliveryReceipt ||
  mongoose.model<INotificationDeliveryReceipt>(
    "NotificationDeliveryReceipt",
    notificationDeliveryReceiptSchema,
  );

export default NotificationDeliveryReceipt;
