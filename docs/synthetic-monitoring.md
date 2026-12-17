# Critical Journey Synthetic Monitoring

The monitor exercises the deployed marketplace unlock journey in order: public prompt discovery, wallet challenge issuance, and unlock. It supports two independently reported modes:

- `authorization-probe` (safe default): sends an intentionally invalid signature and passes only when the API returns `401 INVALID_SIGNATURE`.
- `authorized`: signs the exact challenge with a dedicated, pre-entitled synthetic buyer and passes only on a successful unlock.

Run the safe authorization probe:

```sh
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

## Failure, retry, and alerting

HTTP 408, 425, 429, and 5xx responses retry up to three attempts with exponential backoff. Validation and authorization failures do not retry. Each journey stops after its first failed step to avoid misleading cascades. A failure exits non-zero. Alert after two consecutive failed scheduled runs to avoid paging on one transient response; use the failed mode and step code to route browse failures to marketplace/API owners and challenge/unlock failures to auth/unlock owners.

Unlock retries within one journey reuse the same idempotency key. Every new journey receives a unique correlation ID and idempotency key. The periodic scheduler skips a tick while the prior run remains in flight, preventing slow dependencies from multiplying probe traffic.

## Authorization and safety boundary

The safe probe is read-only except for issuing the normal short-lived challenge and intentionally exercising the invalid-signature rejection path. Authorized mode must use a dedicated pre-entitled fixture. The monitor never submits a purchase, publishes a prompt, or mutates marketplace records.

## Recovery and rollback

- Missing prompt: restore/re-provision the immutable synthetic fixture or update `SYNTHETIC_PROMPT_ID` after verifying its entitlement.
- 429: reduce monitor frequency and confirm no duplicate schedulers are running before changing production rate limits.
- Secret rotation: update `SYNTHETIC_BUYER_SECRET` and its derived address atomically, then run once manually.
- Disable monitoring during an incident by stopping only its scheduler/cron entry. No application rollback is required and normal application traffic is unaffected.
- If a deploy changes a route contract, keep the old monitor configuration until the new path passes, then update service and tests together. The application API contract is unchanged.

The monitor is intentionally external to the request path and does not register an unauthenticated route.
