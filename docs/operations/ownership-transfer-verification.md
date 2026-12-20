# Ownership Transfer Acceptance & Expiry Verification (#1350)

`PromptHashContract` grants exclusive control through OpenZeppelin's two-step
`Ownable` traversal (`impl Ownable for PromptHashContract {}` in
[`contract.rs`](../../contracts/prompt-hash/src/contract.rs)). Ownership does not
move in a single call: the current owner **proposes** a new owner with a bounded
acceptance window, and only that new owner can **accept** before the window
closes. This runbook describes how to plan, verify, and troubleshoot that
handoff off-chain, without a live network.

The tooling lives in
[`scripts/ownership-transfer-verify.mjs`](../../scripts/ownership-transfer-verify.mjs)
and is covered by
[`scripts/ownership-transfer-verify.test.mjs`](../../scripts/ownership-transfer-verify.test.mjs).

---

## 1. The contract lifecycle this mirrors

The verification tool reproduces the pinned `stellar-access` revision exactly.

| Step | Call | Authorizer | Emits |
| :-- | :-- | :-- | :-- |
| Propose | `transfer_ownership(new_owner, live_until_ledger)` | current owner | `ownership_transfer(old_owner, new_owner, live_until_ledger)` |
| Accept | `accept_ownership()` | pending owner | `ownership_transfer_completed(new_owner)` |
| Cancel | `transfer_ownership(pending_owner, 0)` | current owner | — (pending entry removed) |
| Extend | `transfer_ownership(same_new_owner, later_deadline)` | current owner | `ownership_transfer(...)` |
| Renounce | `renounce_ownership()` | current owner | `ownership_renounced(old_owner)` |

Key rules enforced on-chain (and re-checked by the tool):

- **Deadline bounds.** A non-zero `live_until_ledger` must satisfy
  `current_ledger <= live_until_ledger <= max_live_until_ledger`, otherwise
  `transfer_ownership` panics with **2201** `InvalidLiveUntilLedger`.
- **Expiry boundary.** `accept_ownership` panics with **2203** `TransferExpired`
  only when `current_ledger > live_until_ledger` — the **deadline ledger itself
  is still acceptable**.
- **Deadline is stored, not TTL-derived.** The value lives inside the pending
  entry and is checked on every accept, so it stays authoritative even if the
  temporary entry is kept alive by the network minimum TTL or a permissionless
  `extend_ttl`.
- **Cancel must name the pending account.** `live_until_ledger = 0` removes the
  pending entry but only if `new_owner` equals the stored pending address,
  otherwise **2202** `InvalidPendingAccount`; with nothing pending it is **2200**
  `NoPendingTransfer`.

Error codes (pinned revision): `2100` `OwnerNotSet`, `2101` `TransferInProgress`,
`2102` `OwnerAlreadySet`, `2200` `NoPendingTransfer`, `2201`
`InvalidLiveUntilLedger`, `2202` `InvalidPendingAccount`, `2203`
`TransferExpired`.

---

## 2. Transfer record

Verification is driven by a small JSON record describing the *current* pending
state:

```json
{
  "network": "testnet",
  "contract_id": "C...",
  "owner": "G<CURRENT_OWNER>",
  "pending_owner": "G<PROPOSED_OWNER>",
  "proposed_at_ledger": 123000,
  "live_until_ledger": 174840,
  "current_ledger": 130000,
  "actor": "G<PROPOSED_OWNER>"
}
```

| Field | Required | Purpose |
| :-- | :-- | :-- |
| `network` | no | `testnet` / `mainnet` / `local` (defaults to `testnet`). |
| `contract_id` | yes | Deployed contract instance. Missing → `missing_contract_id`. |
| `owner` | recommended | Current owner; `null` after renouncement. |
| `pending_owner` | yes | The proposed owner. `null` → `no_pending_transfer` (2200). |
| `proposed_at_ledger` | no | Window start; enables the `expiring_soon` warning. |
| `live_until_ledger` | yes | Stored acceptance deadline. |
| `current_ledger` | yes | Ledger number to evaluate "now" against. |
| `actor` | yes | Address attempting to accept. |

Missing `current_ledger`/`live_until_ledger` throws `invalid_ledger_input`.

---

## 3. CLI usage

```bash
# Verify a record (exit 0 = acceptable, 1 = blocked/expired, 2 = bad input)
node scripts/ownership-transfer-verify.mjs verify \
  --record transfer.json --actor G<PROPOSED_OWNER>

# Machine-readable output for CI/automation
node scripts/ownership-transfer-verify.mjs verify --record transfer.json \
  --actor G<PROPOSED_OWNER> --json

# Plan a propose call with a bounded window (default 72h), emitting the
# exact stellar-cli command
node scripts/ownership-transfer-verify.mjs plan-transfer \
  --owner G<CURRENT_OWNER> --new-owner G<PROPOSED_OWNER> \
  --contract-id C... --current-ledger 123000 --window-hours 24

# Offline coverage of the normal/failure/retry/authorization paths
node scripts/ownership-transfer-verify.mjs self-check
```

Wire it into a script alias:

```bash
yarn ownership:verify --record transfer.json --actor G<PROPOSED_OWNER>
```

The tool never mutates chain state. It only emits the `stellar contract invoke`
command an operator would run; the transaction still requires the signer's
signature.

---

## 4. Path coverage

### 4.1 Normal path

- A pending transfer exists and `current_ledger <= live_until_ledger`.
- The actor is the pending owner.
- Result: `acceptable: true` with an `accept_ownership` command and a
  deterministic `idempotencyKey`.
- Boundary: accepting **on the deadline ledger** (`expiresInLedgers === 0`) is
  still allowed and flagged `onDeadlineLedger` with a `deadline_ledger` warning.

### 4.2 Failure path

| Condition | Code | Contract error | Recovery |
| :-- | :-- | :-- | :-- |
| `current_ledger > live_until_ledger` | `transfer_expired` | 2203 | Owner re-proposes / extends the window (§4.3). |
| No `pending_owner` | `no_pending_transfer` | 2200 | Nothing to accept; ask the owner to propose. |
| Deadline in the past / beyond max TTL | `invalid_live_until_ledger` | 2201 | Choose a deadline within `[current, max_live_until]`. |
| Cancel names the wrong account | `invalid_pending_account` | 2202 | Re-issue `transfer_ownership(pending, 0)` with the exact pending address. |
| Non-pending actor attempts to accept | `pending_owner_auth_required` | — | The proposed address must sign. |
| Non-owner attempts to propose/cancel | `owner_auth_required` | — | The current owner must sign. |
| Owner renounced (`owner == null`) | `owner_auth_required` | 2100 | Ownership is permanently gone; redeploy/initialize. |

### 4.3 Retry path

- After expiry the transfer is **not** lost — the entry is simply past its
  deadline. The current owner calls `transfer_ownership(new_owner, later)`
  again; this overwrites the pending entry in place and extends the window.
- `plan-transfer` clamps the requested window to `max_live_until_ledger`, so a
  retry cannot accidentally panic with 2201 (`clamped: true` in the plan).
- Idempotency: the record's `idempotencyKey`
  (`sha256(contract_id:owner:pending_owner:live_until_ledger)`) is stable across
  re-runs, so re-verifying does not change the decision.

### 4.4 Authorization path

- `propose` / `cancel` / `renounce` are owner-only; `accept` is pending-owner
  only. Addresses are compared case-insensitively.
- The tool fails closed: an absent actor → `actor_required`; after renouncement
  every owner action → `owner_auth_required`.
- On-chain, `accept_ownership` calls `pending.address.require_auth()`, so the
  off-chain check is advisory and keeps the audit trail attributable.

---

## 5. Edge cases and recovery / rollback behavior

- **Deadline ledger is inclusive.** Off-by-one is the classic mistake: an accept
  is valid at `current == live_until` and expires at `current == live_until + 1`.
  The tool encodes exactly the on-chain comparison and the self-check pins both
  boundaries.
- **`live_until_ledger = 0` means cancel**, never "no deadline". A verify record
  with `live_until_ledger: 0` and a pending owner would evaluate as expired on
  any non-zero ledger — treat `0` as "no pending transfer" when reading records.
- **Extend vs. cancel.** To keep a handoff alive past its deadline, re-propose
  with a later deadline (extend). To abandon it, re-propose with `0` and the
  exact pending address (cancel). Both are the same entrypoint; only the
  `new_owner`/`live_until_ledger` differ.
- **`2101 TransferInProgress` on renounce.** `renounce_ownership` refuses while a
  transfer is pending; cancel the transfer first, then renounce.
- **Renunciation is irreversible.** Once `owner == null`, the only paths are
  redeploy + `initialize` (see [`contract-upgrades.md`](contract-upgrades.md))
  or an existing upgrade that re-initializes ownership. Treat renounce as a
  terminal action and require out-of-band confirmation before running it.
- **Stale records.** If the on-chain pending owner or deadline has changed since
  the record was written, re-read `get_owner` / the pending entry and regenerate
  the record before acting.
- **Missed window is recoverable.** Expiry (2203) is not a loss of funds or
  state — the contract owner is unchanged until a successful accept. Recovery is
  always "re-propose with a fresh window".

---

## 6. Contract preservation / migration plan

This feature is **additive and off-chain only**. It introduces a verification
script, a test suite, and this runbook; it does **not** modify the
`PromptHashContract` interface, storage layout, or events, and it does not
reimplement `transfer_ownership` / `accept_ownership`. Therefore:

- No `contracts/prompt-hash/spec-baseline.json` regeneration is required and the
  `#435` preflight diff remains clean.
- No state migration is introduced; the tool reads the same semantics already
  enforced by the pinned `stellar-access` revision (`impl Ownable for
  PromptHashContract {}`).
- Existing Rust coverage in
  [`ownership_transfer_test.rs`](../../contracts/prompt-hash/src/ownership_transfer_test.rs)
  is untouched and remains authoritative for on-chain behavior.
- Any *future* contract change that alters the transfer/expiry semantics would
  need the pinned revision and this tool updated together, per
  [`contracts/prompt-hash/MIGRATION.md`](../../contracts/prompt-hash/MIGRATION.md).

---

## 7. Verification of this feature

```bash
# Offline coverage of normal / failure / retry / authorization paths
node scripts/ownership-transfer-verify.mjs self-check

# Automated test suite
node --test scripts/ownership-transfer-verify.test.mjs
# or
yarn test:ownership
```

Related documents: [`contract-upgrades.md`](contract-upgrades.md),
[`deployment-rollback-verification.md`](deployment-rollback-verification.md),
[`ownership-transfer-disputes.md`](ownership-transfer-disputes.md),
[`concurrency-notification-ownership-invariants.md`](concurrency-notification-ownership-invariants.md).
