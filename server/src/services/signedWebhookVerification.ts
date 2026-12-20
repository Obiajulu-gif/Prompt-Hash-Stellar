/**
 * Signed webhook timestamp and replay checks (#1399).
 * Signature = HMAC-SHA256(secret, `${timestamp}.${body}`), hex. A request is
 * accepted only if the signature matches (constant time), the timestamp is
 * within the tolerance window, and the signature has not been seen before.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export type WebhookRejection = "bad_timestamp" | "stale_timestamp" | "bad_signature" | "replayed";

export function signWebhook(secret: string, timestamp: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

export function createWebhookVerifier(opts: { secret: string; toleranceSec?: number; now?: () => number }) {
  const tolerance = opts.toleranceSec ?? 300;
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const seen = new Map<string, number>(); // signature -> expiry (sec)

  return function verify(timestamp: number, body: string, signature: string): { ok: true } | { ok: false; reason: WebhookRejection } {
    if (!Number.isInteger(timestamp)) return { ok: false, reason: "bad_timestamp" };
    const t = now();
    if (Math.abs(t - timestamp) > tolerance) return { ok: false, reason: "stale_timestamp" };

    const expected = Buffer.from(signWebhook(opts.secret, timestamp, body), "hex");
    const given = Buffer.from(typeof signature === "string" ? signature : "", "hex");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return { ok: false, reason: "bad_signature" };
    }

    for (const [sig, expires] of seen) if (expires <= t) seen.delete(sig);
    if (seen.has(signature)) return { ok: false, reason: "replayed" };
    seen.set(signature, timestamp + tolerance + 1);
    return { ok: true };
  };
}
