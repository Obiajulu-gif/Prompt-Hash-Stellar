# Notification and Webhook Deduplication

Status: implemented for #1180.

This page covers how duplicate notifications and inbound webhook deliveries are
collapsed, what happens when processing fails, and how to recover or roll back
without re-delivering completed events.

## Guarantees

| Channel | Identity | Mechanism | Duplicate behavior |
| --- | --- | --- | --- |
| In-app notifications | `(recipientWallet, type, dedupeKey)` | Unique partial index on `Notification` | Insert-first; duplicate-key returns the stored row (`created: false`) |
| Inbound webhooks | `webhook:<source>:<eventId>` | Unique index on `ProcessedWebhookEvent.eventId` | One processor runs side effects; repeats get `409 DUPLICATE_EVENT` |
| Outbound webhooks | `(subscriptionId, dedupeKey)` | Unique index on `WebhookOutboxEvent` (unchanged) | Repeat enqueue is a no-op |

The source is part of the inbound key, so `github:evt-1` and `stripe:evt-1`
never suppress each other. Notification keys stay scoped by recipient and type,
so one event can notify two buyers, or produce a receipt and a security alert,
without either being muted.

## Inbound webhook lifecycle

1. **Authenticate.** HMAC signature and timestamp window are verified first.
   An invalid or stale delivery cannot reserve an event id, so it cannot
   suppress a later legitimate retry.
2. **Reserve.** `reserveWebhookDelivery` inserts the scoped key:
   - `acquired` — this request owns the reservation (5-minute lease).
   - `in_flight` — another request holds a live lease; return `409`.
   - `duplicate` — processing completed; return `409`.
3. **Process.** Business logic runs only after a successful reservation.
4. **Complete.** `completeWebhookDelivery` marks the row `processed` and
   refreshes its 24-hour retention window.
5. **Fail.** `failWebhookDelivery` records the truncated error, clears the
   lease, and leaves the row immediately re-acquirable. The response is `500`
   so the provider retries.

Reservations use compare-and-swap on `(status, attempts)`. Two workers racing a
failed or lease-expired row cannot both acquire it; the loser sees `in_flight`.

## Notification lifecycle

`deliverNotificationOnce` inserts before reading. A duplicate-key error returns
the stored notification with `created: false`. Any other storage error
propagates, so a transient failure is retryable instead of silently dropping
the notification. `deliverWithChannelDedup` uses this insert-first path,
removing its previous check-then-create race.

## Edge cases

| Situation | Behavior |
| --- | --- |
| Two concurrent first deliveries | One wins; the other gets `409 in_flight`. One side-effect run. |
| Retry after a `500` | Row is `failed`; the retry re-acquires and increments `attempts`. |
| Processor crashes mid-delivery | Row stays `in_flight`; after the 5-minute lease another retry re-acquires it. |
| Signature verification fails | No reservation is taken; a valid retry still processes. |
| Event id reused across sources | Independent keys; both process. |
| Same source reuses an id for a new event | Treated as a duplicate; payloads are not compared. Providers must use a new id. |
| Completed record "released" | Refused: release only deletes `in_flight`/`failed` rows. |
| Dedupe store unavailable | Storage error is rethrown, the handler returns `500`, and the provider retries. |
| Retention | TTL removes records 24 hours after completion or failure. Re-delivery after expiry processes again. |
| Notification create fails | Error propagates; nothing is recorded as delivered. |

## Recovery

Inspect the ledger with an admin token carrying `webhook:read`:

```http
GET /api/webhooks/dedupe?status=failed&limit=50
GET /api/webhooks/dedupe?key=webhook:github:evt-123
GET /api/webhooks/dedupe?source=github
```

Rows expose `status`, `attempts`, `lastError`, `leaseExpiresAt`,
`externalEventId`, and `dedupeKey`.

Release a stuck reservation with `webhook:write` and an `Idempotency-Key`:

```http
POST /api/webhooks/dedupe/<recordId>/release
Idempotency-Key: dedupe-release-2026-11-22-1
```

The release is audited as `webhook_dedupe_released` with the operator subject
and record id. Recovery order:

1. Fix the underlying cause (receiver bug, upstream outage, bad payload).
2. Prefer letting the provider retry; `failed` rows are immediately re-acquirable.
3. For stale `in_flight` rows, wait out the lease; a crashed processor is
   recovered by the next retry. Release only if no retry will come.

## Rollback

- Notification rows and keys are unchanged; old code reads them normally.
- New `ProcessedWebhookEvent` fields are additive with defaults. A code
  rollback restores the previous replay store, which treats scoped keys as
  opaque ids; the same TTL index expires them.
- No migration is required. Legacy unscoped rows expire within their existing
  24-hour window. During that overlap they can only suppress a duplicate (the
  safe direction); they cannot cause a double delivery.
- Outbound outbox deduplication was not changed.
- Releasing individual reservations is the supported way to stop enforcing
  deduplication. Bulk-deleting `processed` rows would re-enable replayed events.

## Verification

```bash
cd server
npx vitest run src/tests/deduplication.test.ts
```

The suite covers concurrent reservation, duplicate completion, failure and
immediate retry, stale-lease recovery, explicit release, cross-source scoping,
notification concurrency, error propagation, and the admin authorization chain.

## Notification delivery receipts (#1344)

Deduplication answers "was this event persisted once?". A **delivery receipt**
answers the follow-up: "was that notification actually *delivered* on each
channel it was routed to, and if not, can it be retried?".

Receipts live in `notificationdeliveryreceipts`, one row per
`(notificationId, channel)`. The unique index on that pair is the insert-first
dedupe guard, so concurrent opens collapse to a single row exactly like the
notification itself.

| Channel | Transport | Status on open | Terminal states |
| --- | --- | --- | --- |
| `in_app` | No-op confirmation (the durable `Notification` row *is* the delivery) | `delivered` | `delivered` |
| `email` | Registered email dispatcher | `pending` | `delivered` / `failed` |
| `webhook` | Registered webhook transport | `pending` | `delivered` / `failed` |

Lifecycle (`status`):

- `pending` — receipt opened, channel dispatch not yet attempted.
- `delivered` — the channel accepted the delivery; `deliveredAt` is stamped.
- `failed` — last attempt failed; `attempts` is incremented, `lastError` holds a
  bounded message (≤ 500 chars, no payload data), and `nextRetryAt` is set while
  `attempts < maxAttempts` (default 3) and `null` once exhausted.

### Producers

`deliverNotification` (routing) opens receipts for every channel the plan
enabled, via `openDeliveryReceiptsForNotification`:

- `in_app` is recorded `delivered` immediately, because persisting the
  `Notification` row already completes in-app delivery.
- `email` is left `pending`; the email dispatcher advances it by calling
  `recordDeliveryOutcome`.

Opening is **idempotent and best-effort**: replaying the same logical event
returns the existing receipts untouched (so `attempts` never inflates), and a
receipt-write failure is swallowed rather than blocking or rolling back the
notification — the same containment rule the routing service already applies to
preferences and audit writes.

### Retry

Only a `failed` receipt under its attempt ceiling is retryable
(`canRetryDelivery`). `retryDeliveryReceipt` runs the channel's registered
transport and records the outcome; the admin route maps skips to HTTP statuses
instead of throwing:

| Outcome | HTTP | `code` |
| --- | --- | --- |
| Retry attempted | `200` | — (`delivered: true/false`) |
| Unknown receipt | `404` | — |
| No transport for the channel | `422` | `NO_DELIVERY_TRANSPORT` |
| Delivered / `pending` / attempts exhausted | `409` | `DELIVERY_NOT_RETRYABLE` (`reason`) |

### Edge cases

| Situation | Behavior |
| --- | --- |
| Same `(notificationId, channel)` opened twice | Unique index collapses them; second open returns the existing row (`created: false`). |
| Duplicate notification event (same `dedupeKey`) | Receipts already exist; re-open returns them and `attempts` is unchanged. |
| In-app delivery | Marked `delivered` at creation, `attempts: 1`. |
| Email/webhook dispatch fails | Receipt `failed`, `attempts` incremented, `nextRetryAt` scheduled. |
| Retry succeeds | Receipt `delivered`, `deliveredAt` stamped, `nextRetryAt` cleared. |
| Retry fails | Remains `failed` with a higher `attempts`; `nextRetryAt` becomes `null` once exhausted. |
| Retry on a delivered receipt | No transport is run; `already_delivered` (`409`). |
| Retry on a `pending` receipt | Refused (`not_failed`, `409`) — nothing has failed yet. |
| No transport registered for the channel | `422`; nothing is mutated, so the operator can register a transport and retry. |
| Receipt store unavailable during delivery | Open/outcome is best-effort; the notification is still persisted and delivered in-app. |
| Unknown channel at open | Rejected (`DeliveryReceiptInputError`) before any write. |

### Recovery

Inspect receipts with an admin token carrying `notification:read`:

```http
GET /api/notifications/receipts?status=failed&limit=50
GET /api/notifications/receipts?channel=email&wallet=G...
GET /api/notifications/receipts?notificationId=<id>
```

Rows expose `status`, `channel`, `attempts`, `maxAttempts`, `lastError`,
`deliveredAt`, and `nextRetryAt`. Retry a failed receipt with
`notification:write` and an `Idempotency-Key`:

```http
POST /api/notifications/receipts/<receiptId>/retry
Idempotency-Key: receipt-retry-2026-12-17-1
```

The retry is audited as `notification_delivery_retried` (`success` when a retry
ran, `blocked` when it was skipped) with the operator subject and receipt id.
Recovery order:

1. Fix the underlying cause (SMTP/receiver outage, bad transport).
2. Ensure the channel has a transport registered (otherwise configure it; a
   `422` mutates nothing).
3. Retry the failed receipt; repeat while `attempts < maxAttempts`.

### Migration and rollback

- Migration `009_notification_delivery_receipts` creates the unique
  `(notificationId, channel)` index plus the `(status, nextRetryAt)` and
  `(recipientWallet, createdAt)` query indexes. It is additive — no existing
  collection is read or rewritten — and the unique build aborts (rather than
  auto-deleting) if duplicate rows already exist, so a dirty collection is
  reconciled by an operator.
- `down()` drops exactly the three indexes it created and tolerates missing
  ones, so an index-only rollback is fully reversible and lossless.
- The feature introduces a new collection and additive admin endpoints; no
  existing request or response contract changes. A code rollback simply stops
  producing receipts; the collection can be dropped afterwards with no impact
  on notifications.

### Verification

```bash
cd server
npx vitest run src/tests/notificationDeliveryReceipts.test.ts
```

The suite covers open/idempotency, success and failure outcomes, retry success
and failure, every skip reason, attempt exhaustion, list filters, the retention
migration, and the admin authorization chain (`401`/`503`, scope separation,
and `404`/`409`/`422`/`200` retry outcomes).

