/**
 * Notification delivery receipts (#1344).
 *
 * A receipt records the delivery outcome for one `(notificationId, channel)`
 * pair. The module is the single entry point for opening receipts, recording
 * outcomes, and retrying a failed delivery.
 *
 * Design rules:
 *  - Opens are insert-first: the unique `(notificationId, channel)` index
 *    collapses concurrent opens, and a duplicate-key error is the "already
 *    exists" path (identical to the notification dedupe contract).
 *  - Outcomes are recorded by `recordDeliveryOutcome`; a failed outcome
 *    increments `attempts` and schedules `nextRetryAt` while attempts remain.
 *  - A retry runs a `DeliveryTransport` and records its outcome. Transports are
 *    resolved from a small registry so callers (and tests) can supply a channel
 *    implementation without the service depending on SMTP/webhook clients.
 *
 * Storage errors other than duplicate-key are rethrown so an outage is never
 * mistaken for a successful open.
 */

import NotificationDeliveryReceipt, {
  DELIVERY_CHANNELS,
  type DeliveryChannel,
  type DeliveryReceiptStatus,
} from "../models/NotificationDeliveryReceipt";
import type { NotificationType } from "../models/Notification";

export const MAX_DELIVERY_ATTEMPTS = 3;
export const DELIVERY_RETRY_BACKOFF_MS = 60_000;
const MAX_ERROR_LENGTH = 500;
const DUPLICATE_KEY_CODE = 11000;
const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 500;

export class DeliveryReceiptInputError extends Error {}

/** A transport performs the actual channel dispatch for a retry. */
export type DeliveryTransport = (
  receipt: DeliveryReceiptSnapshot,
) => Promise<void>;

/** Serialisable view of a receipt, safe to hand to a transport or an API. */
export interface DeliveryReceiptSnapshot {
  id: string;
  notificationId: string;
  recipientWallet: string;
  type: NotificationType;
  channel: DeliveryChannel;
  status: DeliveryReceiptStatus;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  deliveredAt: Date | null;
  nextRetryAt: Date | null;
}

export type DeliveryRetrySkipReason =
  | "not_found"
  | "already_delivered"
  | "not_failed"
  | "attempts_exhausted";

export interface DeliveryRetryResult {
  retried: boolean;
  reason?: DeliveryRetrySkipReason;
  receipt?: DeliveryReceiptSnapshot;
  delivered: boolean;
}

// ── Transport registry ────────────────────────────────────────────────────────

const transports = new Map<DeliveryChannel, DeliveryTransport>();

/** Register (or replace) the transport used to retry a channel. */
export function registerDeliveryTransport(
  channel: DeliveryChannel,
  transport: DeliveryTransport,
): void {
  transports.set(channel, transport);
}

/** Resolve the transport for a channel, or `undefined` when unconfigured. */
export function getDeliveryTransport(
  channel: DeliveryChannel,
): DeliveryTransport | undefined {
  return transports.get(channel);
}

/** Clear all registered transports. Used by tests for isolation. */
export function clearDeliveryTransports(): void {
  transports.clear();
}

// In-app delivery succeeds as soon as the `Notification` row is persisted, so
// its retry transport is a confirmation no-op.
registerDeliveryTransport("in_app", async () => {});

// ── Pure helpers ──────────────────────────────────────────────────────────────

/**
 * A failed receipt is retryable while attempts remain. Exported so callers and
 * tests can reason about retry eligibility without touching the database.
 */
export function canRetryDelivery(
  status: DeliveryReceiptStatus,
  attempts: number,
  maxAttempts: number,
): boolean {
  return status === "failed" && attempts < maxAttempts;
}

/** Next retry time, or `null` once `maxAttempts` is reached. */
export function nextRetryAtFor(
  attempts: number,
  maxAttempts: number,
  now: number,
  backoffMs: number = DELIVERY_RETRY_BACKOFF_MS,
): Date | null {
  return attempts < maxAttempts ? new Date(now + backoffMs) : null;
}

function isDuplicateKeyError(error: unknown): boolean {
  return (error as { code?: number } | null)?.code === DUPLICATE_KEY_CODE;
}

function truncateError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, MAX_ERROR_LENGTH);
}

function toSnapshot(
  doc: InstanceType<typeof NotificationDeliveryReceipt>,
): DeliveryReceiptSnapshot {
  return {
    id: String(doc._id),
    notificationId: doc.notificationId,
    recipientWallet: doc.recipientWallet,
    type: doc.type,
    channel: doc.channel,
    status: doc.status,
    attempts: doc.attempts,
    maxAttempts: doc.maxAttempts,
    lastError: doc.lastError ?? null,
    deliveredAt: doc.deliveredAt ?? null,
    nextRetryAt: doc.nextRetryAt ?? null,
  };
}

async function applyOutcome(
  receipt: InstanceType<typeof NotificationDeliveryReceipt>,
  success: boolean,
  error?: unknown,
): Promise<DeliveryReceiptSnapshot> {
  const now = Date.now();
  const attempts = receipt.attempts + 1;
  const update = success
    ? {
        status: "delivered" as const,
        attempts,
        lastError: null,
        deliveredAt: new Date(now),
        lastAttemptAt: new Date(now),
        nextRetryAt: null,
      }
    : {
        status: "failed" as const,
        attempts,
        lastError: truncateError(error),
        lastAttemptAt: new Date(now),
        nextRetryAt: nextRetryAtFor(attempts, receipt.maxAttempts, now),
      };

  const updated = await NotificationDeliveryReceipt.findByIdAndUpdate(
    receipt._id,
    { $set: update },
    { new: true },
  );
  return toSnapshot(updated ?? receipt);
}

// ── Public API ────────────────────────────────────────────────────────────────

export interface OpenDeliveryReceiptInput {
  notificationId: string;
  recipientWallet: string;
  type: NotificationType;
  channel: DeliveryChannel;
  dedupeKey?: string | null;
  maxAttempts?: number;
}

export interface OpenDeliveryReceiptResult {
  created: boolean;
  receipt: DeliveryReceiptSnapshot;
}

/**
 * Open a `pending` receipt for one notification/channel. Idempotent: a repeat
 * open returns the existing receipt with `created: false`.
 */
export async function openDeliveryReceipt(
  input: OpenDeliveryReceiptInput,
): Promise<OpenDeliveryReceiptResult> {
  const notificationId = input.notificationId?.trim();
  const wallet = input.recipientWallet?.trim().toLowerCase();
  if (!notificationId) {
    throw new DeliveryReceiptInputError("A non-empty notificationId is required.");
  }
  if (!wallet) {
    throw new DeliveryReceiptInputError("A non-empty recipient wallet is required.");
  }
  if (!DELIVERY_CHANNELS.includes(input.channel)) {
    throw new DeliveryReceiptInputError(
      `Unknown delivery channel: ${input.channel}`,
    );
  }

  try {
    const created = await NotificationDeliveryReceipt.create({
      notificationId,
      recipientWallet: wallet,
      type: input.type,
      channel: input.channel,
      status: "pending",
      attempts: 0,
      maxAttempts: input.maxAttempts ?? MAX_DELIVERY_ATTEMPTS,
      lastError: null,
      dedupeKey: input.dedupeKey ?? null,
      deliveredAt: null,
      lastAttemptAt: null,
      nextRetryAt: null,
    });
    return { created: true, receipt: toSnapshot(created) };
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const existing = await NotificationDeliveryReceipt.findOne({
      notificationId,
      channel: input.channel,
    });
    if (!existing) throw error;
    return { created: false, receipt: toSnapshot(existing) };
  }
}

export interface RecordDeliveryOutcomeInput {
  notificationId: string;
  channel: DeliveryChannel;
  success: boolean;
  error?: unknown;
}

/**
 * Record the outcome of a dispatch attempt. Successful outcomes move the
 * receipt to `delivered`; failures increment `attempts` and schedule a retry
 * while attempts remain. Throws when no receipt exists (callers must open one).
 */
export async function recordDeliveryOutcome(
  input: RecordDeliveryOutcomeInput,
): Promise<DeliveryReceiptSnapshot> {
  const receipt = await NotificationDeliveryReceipt.findOne({
    notificationId: input.notificationId,
    channel: input.channel,
  });
  if (!receipt) {
    throw new DeliveryReceiptInputError(
      `No delivery receipt for ${input.notificationId}:${input.channel}`,
    );
  }
  return applyOutcome(receipt, input.success, input.error);
}

export async function getDeliveryReceiptById(id: string) {
  return NotificationDeliveryReceipt.findById(id).lean();
}

/**
 * Retry a failed receipt by id. Skips (rather than throws) when the receipt is
 * missing, already delivered, mid-flight, or out of attempts, so the caller can
 * map the skip to an HTTP status. The retry runs `transport` and records its
 * outcome in all cases.
 */
export async function retryDeliveryReceipt(
  id: string,
  transport: DeliveryTransport,
): Promise<DeliveryRetryResult> {
  const receipt = await NotificationDeliveryReceipt.findById(id);
  if (!receipt) {
    return { retried: false, reason: "not_found", delivered: false };
  }
  if (receipt.status === "delivered") {
    return {
      retried: false,
      reason: "already_delivered",
      delivered: true,
      receipt: toSnapshot(receipt),
    };
  }
  if (receipt.status !== "failed") {
    return {
      retried: false,
      reason: "not_failed",
      delivered: false,
      receipt: toSnapshot(receipt),
    };
  }
  if (!canRetryDelivery(receipt.status, receipt.attempts, receipt.maxAttempts)) {
    return {
      retried: false,
      reason: "attempts_exhausted",
      delivered: false,
      receipt: toSnapshot(receipt),
    };
  }

  try {
    await transport(toSnapshot(receipt));
    const updated = await applyOutcome(receipt, true);
    return { retried: true, delivered: true, receipt: updated };
  } catch (error) {
    const updated = await applyOutcome(receipt, false, error);
    return { retried: true, delivered: false, receipt: updated };
  }
}

export interface OpenReceiptsForNotificationInput {
  notificationId: string;
  recipientWallet: string;
  type: NotificationType;
  /** Channels the routing plan enabled for this notification. */
  channels: { inApp: boolean; email: boolean };
  dedupeKey?: string | null;
}

/**
 * Open the delivery receipts for a freshly persisted notification.
 *
 * In-app delivery is complete once the `Notification` row is durable, so its
 * receipt is recorded as `delivered` on creation. The email channel is opened
 * `pending` for the email dispatcher to advance via `recordDeliveryOutcome`.
 *
 * Idempotent: re-delivering the same logical event (duplicate `dedupeKey`)
 * returns the existing receipts untouched, so repeated calls never inflate
 * `attempts`. Every open is best-effort — a receipt failure must never block
 * or roll back the notification itself — so errors are swallowed and omitted
 * from the returned list.
 */
export async function openDeliveryReceiptsForNotification(
  input: OpenReceiptsForNotificationInput,
): Promise<DeliveryReceiptSnapshot[]> {
  if (!input.notificationId) return [];
  const receipts: DeliveryReceiptSnapshot[] = [];

  if (input.channels.inApp) {
    try {
      const opened = await openDeliveryReceipt({
        notificationId: input.notificationId,
        recipientWallet: input.recipientWallet,
        type: input.type,
        channel: "in_app",
        dedupeKey: input.dedupeKey ?? null,
      });
      receipts.push(
        opened.created
          ? await recordDeliveryOutcome({
              notificationId: input.notificationId,
              channel: "in_app",
              success: true,
            })
          : opened.receipt,
      );
    } catch {
      // Best-effort: never block notification delivery on a receipt write.
    }
  }

  if (input.channels.email) {
    try {
      const opened = await openDeliveryReceipt({
        notificationId: input.notificationId,
        recipientWallet: input.recipientWallet,
        type: input.type,
        channel: "email",
        dedupeKey: input.dedupeKey ?? null,
      });
      receipts.push(opened.receipt);
    } catch {
      // Best-effort: never block notification delivery on a receipt write.
    }
  }

  return receipts;
}

export interface DeliveryReceiptFilter {
  status?: DeliveryReceiptStatus;
  channel?: DeliveryChannel;
  wallet?: string;
  notificationId?: string;
  limit?: number;
}

/** Operator view of receipts, most recently created first. */
export async function listDeliveryReceipts(
  filter: DeliveryReceiptFilter = {},
) {
  const query: Record<string, unknown> = {};
  if (filter.status) query.status = filter.status;
  if (filter.channel) query.channel = filter.channel;
  if (filter.notificationId) query.notificationId = filter.notificationId;
  if (filter.wallet) query.recipientWallet = filter.wallet.trim().toLowerCase();

  return NotificationDeliveryReceipt.find(query)
    .sort({ createdAt: -1, _id: -1 })
    .limit(Math.min(filter.limit ?? DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT))
    .lean();
}
