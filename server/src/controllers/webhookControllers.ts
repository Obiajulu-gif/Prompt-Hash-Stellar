import { Request, Response } from "express";
import { randomBytes } from "crypto";
import connectDb from "../db/connectDb";
import WebhookSubscription from "../models/WebhookSubscription";
import { listDeadLetters, replayDeadLetter, rotateSigningKey } from "../services/webhookOutbox";
import { enforceUrlAllowList } from "../services/allowListPolicy";
import { paramString } from "./requestParams";
import {
  getWebhookDedupeRecord,
  listWebhookDedupeRecords,
  releaseWebhookDelivery,
  type WebhookDedupeFilter,
} from "../services/deduplication";
import { recordAuditEvent } from "../services/auditTrail";

export const RegisterWebhook = async (req: Request, res: Response): Promise<Response> => {
  try {
    await connectDb();
    const { walletAddress, url, events } = req.body;

    if (!walletAddress || !url) {
      return res.status(400).json({ error: "walletAddress and url are required." });
    }

    // Strict destination allow-list (#1025): refuse internal, IP-literal,
    // non-https or non-allow-listed targets before they are ever stored.
    const destination = enforceUrlAllowList(url, "webhook_destination", {
      context: "webhook_registration",
    });
    if (!destination.allowed) {
      return res.status(400).json({ error: destination.message, code: destination.code });
    }

    const secret = randomBytes(32).toString("hex");
    const allowedEvents = ["PromptPurchased", "PromptOwnershipTransferred"];
    const resolvedEvents = Array.isArray(events)
      ? events.filter((e: string) => allowedEvents.includes(e))
      : ["PromptPurchased"];

    const existing = await WebhookSubscription.findOne({
      walletAddress: walletAddress.toLowerCase(),
    });

    if (existing) {
      existing.url = url;
      existing.events = resolvedEvents;
      existing.active = true;
      existing.failureCount = 0;
      await existing.save();
      return res.status(200).json({ message: "Webhook updated.", id: existing._id, secret });
    }

    const sub = new WebhookSubscription({
      walletAddress: walletAddress.toLowerCase(),
      url,
      secret,
      events: resolvedEvents,
    });
    await sub.save();

    return res.status(201).json({ message: "Webhook registered.", id: sub._id, secret });
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
};

export const GetWebhook = async (req: Request, res: Response): Promise<Response> => {
  try {
    await connectDb();
    const { walletAddress } = req.query;

    if (!walletAddress) {
      return res.status(400).json({ error: "walletAddress query param is required." });
    }

    const sub = await WebhookSubscription.findOne({
      walletAddress: String(walletAddress).toLowerCase(),
    }).select("-secret");

    if (!sub) return res.status(404).json({ error: "No webhook registered for this wallet." });

    return res.json(sub);
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
};

export const DeleteWebhook = async (req: Request, res: Response): Promise<Response> => {
  try {
    await connectDb();
    const { walletAddress } = req.body;

    if (!walletAddress) {
      return res.status(400).json({ error: "walletAddress is required." });
    }

    await WebhookSubscription.deleteOne({ walletAddress: walletAddress.toLowerCase() });
    return res.status(200).json({ message: "Webhook removed." });
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
};

/**
 * GET /api/webhooks/dead-letters?subscriptionId=&limit=
 * Admin inspection of deliveries that exhausted retries (#536).
 */
export const ListWebhookDeadLetters = async (req: Request, res: Response): Promise<Response> => {
  try {
    await connectDb();
    const { subscriptionId, limit } = req.query;
    const rows = await listDeadLetters({
      subscriptionId: subscriptionId ? String(subscriptionId) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
    return res.status(200).json(rows);
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
};

/**
 * POST /api/webhooks/dead-letters/:id/replay
 * Admin-triggered redelivery of a single dead-lettered event (#536).
 */
export const ReplayWebhookDeadLetter = async (req: Request, res: Response): Promise<Response> => {
  try {
    await connectDb();
    const replayed = await replayDeadLetter(paramString(req.params.id));
    if (!replayed) {
      return res.status(404).json({ error: "No dead-lettered event found with that id." });
    }
    return res.status(200).json({ message: "Queued for redelivery." });
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
};

/**
 * POST /api/webhooks/:id/rotate-secret
 * Admin-triggered signing-key rotation for one subscription (#536).
 */
export const RotateWebhookSecret = async (req: Request, res: Response): Promise<Response> => {
  try {
    await connectDb();
    const newSecret = await rotateSigningKey(paramString(req.params.id));
    if (!newSecret) {
      return res.status(404).json({ error: "No webhook subscription found with that id." });
    }
    return res.status(200).json({ message: "Signing key rotated.", secret: newSecret });
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
};

const WEBHOOK_DEDUPE_STATUSES = ["in_flight", "processed", "failed"] as const;

/**
 * GET /api/webhooks/dedupe?key=&status=&source=&limit=
 *
 * Admin inspection of the inbound deduplication ledger (#1180). Without a
 * `key`, returns the most recently touched records so operators can find
 * deliveries stuck `in_flight` or repeatedly `failed`. The scoped key is
 * `webhook:<source>:<eventId>`.
 */
export const ListWebhookDedupeRecords = async (
  req: Request,
  res: Response,
): Promise<Response> => {
  try {
    await connectDb();
    const { key, status, source, limit } = req.query;

    if (key) {
      const record = await getWebhookDedupeRecord(String(key));
      if (!record) {
        return res.status(404).json({ error: "No deduplication record found for that key." });
      }
      return res.status(200).json(record);
    }

    if (status && !(WEBHOOK_DEDUPE_STATUSES as readonly string[]).includes(String(status))) {
      return res.status(400).json({
        error: `status must be one of: ${WEBHOOK_DEDUPE_STATUSES.join(", ")}.`,
      });
    }

    const rows = await listWebhookDedupeRecords({
      status: status ? (String(status) as WebhookDedupeFilter["status"]) : undefined,
      source: source ? String(source) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
    return res.status(200).json(rows);
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
};

/**
 * POST /api/webhooks/dedupe/:id/release
 *
 * Operator rollback for an in-flight or failed reservation (#1180). Releasing
 * lets the next provider retry run processing again; it never deletes a
 * completed record, so a `processed` event cannot be replayed by this route.
 */
export const ReleaseWebhookDedupeRecord = async (
  req: Request & { admin?: { sub?: string }; requestId?: string | null },
  res: Response,
): Promise<Response> => {
  try {
    await connectDb();
    const released = await releaseWebhookDelivery(req.params.id);
    if (!released) {
      return res.status(404).json({
        error: "No in-flight or failed deduplication record found with that id.",
      });
    }

    void recordAuditEvent({
      action: "webhook_dedupe_released",
      result: "success",
      actor: req.admin?.sub ?? null,
      target: req.params.id,
      targetType: "webhook_dedupe_record",
      requestId: req.requestId ?? null,
      reason: "Operator released a webhook deduplication reservation for retry.",
    });

    return res
      .status(200)
      .json({ message: "Deduplication record released; the next delivery will be processed." });
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
};
