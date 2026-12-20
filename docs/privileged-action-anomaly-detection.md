# Anomaly Detection for Suspicious High-Impact Privileged Actions (#1408)

Code: `server/src/services/privilegedActionAnomaly.ts` (pure scoring, activity
ledger, alert store), `server/src/middleware/privilegedAnomalyGuard.ts`
(Express guard), `server/src/routes/privilegedAnomalyRoutes.ts` (admin review
surface). Tests: `server/src/tests/privilegedActionAnomaly.test.ts`.

## Why

[Abuse-risk detection](./abuse-risk-detection.md) (#1046) scores what
**wallets** do. It does not look at **admin principals**. A leaked or misused
admin token can write payout-ledger entries, revoke entitlements, open support
sessions on user wallets, or override URL allow-lists. Each of those requests
passes `requireAdminScope` because the token itself is valid. The signal is the
behaviour, not the credential.

## What is guarded

| Route | Action | Target recorded | Impact weight |
| --- | --- | --- | --- |
| `PUT /api/admin/allow-list/override` | `allowlist_override` | `allow_list_override` | ×1.1 |
| `DELETE /api/admin/allow-list/override` | `allowlist_override_clear` | `allow_list_override` | ×0.8 |
| `payoutLedgerRouter` `POST /entry` (historically `/api/payouts`) | `payout_ledger_entry` | `body.creatorAddress` | ×1.3 |
| `entitlementRouter` `POST /revoke` (historically `/api/entitlements`) | `entitlement_revoke` | `body.userAddress` | ×1.2 |
| `supportAccessRouter` `POST /grants` (documented as `/api/admin/support-access`) | `support_access_grant` | `body.targetWallet` | ×1.2 |

> **Mount status.** On `main`, `server/src/server.ts` imports
> `payoutLedgerRouter`, `entitlementRouter` and `supportAccessRouter` but
> does not mount them, so only the allow-list routes are reachable through the
> Express server today. The guard is attached at the router level, so those
> routes are protected as soon as they are mounted again. Remounting them is
> tracked separately because it changes the exposed API surface.

The guard is mounted **after** `requireAdminScope(...)`, because it needs
`req.admin.sub`, and **before** `requireIdempotency`. That way a held `403` is
never cached as the idempotent replay, and a retry after approval runs the real
handler.

## Signals

Each guarded action is scored 0–100. Every fired signal carries `code`,
`observed`, `threshold` and a plain-language `explanation`.

| Code | Fires when | Points |
| --- | --- | --- |
| `action_burst` | > 10 privileged actions by the same admin in 10 min | 30 |
| `target_fanout` | the same action on > 5 distinct targets in 10 min | 30 |
| `recent_auth_denials` | ≥ 3 rejected admin tokens from the request's IP in 10 min | 30 |
| `new_source_ip` | an admin with ≥ 3 prior actions acts from an unseen IP | 25 |
| `failure_streak` | ≥ 3 guarded actions by the admin failed (`status ≥ 400`) in a row | 25 |
| `first_use_of_action` | an admin with ≥ 3 prior actions uses this action for the first time | 15 |
| `off_hours` | outside `PRIVILEGED_ANOMALY_BUSINESS_HOURS_UTC` (disabled by default) | 10 |

`score = min(100, round(sum(points) × impactWeight))`

| Decision | Rule | Effect |
| --- | --- | --- |
| `allow` | score < 30 | Proceeds untouched. This is the normal path; no alert, no friction. |
| `alert` | score ≥ 30 | Proceeds, and an alert is queued for review. Never blocks. |
| `hold` | score ≥ 60 **and** ≥ 2 signals | `shadow`: proceeds plus an alert. `enforce`: `403 PRIVILEGED_ACTION_HELD` until a different admin approves. |

**Corroboration rule:** a single signal can never produce a `hold`, however
heavy the impact weight. New admins with no history (< 3 actions) never get
`new_source_ip` or `first_use_of_action`, so onboarding a new operator does not
raise alerts.

## Modes and rollout

`PRIVILEGED_ANOMALY_MODE` defaults to **`shadow`**:

- `off`: the guard is a complete no-op, with no scoring and no recording. This
  is the **instant rollback**.
- `shadow`: scores, audits and queues alerts but never blocks. Run in shadow
  first and review `GET /api/admin/privileged-anomalies/alerts` to tune.
- `enforce`: holds are refused until approved.

Unknown values fall back to `shadow`, so a typo can never enable enforcement.

Optional: `PRIVILEGED_ANOMALY_BUSINESS_HOURS_UTC="7-20"` (end exclusive,
windows such as `22-6` wrap midnight). A malformed value disables the
`off_hours` signal rather than failing.

## Held response and the retry path

```jsonc
// 403
{
  "error": "This privileged action looks unusual and is held until another admin approves it.",
  "code": "PRIVILEGED_ACTION_HELD",
  "alertId": "8b0c…",
  "score": 78,
  "reasons": [{ "code": "action_burst", "explanation": "11 privileged actions in 10 min (normal ≤ 10)." }],
  "remedy": "Ask a different admin to approve alert 8b0c…, then retry with the x-anomaly-approval header set to that id."
}
```

1. A **different** admin with `anomaly:write` calls
   `POST /api/admin/privileged-anomalies/alerts/:id/resolve`
   `{ "decision": "approved", "note": "confirmed with ops on call" }`.
2. The original caller retries the same request once with
   `X-Anomaly-Approval: <alertId>`.
3. The approval is **one-shot**, **bound** to the exact actor + action +
   target that was held, and **expires** 15 minutes after approval.

Refused approvals return `403` with one of these codes:

| Code | Meaning |
| --- | --- |
| `APPROVAL_PENDING` | Not yet resolved. |
| `APPROVAL_REJECTED` | A reviewer rejected it. The action stays blocked. |
| `APPROVAL_CONSUMED` | Already used once. |
| `APPROVAL_EXPIRED` | Approved more than 15 min ago. |
| `APPROVAL_MISMATCH` | Different actor, action or target. Replay is refused. |
| `APPROVAL_NOT_FOUND` | Unknown id, or not a hold. |

A client that blindly retries a held request **without** the header does not
flood the queue. Retries are deduplicated onto the same open alert
(`occurrences` increments).

## Authorization

| Endpoint | Scope |
| --- | --- |
| `GET /api/admin/privileged-anomalies/alerts?status=open` | `anomaly:read` |
| `GET /api/admin/privileged-anomalies/alerts/:id` | `anomaly:read` |
| `POST /api/admin/privileged-anomalies/explain` `{ actor, action, target?, ip? }` | `anomaly:read` (read-only dry run; never shifts a baseline) |
| `POST /api/admin/privileged-anomalies/alerts/:id/resolve` `{ decision, note? }` | `anomaly:write` |
| `POST /api/admin/privileged-anomalies/baselines/reset` `{ actor }` | `anomaly:write` |

**Four-eyes rule:** the admin who triggered an alert can never resolve it, even
with `anomaly:write` (`403 SELF_APPROVAL_FORBIDDEN`, audited as `blocked`).
Holds can only be `approved` or `rejected`. Non-blocking alerts can only be
`acknowledged` (`400 INVALID_DECISION` otherwise). A settled alert answers
`409 NOT_RESOLVABLE`.

Issue `anomaly:read` / `anomaly:write` to the reviewers' admin tokens. No
existing token gains or loses access to the guarded routes.

## Audit trail

New `AUDIT_ACTIONS` (additive enum values, no migration needed):
`privileged_anomaly_detected`, `privileged_anomaly_resolved`,
`privileged_anomaly_approval_used`, `privileged_anomaly_approval_refused`,
`privileged_anomaly_baseline_reset`. Reconstruct an incident with
`GET /api/audit/export?action=privileged_anomaly_detected`.

## Edge cases and failure modes

- **Fails open.** If scoring throws, the error is logged and the request
  continues. An anomaly-detector bug must not lock operators out of incident
  tooling such as payout corrections or revocations during an emergency.
  Authentication and authorization are still enforced by `requireAdminScope`.
  The guard calls `next()` exactly once, outside its `try`, so a downstream
  handler exception is never swallowed or double-handled.
- **Mis-mounted guard** (no `req.admin`): logs a warning and passes through.
  It never guesses an actor.
- **State is per process, in memory and bounded:** 1,000 actors, 200 events
  and 50 IPs per actor, 5,000 denial IPs, and 1,000 alerts. When full, resolved
  alerts are evicted before open ones. A restart or a second replica resets
  baselines, so detection **under-triggers** (fails open) rather than creating
  false positives. An open hold lost to a restart just needs the caller to
  retry: the action is re-scored from a fresh baseline. Move the ledger and
  store to a shared backend before relying on multi-replica enforcement. The
  pure scorer needs no changes for that.
- **`X-Forwarded-For` is trusted**, as in the other admin guards
  (`adminAuth`, `abuseRiskGuard`, `supportAccess`). Only the first hop is
  used, capped at 64 characters. Behind a proxy that does not overwrite the
  header, a client can spoof its IP, which can suppress `new_source_ip` and
  `recent_auth_denials`. It cannot cause a hold for another admin, because
  every other signal is keyed on the authenticated `sub`.
- **Shared admin tokens:** if several people share one `sub`, their combined
  activity is one baseline. Issue per-person tokens.
- **Busy legitimate operators** (for example a payout batch): `action_burst`
  alone only alerts. A batch across many creators adds `target_fanout` and can
  hold in `enforce`. Run the batch in `shadow`, or approve the held alert.
- **Clock:** windows use server time only. `off_hours` uses UTC.

## Recovery and rollback

1. **Operators wrongly blocked:** set `PRIVILEGED_ANOMALY_MODE=shadow` (or
   `off`) and restart. No data migration is involved.
2. **One admin wrongly flagged:** approve the held alert, then call
   `baselines/reset { actor }` to clear the baseline.
3. **Bad threshold change:** revert `DEFAULT_ANOMALY_THRESHOLDS`. Scoring is
   stateless, so earlier decisions need no cleanup.
4. **Full removal:** drop the `privilegedAnomalyGuard(...)` line from the five
   guarded routes and the router mount in `server/src/server.ts`. The guarded
   handlers, their request and response bodies, and their idempotency
   behaviour are unchanged, so clients need no change.

## Contract preservation

- The guarded routes keep their request and response shapes. The only new
  response is `403 PRIVILEGED_ACTION_HELD`, and only in `enforce` mode, which
  is opt-in. The default `shadow` mode never changes a response.
- `requireAdminScope` behaviour is unchanged. It additionally records the
  denial IP for `recent_auth_denials` inside a `try` that can never affect
  authentication.
