/**
 * Malformed Payload & Replay Attack Fixture Evaluator (Issue #1119).
 *
 * Loads versioned adversarial fixtures from `server/fixtures/security-payloads/`
 * and evaluates them against:
 *  1. Source allow-list & scope authorization
 *  2. Payload size, JSON structure, nesting depth, control-character, and
 *     prototype-pollution validation
 *  3. Production HMAC-SHA256 signature & replay-window verification
 *     (`verifyInboundSignature` from `inboundWebhookProcessor.ts`)
 *  4. Idempotency / replay deduplication with safe distinction between
 *     malicious replays of processed events vs. legitimate retries of
 *     transiently failed events.
 */

import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { verifyInboundSignature } from "./inboundWebhookProcessor";

export const SECURITY_FIXTURE_DIR = path.resolve(
  __dirname,
  "../../fixtures/security-payloads",
);
export const FIXTURE_SIGNING_SECRET =
  "security-fixture-test-secret-not-for-production";
export const FIXTURE_SIMULATED_NOW = Date.parse("2026-01-15T12:00:00.000Z");
export const MAX_PAYLOAD_BYTES = 64 * 1024; // 64 KiB
export const MAX_JSON_DEPTH = 8;
export const REPLAY_WINDOW_MS = 5 * 60 * 1_000;

export const TRUSTED_WEBHOOK_SOURCES: ReadonlySet<string> = new Set([
  "soroban-indexer",
  "horizon-watcher",
  "stripe-bridge",
]);
export const REQUIRED_INBOUND_SCOPE = "webhooks:inbound";

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export type SecurityFixtureStatus =
  | "processed"
  | "transient_failure"
  | "rejected_malformed"
  | "rejected_replay"
  | "rejected_signature"
  | "rejected_unauthorized";

export interface SecurityPayloadFixture {
  id: string;
  category: string;
  eventId: string;
  deliveryId: string;
  substitutedDeliveryId?: string;
  source: string;
  sourceScopes: string[];
  eventType: string;
  timestampOffsetSeconds: number;
  signatureMode: "valid" | "invalid" | "tampered_body" | "swapped_delivery_id";
  rawBody: string;
  tamperedBody?: string;
  padBytes?: number;
  deliveries?: number;
  failFirstHandlerAttempt?: boolean;
  expectedStatus: SecurityFixtureStatus;
  expectedReasonCode?: string;
  expectedSideEffects?: number;
}

export interface SecurityFixtureFile {
  schemaVersion: string;
  description: string;
  fixtures: SecurityPayloadFixture[];
}

export interface FixtureDeliveryOutcome {
  attempt: number;
  status: SecurityFixtureStatus;
  reasonCode?: string;
  sideEffectCount: number;
}

export interface FixtureEvaluationResult {
  fixtureId: string;
  eventId: string;
  finalStatus: SecurityFixtureStatus;
  finalReasonCode?: string;
  sideEffectCount: number;
  deliveries: FixtureDeliveryOutcome[];
}

function buildSignature(
  rawBody: string,
  timestamp: string,
  eventId: string,
  deliveryId: string,
  secret = FIXTURE_SIGNING_SECRET,
): string {
  const canonical = [timestamp, eventId, deliveryId, rawBody].join(".");
  const digest = createHmac("sha256", secret).update(canonical).digest("hex");
  return `sha256=${digest}`;
}

function inspectObjectTree(
  value: unknown,
  depth: number,
): { ok: true } | { ok: false; reasonCode: string } {
  if (depth > MAX_JSON_DEPTH) {
    return { ok: false, reasonCode: "MAX_DEPTH_EXCEEDED" };
  }
  if (typeof value === "string") {
    if (value.includes("\u0000")) {
      return { ok: false, reasonCode: "CONTROL_CHAR_INJECTION" };
    }
    return { ok: true };
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const res = inspectObjectTree(item, depth + 1);
      if (!res.ok) return res;
    }
    return { ok: true };
  }
  if (value && typeof value === "object") {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key)) {
        return { ok: false, reasonCode: "FORBIDDEN_KEY" };
      }
      const res = inspectObjectTree(
        (value as Record<string, unknown>)[key],
        depth + 1,
      );
      if (!res.ok) return res;
    }
  }
  return { ok: true };
}

/**
 * Validates raw inbound payload bytes against size, JSON syntax, prototype
 * pollution, depth, control-character, and required-field rules.
 */
export function validateInboundPayload(
  rawBody: string,
  eventType: string,
): { ok: true; payload: Record<string, unknown> } | { ok: false; reasonCode: string } {
  if (Buffer.byteLength(rawBody, "utf8") > MAX_PAYLOAD_BYTES) {
    return { ok: false, reasonCode: "PAYLOAD_TOO_LARGE" };
  }

  // Raw JSON key scan catches `__proto__` even when JSON.parse creates an own property
  if (/"(?:__proto__|constructor|prototype)"\s*:/.test(rawBody)) {
    return { ok: false, reasonCode: "FORBIDDEN_KEY" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { ok: false, reasonCode: "INVALID_JSON" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reasonCode: "ROOT_NOT_OBJECT" };
  }

  const treeCheck = inspectObjectTree(parsed, 1);
  if (!treeCheck.ok) {
    return treeCheck;
  }

  const obj = parsed as Record<string, unknown>;
  if (eventType === "prompt.purchased") {
    if (typeof obj.promptId !== "string" || !obj.promptId.trim()) {
      return { ok: false, reasonCode: "MISSING_REQUIRED_FIELD" };
    }
    if (typeof obj.buyer !== "string" || !obj.buyer.trim()) {
      return { ok: false, reasonCode: "MISSING_REQUIRED_FIELD" };
    }
  }

  return { ok: true, payload: obj };
}

export async function loadMalformedPayloadFixtures(
  fixtureDir = SECURITY_FIXTURE_DIR,
): Promise<SecurityFixtureFile> {
  const raw = await readFile(
    path.join(fixtureDir, "malformed-payloads.json"),
    "utf8",
  );
  return JSON.parse(raw) as SecurityFixtureFile;
}

export async function loadReplayAttackFixtures(
  fixtureDir = SECURITY_FIXTURE_DIR,
): Promise<SecurityFixtureFile> {
  const raw = await readFile(
    path.join(fixtureDir, "replay-attacks.json"),
    "utf8",
  );
  return JSON.parse(raw) as SecurityFixtureFile;
}

/**
 * Evaluates a single fixture across its configured delivery attempts.
 * Uses an isolated in-memory idempotency/side-effect ledger per fixture
 * unless a shared store is passed by the caller.
 */
export function evaluateSecurityFixture(
  fixture: SecurityPayloadFixture,
): FixtureEvaluationResult {
  const processedEvents = new Set<string>();
  const failedEvents = new Set<string>();
  let sideEffectCount = 0;

  const timestamp = new Date(
    FIXTURE_SIMULATED_NOW + fixture.timestampOffsetSeconds * 1000,
  ).toISOString();

  const effectiveRawBody =
    fixture.padBytes && fixture.padBytes > 0
      ? fixture.rawBody + " ".repeat(fixture.padBytes)
      : fixture.rawBody;

  const signedBody = effectiveRawBody;
  const transmittedBody =
    fixture.signatureMode === "tampered_body" && fixture.tamperedBody
      ? fixture.tamperedBody
      : effectiveRawBody;

  const transmittedDeliveryId =
    fixture.signatureMode === "swapped_delivery_id" &&
    fixture.substitutedDeliveryId
      ? fixture.substitutedDeliveryId
      : fixture.deliveryId;

  const signature =
    fixture.signatureMode === "invalid"
      ? `sha256=${"0".repeat(64)}`
      : buildSignature(
          signedBody,
          timestamp,
          fixture.eventId,
          fixture.deliveryId,
        );

  const totalDeliveries = fixture.deliveries ?? 1;
  const deliveries: FixtureDeliveryOutcome[] = [];

  for (let attempt = 1; attempt <= totalDeliveries; attempt += 1) {
    // 1. Authorization gate (source allow-list + scope)
    if (!TRUSTED_WEBHOOK_SOURCES.has(fixture.source)) {
      deliveries.push({
        attempt,
        status: "rejected_unauthorized",
        reasonCode: "UNTRUSTED_SOURCE",
        sideEffectCount,
      });
      continue;
    }
    if (!fixture.sourceScopes.includes(REQUIRED_INBOUND_SCOPE)) {
      deliveries.push({
        attempt,
        status: "rejected_unauthorized",
        reasonCode: "MISSING_SCOPE",
        sideEffectCount,
      });
      continue;
    }

    // 2. Replay window check + production HMAC signature verification
    const issuedAt = Date.parse(timestamp);
    const outOfWindow =
      !Number.isFinite(issuedAt) ||
      Math.abs(FIXTURE_SIMULATED_NOW - issuedAt) > REPLAY_WINDOW_MS;

    const sigValid = verifyInboundSignature(
      FIXTURE_SIGNING_SECRET,
      {
        rawBody: transmittedBody,
        timestamp,
        eventId: fixture.eventId,
        deliveryId: transmittedDeliveryId,
        now: FIXTURE_SIMULATED_NOW,
        replayWindowMs: REPLAY_WINDOW_MS,
      },
      signature,
    );

    if (!sigValid) {
      deliveries.push({
        attempt,
        status: outOfWindow ? "rejected_replay" : "rejected_signature",
        reasonCode: outOfWindow ? "TIMESTAMP_OUT_OF_WINDOW" : "INVALID_SIGNATURE",
        sideEffectCount,
      });
      continue;
    }

    // 3. Idempotency / duplicate replay gate
    if (processedEvents.has(fixture.eventId)) {
      deliveries.push({
        attempt,
        status: "rejected_replay",
        reasonCode: "DUPLICATE_EVENT_ID",
        sideEffectCount,
      });
      continue;
    }

    // 4. Malformed payload validation
    const validation = validateInboundPayload(transmittedBody, fixture.eventType);
    if (!validation.ok) {
      deliveries.push({
        attempt,
        status: "rejected_malformed",
        reasonCode: validation.reasonCode,
        sideEffectCount,
      });
      continue;
    }

    // 5. Business handler execution (supports simulating transient failure + retry)
    if (fixture.failFirstHandlerAttempt && attempt === 1) {
      failedEvents.add(fixture.eventId);
      deliveries.push({
        attempt,
        status: "transient_failure",
        reasonCode: "TRANSIENT_HANDLER_ERROR",
        sideEffectCount,
      });
      continue;
    }

    failedEvents.delete(fixture.eventId);
    processedEvents.add(fixture.eventId);
    sideEffectCount += 1;
    deliveries.push({
      attempt,
      status: "processed",
      sideEffectCount,
    });
  }

  const last = deliveries[deliveries.length - 1];
  return {
    fixtureId: fixture.id,
    eventId: fixture.eventId,
    finalStatus: last.status,
    finalReasonCode: last.reasonCode,
    sideEffectCount,
    deliveries,
  };
}
