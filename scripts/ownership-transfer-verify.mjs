#!/usr/bin/env node

/**
 * Contract Ownership Transfer — Acceptance & Expiry Verification (#1350)
 *
 * `PromptHashContract` exposes OpenZeppelin's two-step `Ownable` transfer
 * (`impl Ownable for PromptHashContract {}`, contract.rs). This tool makes the
 * off-chain operations around that handoff verifiable without a live network:
 *
 *   - planning a transfer with a bounded acceptance window (`live_until_ledger`),
 *   - checking whether a pending transfer can still be accepted, or has expired,
 *   - enforcing that only the right signer may propose / accept / cancel,
 *   - emitting the exact `stellar contract invoke` command for each action.
 *
 * The state machine mirrors the pinned `stellar-access` revision exactly:
 *   - transfer_role: `live_until_ledger == 0` cancels (and must name the
 *     pending account); otherwise `current <= live_until <= max_live_until`.
 *   - accept_transfer: expiry is `current_ledger > live_until_ledger` (so the
 *     deadline ledger itself is still acceptable), and the pending owner must
 *     authorize.
 *   - errors: 2200 NoPendingTransfer, 2201 InvalidLiveUntilLedger,
 *     2202 InvalidPendingAccount, 2203 TransferExpired.
 *
 * Path coverage: normal (accept within window), failure (expired / no pending /
 * invalid deadline / wrong cancel target), retry (re-propose to extend the
 * window after expiry), authorization (owner-only propose/cancel, pending-owner
 * only accept).
 *
 * Usage:
 *   node scripts/ownership-transfer-verify.mjs verify --record <path> --actor <G...> [--json]
 *   node scripts/ownership-transfer-verify.mjs plan-transfer --owner <G...> --new-owner <G...> [--window-hours 24]
 *   node scripts/ownership-transfer-verify.mjs self-check
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** stellar-access role_transfer / ownable error codes (pinned revision). */
export const OWNERSHIP_ERRORS = Object.freeze({
  OWNER_NOT_SET: 2100,
  TRANSFER_IN_PROGRESS: 2101,
  OWNER_ALREADY_SET: 2102,
  NO_PENDING_TRANSFER: 2200,
  INVALID_LIVE_UNTIL_LEDGER: 2201,
  INVALID_PENDING_ACCOUNT: 2202,
  TRANSFER_EXPIRED: 2203,
});

/** Contract events emitted by the `Ownable` traversal. */
export const OWNERSHIP_EVENTS = Object.freeze({
  initiated: "ownership_transfer",
  completed: "ownership_transfer_completed",
  renounced: "ownership_renounced",
});

/** Soroban closes a ledger roughly every 5s → 720 ledgers/hour. */
export const LEDGERS_PER_HOUR = 720;

/** Default acceptance window when the operator does not pass one. */
export const DEFAULT_WINDOW_HOURS = 72;

/** Warn when a pending transfer has this fraction (or less) of its window left. */
export const EXPIRY_WARN_FRACTION = 0.1;

/** Error thrown for structurally invalid verification input. */
export class OwnershipTransferError extends Error {
  constructor(code, message, hint) {
    super(message);
    this.name = "OwnershipTransferError";
    this.code = code;
    if (hint) this.hint = hint;
  }
}

const norm = (address) =>
  address == null ? null : String(address).toUpperCase();

/**
 * Authorization for an action against the two-step handoff.
 * `propose`/`cancel`/`renounce` require the current owner; `accept` requires the
 * pending owner. Mirrors the contract's `owner.require_auth()` /
 * `pending.address.require_auth()` guards.
 */
export function authorizeOwnershipAction({
  action,
  actor,
  owner,
  pendingOwner,
}) {
  if (!actor) {
    return {
      authorized: false,
      code: "actor_required",
      reason: "An acting address is required.",
    };
  }
  if (action === "accept") {
    if (!pendingOwner) {
      return {
        authorized: false,
        code: "no_pending_transfer",
        reason: "There is no pending transfer to accept.",
      };
    }
    if (norm(actor) !== norm(pendingOwner)) {
      return {
        authorized: false,
        code: "pending_owner_auth_required",
        reason: `Only the pending owner (${pendingOwner}) may accept.`,
      };
    }
    return {
      authorized: true,
      role: "pending_owner",
      reason: "Actor is the pending owner.",
    };
  }

  if (action === "propose" || action === "cancel" || action === "renounce") {
    if (!owner) {
      return {
        authorized: false,
        code: "owner_auth_required",
        reason: "Ownership has been renounced (no owner set).",
      };
    }
    if (norm(actor) !== norm(owner)) {
      return {
        authorized: false,
        code: "owner_auth_required",
        reason: `Only the current owner (${owner}) may ${action}.`,
      };
    }
    return {
      authorized: true,
      role: "owner",
      reason: "Actor is the current owner.",
    };
  }

  return {
    authorized: false,
    code: "unknown_action",
    reason: `Unknown action '${action}'.`,
  };
}

/**
 * Validates a non-cancel `live_until_ledger` against the ledger bounds.
 * Mirrors `transfer_role`: the deadline must not be in the past and must not
 * exceed the network's max TTL-extendable ledger.
 */
export function validateDeadline({
  currentLedger,
  maxLiveUntilLedger,
  liveUntilLedger,
}) {
  if (!Number.isInteger(currentLedger) || currentLedger < 0) {
    throw new OwnershipTransferError(
      "invalid_current_ledger",
      "currentLedger must be a ledger number.",
    );
  }
  if (liveUntilLedger < currentLedger) {
    return {
      valid: false,
      code: "invalid_live_until_ledger",
      errorCode: OWNERSHIP_ERRORS.INVALID_LIVE_UNTIL_LEDGER,
      reason: `live_until_ledger (${liveUntilLedger}) is in the past (current ${currentLedger}).`,
    };
  }
  if (
    Number.isInteger(maxLiveUntilLedger) &&
    liveUntilLedger > maxLiveUntilLedger
  ) {
    return {
      valid: false,
      code: "invalid_live_until_ledger",
      errorCode: OWNERSHIP_ERRORS.INVALID_LIVE_UNTIL_LEDGER,
      reason: `live_until_ledger (${liveUntilLedger}) exceeds the maximum TTL ledger (${maxLiveUntilLedger}).`,
    };
  }
  return { valid: true, liveUntilLedger };
}

/**
 * Derives a bounded acceptance deadline from a requested window, clamped to the
 * max TTL ledger so the resulting `transfer_ownership` call cannot panic with
 * 2201.
 */
export function computeAcceptanceDeadline({
  currentLedger,
  maxLiveUntilLedger,
  windowLedgers,
  windowHours = DEFAULT_WINDOW_HOURS,
}) {
  if (!Number.isInteger(currentLedger) || currentLedger < 0) {
    throw new OwnershipTransferError(
      "invalid_current_ledger",
      "currentLedger must be a ledger number.",
    );
  }
  const ledgers = windowLedgers ?? Math.round(windowHours * LEDGERS_PER_HOUR);
  if (!Number.isFinite(ledgers) || ledgers <= 0) {
    throw new OwnershipTransferError(
      "invalid_window",
      "windowLedgers/windowHours must be positive.",
    );
  }
  const requested = currentLedger + ledgers;
  const liveUntilLedger =
    Number.isInteger(maxLiveUntilLedger) && requested > maxLiveUntilLedger
      ? maxLiveUntilLedger
      : requested;
  return {
    liveUntilLedger,
    requestedLiveUntilLedger: requested,
    clamped: liveUntilLedger !== requested,
    windowLedgers: liveUntilLedger - currentLedger,
  };
}

/**
 * Decides whether a pending transfer can be accepted, has expired, or is
 * missing, and whether the actor is allowed to accept.
 */
export function evaluateAcceptance({
  pendingOwner,
  actor,
  currentLedger,
  liveUntilLedger,
}) {
  if (!pendingOwner) {
    return {
      acceptable: false,
      code: "no_pending_transfer",
      errorCode: OWNERSHIP_ERRORS.NO_PENDING_TRANSFER,
      reason: "No pending ownership transfer exists.",
    };
  }
  if (!Number.isInteger(currentLedger) || !Number.isInteger(liveUntilLedger)) {
    throw new OwnershipTransferError(
      "invalid_ledger_input",
      "currentLedger and liveUntilLedger must be provided as integers.",
    );
  }
  if (currentLedger > liveUntilLedger) {
    return {
      acceptable: false,
      code: "transfer_expired",
      errorCode: OWNERSHIP_ERRORS.TRANSFER_EXPIRED,
      reason: `The transfer expired at ledger ${liveUntilLedger} (current ${currentLedger}).`,
      expiredByLedgers: currentLedger - liveUntilLedger,
    };
  }
  const authorization = authorizeOwnershipAction({
    action: "accept",
    actor,
    pendingOwner,
  });
  if (!authorization.authorized) {
    return {
      acceptable: false,
      code: authorization.code,
      reason: authorization.reason,
    };
  }
  const expiresInLedgers = liveUntilLedger - currentLedger;
  return {
    acceptable: true,
    code: "acceptable",
    reason: "Pending transfer can be accepted by the pending owner.",
    pendingOwner,
    expiresInLedgers,
    onDeadlineLedger: expiresInLedgers === 0,
  };
}

/**
 * Builds the `stellar contract invoke` command for a transfer/accept/cancel.
 * Returns a plan object so callers can inspect or print it.
 */
export function planOwnershipAction({
  action,
  contractId,
  network = "testnet",
  source = "admin",
  actor,
  owner,
  pendingOwner,
  namedAccount,
  newOwner,
  currentLedger,
  maxLiveUntilLedger,
  liveUntilLedger,
  windowLedgers,
  windowHours,
}) {
  if (!contractId) {
    throw new OwnershipTransferError(
      "missing_contract_id",
      "contractId is required.",
    );
  }
  const authorization = authorizeOwnershipAction({
    action,
    actor,
    owner,
    pendingOwner,
  });
  if (!authorization.authorized) {
    return {
      ok: false,
      action,
      code: authorization.code,
      reason: authorization.reason,
    };
  }

  const prefix = `stellar contract invoke --id ${contractId} --source ${source} --network ${network} --`;

  if (action === "accept") {
    return {
      ok: true,
      action,
      command: `${prefix} accept_ownership`,
      event: OWNERSHIP_EVENTS.completed,
      authorization,
    };
  }

  if (action === "cancel") {
    if (!pendingOwner) {
      return {
        ok: false,
        action,
        code: "no_pending_transfer",
        errorCode: OWNERSHIP_ERRORS.NO_PENDING_TRANSFER,
        reason: "Nothing to cancel: no pending transfer.",
      };
    }
    // live_until_ledger = 0 cancels, and must name the pending account (2202).
    if (namedAccount != null && norm(namedAccount) !== norm(pendingOwner)) {
      return {
        ok: false,
        action,
        code: "invalid_pending_account",
        errorCode: OWNERSHIP_ERRORS.INVALID_PENDING_ACCOUNT,
        reason: `Cancelling requires naming the pending account (${pendingOwner}); got ${namedAccount}.`,
      };
    }
    return {
      ok: true,
      action,
      command: `${prefix} transfer_ownership --new_owner ${pendingOwner} --live_until_ledger 0`,
      authorization,
    };
  }

  if (action === "propose") {
    if (!newOwner) {
      return {
        ok: false,
        action,
        code: "missing_new_owner",
        reason: "newOwner is required.",
      };
    }
    if (owner && norm(owner) === norm(newOwner)) {
      return {
        ok: false,
        action,
        code: "same_owner",
        reason: "The proposed owner must differ from the current owner.",
      };
    }
    const deadline = Number.isInteger(liveUntilLedger)
      ? validateDeadline({ currentLedger, maxLiveUntilLedger, liveUntilLedger })
      : (() => {
          const derived = computeAcceptanceDeadline({
            currentLedger,
            maxLiveUntilLedger,
            windowLedgers,
            windowHours,
          });
          return {
            valid: true,
            liveUntilLedger: derived.liveUntilLedger,
            clamped: derived.clamped,
            requestedLiveUntilLedger: derived.requestedLiveUntilLedger,
          };
        })();
    if (!deadline.valid) {
      return {
        ok: false,
        action,
        code: deadline.code,
        errorCode: deadline.errorCode,
        reason: deadline.reason,
      };
    }
    return {
      ok: true,
      action,
      command: `${prefix} transfer_ownership --new_owner ${newOwner} --live_until_ledger ${deadline.liveUntilLedger}`,
      liveUntilLedger: deadline.liveUntilLedger,
      clamped: Boolean(deadline.clamped),
      requestedLiveUntilLedger: deadline.requestedLiveUntilLedger,
      event: OWNERSHIP_EVENTS.initiated,
      authorization,
    };
  }

  throw new OwnershipTransferError(
    "unknown_action",
    `Unknown action '${action}'.`,
  );
}

/**
 * Full verification of a pending-transfer record. Produces an acceptance
 * decision plus the actionable command and any warnings.
 */
export function verifyPendingTransfer(
  record = {},
  { currentLedger, maxLiveUntilLedger } = {},
) {
  const contractId = record.contract_id ?? record.contractId;
  if (!contractId) {
    throw new OwnershipTransferError(
      "missing_contract_id",
      "Record is missing contract_id.",
    );
  }
  const owner = record.owner ?? null;
  const pendingOwner = record.pending_owner ?? record.pendingOwner ?? null;
  const liveUntilLedger = record.live_until_ledger ?? record.liveUntilLedger;
  const ledgerNow =
    currentLedger ?? record.current_ledger ?? record.currentLedger;

  const decision = evaluateAcceptance({
    pendingOwner,
    actor: record.actor,
    currentLedger: ledgerNow,
    liveUntilLedger,
  });

  const warnings = [];
  if (decision.acceptable) {
    // The fraction of the window still remaining is only meaningful when the
    // record tells us when the transfer was proposed; otherwise we cannot know
    // the original window and skip the warning rather than mislead.
    const windowStart = record.proposed_at_ledger ?? record.proposedAtLedger;
    if (Number.isInteger(windowStart)) {
      const window = Math.max(1, liveUntilLedger - windowStart);
      if (decision.expiresInLedgers <= window * EXPIRY_WARN_FRACTION) {
        warnings.push({
          code: "expiring_soon",
          message: `Only ${decision.expiresInLedgers} ledger(s) left of a ${window}-ledger window — request the owner extend the window if needed.`,
        });
      }
    }
    if (decision.onDeadlineLedger) {
      warnings.push({
        code: "deadline_ledger",
        message:
          "Acceptance is being attempted on the deadline ledger; it will expire the next ledger.",
      });
    }
  }

  const result = {
    contractId,
    network: record.network ?? "testnet",
    owner,
    pendingOwner,
    currentLedger: ledgerNow ?? null,
    liveUntilLedger: liveUntilLedger ?? null,
    acceptable: decision.acceptable,
    code: decision.code,
    errorCode: decision.errorCode ?? null,
    reason: decision.reason,
    expiresInLedgers: decision.expiresInLedgers ?? null,
    idempotencyKey: sha256(
      [contractId, owner, pendingOwner, liveUntilLedger].join(":"),
    ),
    warnings,
  };

  if (decision.acceptable) {
    result.command = planOwnershipAction({
      action: "accept",
      contractId,
      network: record.network,
      source: record.source,
      actor: record.actor,
      owner,
      pendingOwner,
    }).command;
  }
  return result;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Thin stellar-cli adapter. `exec` is injectable so command construction is
 * testable without a network. `getOwner` reads the contract's `get_owner` view.
 */
export function createStellarCliAdapter({
  exec = (cmd, opts) => execSync(cmd, opts),
  network = "testnet",
  source = "admin",
  timeoutMs = 60000,
} = {}) {
  const run = (cmd) => exec(cmd, { encoding: "utf-8", timeout: timeoutMs });
  return {
    async getOwner(contractId) {
      const out = run(
        `stellar contract invoke --id ${contractId} --network ${network} -- get_owner`,
      );
      const trimmed = String(out).trim();
      return trimmed === "" || trimmed === "null" ? null : trimmed;
    },
    async transferOwnership({ contractId, newOwner, liveUntilLedger }) {
      return run(
        `stellar contract invoke --id ${contractId} --source ${source} --network ${network} -- transfer_ownership --new_owner ${newOwner} --live_until_ledger ${liveUntilLedger}`,
      );
    },
    async acceptOwnership({ contractId }) {
      return run(
        `stellar contract invoke --id ${contractId} --source ${source} --network ${network} -- accept_ownership`,
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

export function formatVerificationReport(report, { json = false } = {}) {
  if (json) return JSON.stringify(report, null, 2);
  const lines = [];
  lines.push("=======================================================");
  lines.push("  Ownership Transfer Acceptance & Expiry (#1350)");
  lines.push("=======================================================");
  lines.push(`Contract:       ${report.contractId}`);
  lines.push(`Current owner:  ${report.owner ?? "(renounced)"}`);
  lines.push(`Pending owner:  ${report.pendingOwner ?? "(none)"}`);
  lines.push(
    `Ledger:         ${report.currentLedger ?? "?"} / deadline ${report.liveUntilLedger ?? "?"}`,
  );
  lines.push(`Idempotency:    ${report.idempotencyKey}`);
  lines.push("-------------------------------------------------------");
  lines.push(
    report.acceptable
      ? "Result: ACCEPTABLE"
      : `Result: BLOCKED (${report.code})`,
  );
  lines.push(`  ${report.reason}`);
  if (report.errorCode) lines.push(`  contract error: ${report.errorCode}`);
  for (const w of report.warnings)
    lines.push(`  [WARN ${w.code}] ${w.message}`);
  if (report.command) {
    lines.push("-------------------------------------------------------");
    lines.push("Accept command:");
    lines.push(report.command);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const HELP_TEXT = `
Ownership Transfer Acceptance & Expiry verification (#1350)

Usage:
  node scripts/ownership-transfer-verify.mjs verify --record <path> --actor <G...> [options]
  node scripts/ownership-transfer-verify.mjs plan-transfer --owner <G...> --new-owner <G...> [options]
  node scripts/ownership-transfer-verify.mjs self-check

verify options:
  --record <path>          Pending-transfer record JSON (required)
  --actor <G...>           Address attempting to accept
  --current-ledger <n>     Override the current ledger
  --max-live-until <n>     Override the max TTL ledger bound
  --json                   Emit JSON

plan-transfer options:
  --owner <G...>           Current owner (signer)
  --new-owner <G...>       Proposed new owner
  --actor <G...>           Acting address (defaults to --owner)
  --contract-id <C...>     Contract id
  --current-ledger <n>     Current ledger (required for window math)
  --window-hours <h>       Requested acceptance window (default 72)
  --window-ledgers <n>     Requested acceptance window in ledgers
  --max-live-until <n>     Max TTL ledger bound
  --network <name>         testnet | mainnet | local
  --source <alias>         stellar-cli admin identity alias
  --json                   Emit JSON

Record JSON shape:
  {
    "network": "testnet",
    "contract_id": "C...",
    "owner": "G<OLD>",
    "pending_owner": "G<NEW>",
    "proposed_at_ledger": 123000,
    "live_until_ledger": 123456,
    "current_ledger": 123000,
    "actor": "G<NEW>"
  }

'proposed_at_ledger' is optional; it enables the "expiring soon" warning by
establishing the total acceptance window (proposed_at -> live_until).
`;

function readJsonFile(path, label) {
  if (!existsSync(path)) {
    throw new OwnershipTransferError(
      "file_not_found",
      `${label} file not found: ${path}`,
    );
  }
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch (err) {
    throw new OwnershipTransferError(
      "invalid_json",
      `${label} file is not valid JSON: ${err.message}`,
    );
  }
}

function parseArgs(argv) {
  const options = { json: false };
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case "--json":
        options.json = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      case "--record":
        options.record = next();
        break;
      case "--actor":
        options.actor = next();
        break;
      case "--owner":
        options.owner = next();
        break;
      case "--new-owner":
        options.newOwner = next();
        break;
      case "--contract-id":
        options.contractId = next();
        break;
      case "--source":
        options.source = next();
        break;
      case "--network":
        options.network = next();
        break;
      case "--current-ledger":
        options.currentLedger = Number(next());
        break;
      case "--max-live-until":
        options.maxLiveUntil = Number(next());
        break;
      case "--window-hours":
        options.windowHours = Number(next());
        break;
      case "--window-ledgers":
        options.windowLedgers = Number(next());
        break;
      default:
        if (arg.startsWith("--"))
          throw new OwnershipTransferError(
            "unknown_flag",
            `Unknown flag: ${arg}`,
          );
        positionals.push(arg);
    }
  }
  options.command = positionals[0];
  return options;
}

export async function runCli(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 2;
  }
  if (options.help || !options.command) {
    process.stdout.write(`${HELP_TEXT}\n`);
    return options.help ? 0 : 2;
  }
  if (options.command === "self-check") {
    return runSelfCheck();
  }

  try {
    if (options.command === "verify") {
      if (!options.record) {
        process.stderr.write("--record <path> is required for verify.\n");
        return 2;
      }
      const record = readJsonFile(options.record, "Record");
      if (options.actor) record.actor = options.actor;
      const report = verifyPendingTransfer(record, {
        currentLedger: options.currentLedger,
        maxLiveUntilLedger: options.maxLiveUntil,
      });
      process.stdout.write(
        `${formatVerificationReport(report, { json: options.json })}\n`,
      );
      return report.acceptable ? 0 : 1;
    }

    if (options.command === "plan-transfer") {
      const plan = planOwnershipAction({
        action: "propose",
        contractId: options.contractId,
        network: options.network,
        source: options.source,
        actor: options.actor ?? options.owner,
        owner: options.owner,
        newOwner: options.newOwner,
        currentLedger: options.currentLedger,
        maxLiveUntilLedger: options.maxLiveUntil,
        windowHours: options.windowHours,
        windowLedgers: options.windowLedgers,
      });
      process.stdout.write(
        `${options.json ? JSON.stringify(plan, null, 2) : (plan.command ?? `blocked: ${plan.reason}`)}\n`,
      );
      return plan.ok ? 0 : 1;
    }

    process.stderr.write(
      `Unknown command '${options.command}'. Run with --help.\n`,
    );
    return 2;
  } catch (err) {
    process.stderr.write(`[${err.code ?? "error"}] ${err.message}\n`);
    return err.code === "unknown_flag" ? 2 : 1;
  }
}

/**
 * Offline coverage of the normal, failure, retry, and authorization paths.
 * Returns 0 when every scenario behaves as expected, 1 otherwise.
 */
export async function runSelfCheck(log = console) {
  const OWNER = "GOWNER0000000000000000000000000000000000000000000000AAA";
  const NEW = "GNEW00000000000000000000000000000000000000000000000BBB";
  const ATTACKER = "GATTACK000000000000000000000000000000000000000000000CCC";
  const scenarios = [];

  // 1. Normal: accept within the window.
  {
    const decision = evaluateAcceptance({
      pendingOwner: NEW,
      actor: NEW,
      currentLedger: 1_000,
      liveUntilLedger: 1_100,
    });
    scenarios.push([
      "normal/accept_within_window",
      decision.acceptable && decision.expiresInLedgers === 100,
    ]);
  }

  // 2. Normal boundary: acceptance on the deadline ledger is still allowed.
  {
    const decision = evaluateAcceptance({
      pendingOwner: NEW,
      actor: NEW,
      currentLedger: 1_100,
      liveUntilLedger: 1_100,
    });
    scenarios.push([
      "normal/accept_on_deadline_ledger",
      decision.acceptable && decision.onDeadlineLedger,
    ]);
  }

  // 3. Failure: past the deadline → contract error 2203.
  {
    const decision = evaluateAcceptance({
      pendingOwner: NEW,
      actor: NEW,
      currentLedger: 1_101,
      liveUntilLedger: 1_100,
    });
    scenarios.push([
      "failure/transfer_expired",
      !decision.acceptable &&
        decision.errorCode === OWNERSHIP_ERRORS.TRANSFER_EXPIRED,
    ]);
  }

  // 4. Failure: no pending transfer → 2200.
  {
    const decision = evaluateAcceptance({
      pendingOwner: null,
      actor: NEW,
      currentLedger: 1_000,
      liveUntilLedger: 0,
    });
    scenarios.push([
      "failure/no_pending_transfer",
      !decision.acceptable &&
        decision.errorCode === OWNERSHIP_ERRORS.NO_PENDING_TRANSFER,
    ]);
  }

  // 5. Failure: invalid deadline in the past → 2201.
  {
    const deadline = validateDeadline({
      currentLedger: 1_000,
      maxLiveUntilLedger: 5_000,
      liveUntilLedger: 999,
    });
    scenarios.push([
      "failure/invalid_live_until_ledger",
      !deadline.valid &&
        deadline.errorCode === OWNERSHIP_ERRORS.INVALID_LIVE_UNTIL_LEDGER,
    ]);
  }

  // 6. Failure: cancelling with nothing pending → 2200.
  {
    const plan = planOwnershipAction({
      action: "cancel",
      contractId: "CAAA",
      actor: OWNER,
      owner: OWNER,
      pendingOwner: null,
    });
    scenarios.push([
      "failure/cancel_without_pending",
      !plan.ok && plan.errorCode === OWNERSHIP_ERRORS.NO_PENDING_TRANSFER,
    ]);
  }

  // 6b. Failure: cancelling must name the pending account → 2202.
  {
    const plan = planOwnershipAction({
      action: "cancel",
      contractId: "CAAA",
      actor: OWNER,
      owner: OWNER,
      pendingOwner: NEW,
      namedAccount: ATTACKER,
    });
    scenarios.push([
      "failure/cancel_wrong_pending_account",
      !plan.ok && plan.errorCode === OWNERSHIP_ERRORS.INVALID_PENDING_ACCOUNT,
    ]);
  }

  // 7. Retry: after expiry, re-propose extends the window (clamped to max TTL).
  {
    const plan = planOwnershipAction({
      action: "propose",
      contractId: "CAAA",
      actor: OWNER,
      owner: OWNER,
      newOwner: NEW,
      currentLedger: 1_101,
      maxLiveUntilLedger: 1_400,
      windowLedgers: 500,
    });
    scenarios.push([
      "retry/repropose_clamped_window",
      plan.ok && plan.clamped && plan.liveUntilLedger === 1_400,
    ]);
  }

  // 8. Authorization: a non-owner cannot propose.
  {
    const plan = planOwnershipAction({
      action: "propose",
      contractId: "CAAA",
      actor: ATTACKER,
      owner: OWNER,
      newOwner: NEW,
      currentLedger: 1_000,
      maxLiveUntilLedger: 5_000,
      windowLedgers: 100,
    });
    scenarios.push([
      "authorization/propose_requires_owner",
      !plan.ok && plan.code === "owner_auth_required",
    ]);
  }

  // 9. Authorization: only the pending owner can accept.
  {
    const decision = evaluateAcceptance({
      pendingOwner: NEW,
      actor: ATTACKER,
      currentLedger: 1_000,
      liveUntilLedger: 1_100,
    });
    scenarios.push([
      "authorization/accept_requires_pending_owner",
      !decision.acceptable && decision.code === "pending_owner_auth_required",
    ]);
  }

  let failures = 0;
  log.log("Ownership transfer acceptance & expiry self-check:");
  for (const [name, ok] of scenarios) {
    if (!ok) failures += 1;
    log.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);
  }
  if (failures === 0) {
    log.log("All ownership transfer scenarios passed.");
    return 0;
  }
  log.error(`${failures} scenario(s) failed.`);
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli().then((code) => process.exit(code));
}
