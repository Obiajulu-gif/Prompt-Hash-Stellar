# Malformed Payload and Replay Attack Fixtures (Issue #1119)

## Overview

Versioned adversarial fixture suites under `server/fixtures/security-payloads/` verify that inbound webhook and event pipelines reject malformed payloads, prototype pollution, oversized/deeply-nested JSON, replay attacks, signature tampering, and unauthorized sources without applying side effects, while permitting legitimate retries after transient handler failures.

## Fixture Files

- `server/fixtures/security-payloads/malformed-payloads.json`
  - Truncated / invalid JSON (`INVALID_JSON`)
  - Non-object root (`ROOT_NOT_OBJECT`)
  - Prototype pollution (`__proto__`, `constructor.prototype` -> `FORBIDDEN_KEY`)
  - Missing required event fields (`MISSING_REQUIRED_FIELD`)
  - Null-byte control-character injection (`CONTROL_CHAR_INJECTION`)
  - Excessive JSON nesting depth (`MAX_DEPTH_EXCEEDED`)
  - Oversized payload exceeding 64 KiB cap (`PAYLOAD_TOO_LARGE`)
- `server/fixtures/security-payloads/replay-attacks.json`
  - Valid baseline delivery (`processed`, 1 side effect)
  - Exact duplicate event replay (`DUPLICATE_EVENT_ID`, 1 total side effect across 3 deliveries)
  - Expired timestamp outside 5-minute replay window (`TIMESTAMP_OUT_OF_WINDOW`, 0 side effects)
  - Future-skewed timestamp outside replay window (`TIMESTAMP_OUT_OF_WINDOW`, 0 side effects)
  - Body tampering with reused signature (`INVALID_SIGNATURE`, 0 side effects)
  - `deliveryId` header substitution (`INVALID_SIGNATURE`, 0 side effects)
  - Untrusted source (`UNTRUSTED_SOURCE`, 0 side effects)
  - Missing `webhooks:inbound` scope (`MISSING_SCOPE`, 0 side effects)
  - Legitimate retry after transient handler failure (`transient_failure` -> `processed`, 1 side effect)

## Retry vs. Replay Distinction

- Once an `eventId` commits (`processed`), any subsequent delivery with the same `eventId` is rejected as `DUPLICATE_EVENT_ID` with zero additional side effects.
- If a verified delivery fails with a transient handler error (`transient_failure`) before committing, retrying within the valid timestamp window is permitted and converges to exactly 1 side effect.

## Contract Preservation

- Existing `server/fixtures/webhook-replay/*.json`, `localWebhookReplay.ts`, and `inboundWebhookProcessor.ts` contracts remain unchanged.
- `securityPayloadFixtures.ts` directly exercises `verifyInboundSignature` from `inboundWebhookProcessor.ts` so the production HMAC-SHA256 contract is continuously verified.
