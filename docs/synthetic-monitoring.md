# Critical Journey Synthetic Monitoring

The monitor exercises the deployed marketplace critical journeys from outside the request path. Two journeys are supported and reported independently:

- **unlock** (`#1039`): public prompt discovery → wallet challenge issuance → unlock.
- **reviews** (`#1355`): public prompt discovery → public review feed → review signature enforcement.

The unlock journey supports two independently reported modes:

- `authorization-probe` (safe default): sends an intentionally invalid signature and passes only when the API returns `401 INVALID_SIGNATURE`.
- `authorized`: signs the exact challenge with a dedicated, pre-entitled synthetic buyer and passes only on a successful unlock.

Select the journey with `SYNTHETIC_JOURNEY` (`unlock` default, `reviews`, or `all`).

Run the safe unlock authorization probe:

```sh
SYNTHETIC_BASE_URL=https://preview.example \
SYNTHETIC_PROMPT_ID=42 \
SYNTHETIC_BUYER_ADDRESS=G... \
npm --prefix server run monitor:synthetic
```

Run only the reviews journey (no wallet secret required — see the safety boundary):

```sh
SYNTHETIC_JOURNEY=reviews \
SYNTHETIC_BASE_URL=https://preview.example \
SYNTHETIC_PROMPT_ID=42 \
SYNTHETIC_BUYER_ADDRESS=G... \
npm --prefix server run monitor:synthetic
```

Run every critical journey in one pass, reported independently:

```sh
SYNTHETIC_JOURNEY=all \
SYNTHETIC_BASE_URL=https://preview.example \
SYNTHETIC_PROMPT_ID=42 \
SYNTHETIC_BUYER_ADDRESS=G... \
npm --prefix server run monitor:synthetic
```

Run both modes for a complete critical-journey check. This requires a dedicated synthetic wallet and its secret from the secret manager:

```sh
SYNTHETIC_MODE=both \
SYNTHETIC_BASE_URL=https://preview.example \
SYNTHETIC_PROMPT_ID=42 \
SYNTHETIC_BUYER_SECRET=<secret-manager-injected-value> \
npm --prefix server run monitor:synthetic
```

Never use a funded production user wallet. Output contains status, stable error code, attempt count, and latency only; challenge tokens, signatures, plaintext, and wallet secrets are never emitted. Suite mode runs both journeys even if one fails and reports each mode independently.

## Path coverage

Each journey verifies the normal, authorization, and failure paths, and the shared retry/backoff contract:

| Journey | Normal | Authorization | Failure |
| --- | --- | --- | --- |
| unlock | discovery + challenge + (`authorized`) real unlock | `authorization-probe` must return `401 INVALID_SIGNATURE`; a stray `200` fails the run | discovery miss, challenge error, or unlock `!ok` stops the journey |
| reviews | discovery + readable public review feed (`GET /api/reviews/list`) | unsigned write must return `401 SIGNATURE_REQUIRED`; forged write must return `401 INVALID_REVIEW_SIGNATURE` | discovery miss or unreadable feed stops the journey |

## Failure, retry, and alerting

HTTP 408, 425, 429, and 5xx responses retry up to three attempts with exponential backoff. Validation and authorization failures do not retry. Each journey stops after its first failed step to avoid misleading cascades. A failure exits non-zero. Alert after two consecutive failed scheduled runs to avoid paging on one transient response; use the failed journey and step code to route discovery failures to marketplace/API owners and challenge/unlock/review-write failures to auth owners.

Unlock retries within one journey reuse the same idempotency key. Every new journey receives a unique correlation ID and idempotency key. The periodic scheduler skips a tick while the prior run remains in flight, preventing slow dependencies from multiplying probe traffic.

`SYNTHETIC_JOURNEY=all` runs the unlock and reviews journeys concurrently and reports each independently, so one failing journey never suppresses the other's diagnostic. `failedJourneys` lists the failing journey names (`unlock`, `reviews`).

## Edge cases

- **Discovery ambiguity**: the discovery probe requires exactly one listing for `SYNTHETIC_PROMPT_ID`. A missing fixture yields `synthetic_prompt_missing`; duplicates or a wrong ID also fail the browse step rather than probing an unintended prompt.
- **Empty-but-valid feed**: the reviews step only requires the response to contain a `reviews` array. Zero reviews is a pass; the probe never depends on community content existing.
- **Probe text is inert**: the reviews write probes use a fixed, budget-safe 10–500 character body with `rating: 5`. The `SIGNATURE_REQUIRED` guard intentionally omits `signature`; the forged probe sends the literal string `synthetic-invalid-signature`, which can never verify, so no review is persisted.
- **No review credentials needed**: the reviews journey requires only a well-formed Stellar address, not its secret, because it never needs a valid signature.
- **Probe outcomes are exact**: an authorization probe passes only on the exact status/code pair (`401` + `INVALID_SIGNATURE` / `SIGNATURE_REQUIRED` / `INVALID_REVIEW_SIGNATURE`). A `200`, a different `4xx`, or a missing `code` fails the step and is reported with the observed status/code.
- **Timeouts** abort via `AbortController` and surface as `request_timeout`; a bounded retry budget (max 3 attempts) prevents unbounded probe load.

## Authorization and safety boundary

The safe probe is read-only except for issuing the normal short-lived challenge and intentionally exercising the invalid-signature rejection paths. Authorized mode must use a dedicated pre-entitled fixture. The monitor never submits a purchase, publishes a prompt, submits a valid review, or mutates marketplace records — every write probe is guaranteed to be rejected before persistence.

## Recovery and rollback

- Missing prompt: restore/re-provision the immutable synthetic fixture or update `SYNTHETIC_PROMPT_ID` after verifying its entitlement.
- 429: reduce monitor frequency and confirm no duplicate schedulers are running before changing production rate limits.
- Secret rotation: update `SYNTHETIC_BUYER_SECRET` and its derived address atomically, then run once manually.
- Reviews route contract change: the reviews journey expects `GET /api/reviews/list` to return a `reviews` array and `POST /api/reviews/submit` to return the stable codes `SIGNATURE_REQUIRED` / `INVALID_REVIEW_SIGNATURE`. If a deploy renames a route or code, keep the old probe configuration until the new contract passes, then update the service and tests together. These are additive probes on existing public routes; no application API contract changes.
- Disable monitoring during an incident by stopping only its scheduler/cron entry (or run with `SYNTHETIC_JOURNEY` scoped to the healthy journey). No application rollback is required and normal application traffic is unaffected.

The monitor is intentionally external to the request path and does not register an unauthenticated route.

## Verification

`server/src/tests/syntheticJourneyMonitor.test.ts` is the executable verification and runs in CI (`backend.yml`) via `npx vitest run src/tests/syntheticJourneyMonitor.test.ts`. It covers, for both journeys: the normal path, the authorization/rejection path, transient-failure retry with backoff, bounded attempts on a persistent dependency outage, fail-fast behavior when required credentials are missing, and independent reporting of concurrent journeys.
