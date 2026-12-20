#!/usr/bin/env node

/**
 * Deployment Rollback Verification (#1351)
 *
 * Verifies that a PromptHash Soroban deployment can be safely rolled back to a
 * previously installed Wasm hash, and (optionally) executes + verifies the
 * rollback. A rollback on Soroban is a state-preserving `upgrade` invocation
 * carrying the *previous* `new_wasm_hash` (see docs/operations/contract-upgrades.md).
 *
 * The tool is a pure, injectable core (no network access at import time) plus a
 * thin CLI. It covers the four required paths:
 *
 *   - Normal      : plan is ready -> upgrade with the previous hash -> live hash
 *                   matches the target -> verified.
 *   - Failure     : missing rollback target, target Wasm blob no longer
 *                   addressable, incompatible change without a snapshot, or a
 *                   post-rollback hash mismatch.
 *   - Retry       : transient (retryable) RPC errors are retried with bounded,
 *                   deterministic backoff; already-at-target runs are idempotent.
 *   - Authorization: only holders of `deployment:rollback` (or an admin /
 *                   maintainer role) may verify or execute a rollback. This
 *                   mirrors the contract's `#[only_owner]` guard on `upgrade`.
 *
 * Usage:
 *   node scripts/deployment-rollback.mjs verify --rollback-record <path> [--json]
 *   node scripts/deployment-rollback.mjs execute --rollback-record <path> --actor <id> --role admin
 *   node scripts/deployment-rollback.mjs self-check
 */

import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ROLLBACK_PERMISSION = "deployment:rollback";

/** Roles that may authorize a deployment rollback out of the box. */
export const PRIVILEGED_ROLES = new Set(["admin", "maintainer", "release-manager"]);

/** Valid change classifications (aligned with scripts/dry-run-migration.py). */
export const CHANGE_CLASSES = new Set(["no-op", "additive", "incompatible"]);

export const DEFAULT_MAX_ATTEMPTS = 3;

/**
 * Error thrown when a rollback cannot even be planned (invalid input).
 * Execution/readiness problems are surfaced as structured reports instead.
 */
export class DeploymentRollbackError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "DeploymentRollbackError";
    this.code = code;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function normalizePermissions(permissions) {
  if (!permissions) return new Set();
  if (permissions instanceof Set) return new Set(permissions);
  if (Array.isArray(permissions)) return new Set(permissions);
  if (typeof permissions === "string") {
    return new Set(
      permissions
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean),
    );
  }
  return new Set();
}

/**
 * Authorization path: decides whether an actor may verify or execute a rollback.
 * An actor is authorized if it holds the `deployment:rollback` permission or has
 * a privileged role. On-chain this is *also* enforced by the contract's
 * `#[only_owner]` guard on `upgrade` — the off-chain check fails fast and keeps
 * the audit trail meaningful.
 *
 * @returns {{ authorized: boolean, role: string|null, actorId: string|null, reason: string }}
 */
export function authorizeRollbackActor(actor) {
  if (!actor || !actor.id) {
    return {
      authorized: false,
      role: actor?.role ?? null,
      actorId: actor?.id ?? null,
      reason: "Actor identifier is required to authorize a deployment rollback.",
    };
  }

  const permissions = normalizePermissions(actor.permissions);
  const role = actor.role ?? null;

  if (PRIVILEGED_ROLES.has(role) || permissions.has(ROLLBACK_PERMISSION)) {
    return {
      authorized: true,
      role: role ?? "custom",
      actorId: actor.id,
      reason: `Actor '${actor.id}' is authorized to roll back the deployment.`,
    };
  }

  return {
    authorized: false,
    role,
    actorId: actor.id,
    reason: `Actor '${actor.id}' lacks the '${ROLLBACK_PERMISSION}' privilege.`,
  };
}

/**
 * Derives the migration change classification. Explicit `change_class` wins;
 * otherwise a manifest that lists breaking changes is treated as `incompatible`
 * (a pure Wasm downgrade is unsafe), and anything else as `additive`.
 */
export function classifyChange(manifest = {}, rollbackRecord = {}) {
  const explicit = rollbackRecord.change_class ?? rollbackRecord.changeClass;
  if (explicit) {
    if (!CHANGE_CLASSES.has(explicit)) {
      throw new DeploymentRollbackError(
        "invalid_change_class",
        `Unknown change_class '${explicit}'. Expected one of: ${[...CHANGE_CLASSES].join(", ")}.`,
      );
    }
    return explicit;
  }
  const breaking = manifest.breaking_changes ?? manifest.breakingChanges ?? [];
  return Array.isArray(breaking) && breaking.length > 0 ? "incompatible" : "additive";
}

/**
 * Normalizes a deployment manifest + rollback record into a validated plan.
 * Throws DeploymentRollbackError on structurally invalid input.
 */
export function buildRollbackPlan({ manifest = {}, rollbackRecord = {} } = {}) {
  const network = rollbackRecord.network ?? manifest.network;
  const contractId = rollbackRecord.contract_id ?? rollbackRecord.contractId ?? manifest.contract_id;
  const currentWasmHash = rollbackRecord.live_wasm_hash ?? rollbackRecord.liveWasmHash ?? null;
  const targetWasmHash = rollbackRecord.previous_wasm_hash ?? rollbackRecord.previousWasmHash ?? null;

  if (!network) {
    throw new DeploymentRollbackError("missing_network", "Rollback record/manifest is missing a network.");
  }
  if (!contractId) {
    throw new DeploymentRollbackError(
      "missing_contract_id",
      "Rollback record/manifest is missing the deployed contract_id.",
    );
  }
  if (!targetWasmHash) {
    throw new DeploymentRollbackError(
      "missing_rollback_target",
      "No previous_wasm_hash recorded — there is nothing to roll back to. Record the live Wasm hash before each upgrade.",
    );
  }

  const changeClass = classifyChange(manifest, rollbackRecord);
  const stateSchemaVersion = rollbackRecord.state_schema_version ?? rollbackRecord.stateSchemaVersion ?? null;
  const targetStateSchemaVersion =
    rollbackRecord.target_state_schema_version ?? rollbackRecord.targetStateSchemaVersion ?? null;
  const snapshotRestoreAvailable = Boolean(
    rollbackRecord.snapshot_restore_available ?? rollbackRecord.snapshotRestoreAvailable ?? false,
  );

  const deploymentId = rollbackRecord.deployment_id ?? rollbackRecord.deploymentId ?? manifest.generated_at ?? null;

  const plan = {
    deploymentId,
    network,
    contractId,
    currentWasmHash,
    targetWasmHash,
    changeClass,
    stateSchemaVersion,
    targetStateSchemaVersion,
    snapshotRestoreAvailable,
  };

  plan.idempotencyKey = computeIdempotencyKey(plan);
  return plan;
}

/**
 * Deterministic idempotency key so repeated verification/execution of the same
 * rollback is recognizably the same operation (safe retries).
 */
export function computeIdempotencyKey(plan) {
  const canonical = [
    plan.network,
    plan.contractId,
    plan.currentWasmHash ?? "unknown",
    plan.targetWasmHash,
  ].join(":");
  return sha256(canonical);
}

/**
 * Pre-flight verification. Never mutates chain state.
 *
 * @param {object} plan - output of buildRollbackPlan
 * @param {object} options
 * @param {object} [options.adapter] - chain adapter (see createStellarCliAdapter)
 * @param {object} [options.actor] - { id, role, permissions }
 * @returns {Promise<object>} readiness report
 */
export async function verifyRollbackReadiness(plan, { adapter = {}, actor } = {}) {
  const blockers = [];
  const warnings = [];

  // --- Authorization path ---
  const authorization = authorizeRollbackActor(actor);
  if (!authorization.authorized) {
    blockers.push({ code: "unauthorized", message: authorization.reason });
  }

  // --- Normal-path precondition: a distinct rollback target ---
  if (plan.currentWasmHash && plan.currentWasmHash === plan.targetWasmHash) {
    blockers.push({
      code: "no_rollback_target",
      message: "The live Wasm hash already equals the rollback target; nothing to roll back.",
    });
  }

  // --- Incompatible changes cannot be undone with a pure Wasm downgrade ---
  if (plan.changeClass === "incompatible") {
    if (plan.snapshotRestoreAvailable) {
      warnings.push({
        code: "snapshot_restore_required",
        message:
          "Incompatible change: a Wasm downgrade alone is insufficient — restore the pre-upgrade snapshot after the rollback.",
      });
    } else {
      blockers.push({
        code: "requires_snapshot_restore",
        message:
          "Incompatible storage/interface change with no snapshot available: a pure Wasm rollback would leave the contract reading incompatible state.",
        remediation:
          "Take/restore a pre-upgrade snapshot (docs/operations/backup-and-recovery.md) or forward-fix instead of rolling back.",
      });
    }
  }

  // --- The target Wasm blob must still be addressable by hash ---
  if (typeof adapter.wasmBlobExists === "function") {
    try {
      const exists = await adapter.wasmBlobExists(plan.targetWasmHash, plan);
      if (!exists) {
        blockers.push({
          code: "target_blob_unavailable",
          message: `The rollback target Wasm blob '${plan.targetWasmHash}' is no longer fetchable on ${plan.network}.`,
          remediation:
            "Re-install the target Wasm with `stellar contract install`, then re-run verification.",
        });
      }
    } catch (err) {
      blockers.push({
        code: "blob_probe_failed",
        message: `Could not probe the target Wasm blob: ${err.message}`,
      });
    }
  }

  // --- Live-hash drift (best effort): the record may be stale ---
  if (typeof adapter.getLiveWasmHash === "function") {
    try {
      const live = await adapter.getLiveWasmHash(plan.contractId, plan);
      if (live && plan.currentWasmHash && live !== plan.currentWasmHash) {
        warnings.push({
          code: "live_hash_drift",
          message: `Recorded live hash (${plan.currentWasmHash}) differs from chain (${live}); re-capture the rollback record before executing.`,
        });
      }
    } catch (err) {
      warnings.push({ code: "live_hash_probe_failed", message: `Live-hash probe failed: ${err.message}` });
    }
  }

  const canRollback = blockers.length === 0;
  return {
    canRollback,
    contractId: plan.contractId,
    network: plan.network,
    currentWasmHash: plan.currentWasmHash,
    targetWasmHash: plan.targetWasmHash,
    changeClass: plan.changeClass,
    idempotencyKey: plan.idempotencyKey,
    authorization,
    blockers,
    warnings,
    procedure: buildProcedure(plan),
  };
}

function buildProcedure(plan) {
  return [
    `stellar contract invoke --id ${plan.contractId} --source <ADMIN_ALIAS> --network ${plan.network}` +
      ` -- upgrade --new_wasm_hash ${plan.targetWasmHash}`,
    `./scripts/verify.sh ${plan.network}`,
  ].join("\n");
}

/**
 * Executes (or dry-runs) a rollback, then verifies the result. Reads readiness
 * first and refuses to mutate chain state when blocked.
 *
 * @param {object} plan
 * @param {object} options
 * @returns {Promise<object>} execution result
 */
export async function executeRollback(
  plan,
  { adapter = {}, actor, dryRun = false, maxAttempts = DEFAULT_MAX_ATTEMPTS, backoffMs = 0, sleep = defaultSleep } = {},
) {
  const readiness = await verifyRollbackReadiness(plan, { adapter, actor });

  if (!readiness.canRollback) {
    return {
      status: "blocked",
      verified: false,
      attempts: 0,
      idempotencyKey: plan.idempotencyKey,
      blockers: readiness.blockers,
      warnings: readiness.warnings,
    };
  }

  if (dryRun) {
    return {
      status: "dry_run",
      verified: false,
      attempts: 0,
      idempotencyKey: plan.idempotencyKey,
      plannedTargetWasmHash: plan.targetWasmHash,
      procedure: readiness.procedure,
      warnings: readiness.warnings,
    };
  }

  // Idempotency: a prior attempt may have already reached the target.
  if (typeof adapter.getLiveWasmHash === "function") {
    const live = await adapter.getLiveWasmHash(plan.contractId, plan);
    if (live === plan.targetWasmHash) {
      return {
        status: "already_rolled_back",
        verified: true,
        idempotent: true,
        hashVerification: "performed",
        attempts: 0,
        idempotencyKey: plan.idempotencyKey,
        liveWasmHash: live,
        warnings: readiness.warnings,
      };
    }
  }

  let attempts = 0;
  let lastError = null;
  let succeeded = false;

  while (attempts < maxAttempts) {
    attempts += 1;
    try {
      await adapter.rollbackToWasm({
        contractId: plan.contractId,
        wasmHash: plan.targetWasmHash,
        network: plan.network,
        idempotencyKey: plan.idempotencyKey,
      });
      succeeded = true;
      break;
    } catch (err) {
      lastError = err;
      const retryable = Boolean(err?.retryable);
      if (retryable && attempts < maxAttempts) {
        await sleep(backoffMs * attempts);
        continue;
      }
      return {
        status: "failed",
        verified: false,
        attempts,
        idempotencyKey: plan.idempotencyKey,
        error: { code: err?.code ?? "rollback_failed", message: err?.message ?? String(err), retryable },
        warnings: readiness.warnings,
      };
    }
  }

  if (!succeeded) {
    return {
      status: "failed",
      verified: false,
      attempts,
      idempotencyKey: plan.idempotencyKey,
      error: {
        code: lastError?.code ?? "retries_exhausted",
        message: `Rollback did not succeed after ${attempts} attempt(s).`,
        retryable: true,
      },
      warnings: readiness.warnings,
    };
  }

  // Post-rollback verification: the live hash must now equal the target.
  if (typeof adapter.getLiveWasmHash === "function") {
    const finalLive = await adapter.getLiveWasmHash(plan.contractId, plan);
    if (finalLive !== plan.targetWasmHash) {
      return {
        status: "verification_failed",
        verified: false,
        hashVerification: "performed",
        attempts,
        idempotencyKey: plan.idempotencyKey,
        liveWasmHash: finalLive,
        expectedWasmHash: plan.targetWasmHash,
        warnings: readiness.warnings,
      };
    }
  }

  const hashVerification = typeof adapter.getLiveWasmHash === "function" ? "performed" : "unavailable";
  return {
    status: "success",
    verified: true,
    idempotent: false,
    hashVerification,
    attempts,
    idempotencyKey: plan.idempotencyKey,
    liveWasmHash: plan.targetWasmHash,
    warnings: readiness.warnings,
  };
}

/**
 * Post-rollback state preservation check. Compares live storage invariants
 * against the expected (pre-upgrade) values so a rollback cannot silently drop
 * prompts, purchases, or entitlement state.
 *
 * @param {object} plan
 * @param {object} options
 * @param {object} options.adapter - must expose readInvariant(name)
 * @param {Record<string, unknown>} options.invariants - expected { name: value }
 */
export async function verifyPostRollbackInvariants(plan, { adapter = {}, invariants = {} } = {}) {
  const checks = [];
  for (const [name, expected] of Object.entries(invariants)) {
    if (typeof adapter.readInvariant !== "function") {
      checks.push({ name, status: "skipped", reason: "adapter does not expose readInvariant" });
      continue;
    }
    try {
      const actual = await adapter.readInvariant(name, plan);
      checks.push({
        name,
        status: actual === expected ? "pass" : "fail",
        expected,
        actual,
      });
    } catch (err) {
      checks.push({ name, status: "error", reason: err.message });
    }
  }
  const ok = checks.every((c) => c.status !== "fail" && c.status !== "error");
  return { ok, checks };
}

/**
 * Thin stellar-cli adapter. `exec` is injectable so command construction is
 * unit-testable without a network.
 *
 * The contract exposes no `wasm_hash` getter (`upgrade` is the only
 * Wasm-related entrypoint), so the live hash cannot be read back over RPC here.
 * Readiness uses the hash recorded in the rollback record, and post-rollback
 * confirmation is performed by `scripts/verify.sh`. Consequently this adapter
 * omits `getLiveWasmHash`, and `executeRollback` marks the result as
 * `hashVerification: "unavailable"`.
 */
export function createStellarCliAdapter({
  exec = (cmd, opts) => execSync(cmd, opts),
  network = "testnet",
  source = "admin",
  timeoutMs = 60000,
} = {}) {
  const run = (cmd) => exec(cmd, { encoding: "utf-8", timeout: timeoutMs });
  return {
    async wasmBlobExists(wasmHash) {
      try {
        run(`stellar contract fetch --id ${wasmHash} --network ${network} --out /dev/null`);
        return true;
      } catch {
        return false;
      }
    },
    async rollbackToWasm({ contractId, wasmHash }) {
      return run(
        `stellar contract invoke --id ${contractId} --source ${source} --network ${network} -- upgrade --new_wasm_hash ${wasmHash}`,
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Reporting helpers
// ---------------------------------------------------------------------------

export function formatReadinessReport(report, { json = false } = {}) {
  if (json) return JSON.stringify(report, null, 2);
  const lines = [];
  lines.push("=======================================================");
  lines.push("  PromptHash Deployment Rollback Verification (#1351)");
  lines.push("=======================================================");
  lines.push(`Network:        ${report.network}`);
  lines.push(`Contract:       ${report.contractId}`);
  lines.push(`Current Wasm:   ${report.currentWasmHash ?? "(unknown)"}`);
  lines.push(`Target Wasm:    ${report.targetWasmHash}`);
  lines.push(`Change class:   ${report.changeClass}`);
  lines.push(`Idempotency:    ${report.idempotencyKey}`);
  lines.push("-------------------------------------------------------");
  if (report.canRollback) {
    lines.push("Result: READY TO ROLL BACK");
  } else {
    lines.push(`Result: BLOCKED (${report.blockers.length} blocker(s))`);
  }
  for (const b of report.blockers) {
    lines.push(`  [BLOCKER ${b.code}] ${b.message}`);
    if (b.remediation) lines.push(`           fix: ${b.remediation}`);
  }
  for (const w of report.warnings) {
    lines.push(`  [WARN ${w.code}] ${w.message}`);
  }
  lines.push("-------------------------------------------------------");
  lines.push("Procedure:");
  lines.push(report.procedure);
  return lines.join("\n");
}

export function formatExecutionReport(result, { json = false } = {}) {
  if (json) return JSON.stringify(result, null, 2);
  const lines = [];
  lines.push(`Rollback status: ${result.status.toUpperCase()}`);
  lines.push(`Verified:        ${result.verified}`);
  if (result.hashVerification) lines.push(`Hash check:      ${result.hashVerification}`);
  lines.push(`Attempts:        ${result.attempts}`);
  lines.push(`Idempotency:     ${result.idempotencyKey}`);
  if (result.liveWasmHash) lines.push(`Live Wasm:       ${result.liveWasmHash}`);
  if (result.error) lines.push(`Error:           [${result.error.code}] ${result.error.message}`);
  for (const b of result.blockers ?? []) lines.push(`  [BLOCKER ${b.code}] ${b.message}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function readJsonFile(path, label) {
  if (!existsSync(path)) {
    throw new DeploymentRollbackError("file_not_found", `${label} file not found: ${path}`);
  }
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch (err) {
    throw new DeploymentRollbackError("invalid_json", `${label} file is not valid JSON: ${err.message}`);
  }
}

function parseArgs(argv) {
  const options = { json: false, dryRun: false, permissions: undefined, source: "admin" };
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--json":
        options.json = true;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      case "--manifest":
        options.manifest = argv[++i];
        break;
      case "--rollback-record":
        options.rollbackRecord = argv[++i];
        break;
      case "--actor":
        options.actor = argv[++i];
        break;
      case "--role":
        options.role = argv[++i];
        break;
      case "--permissions":
        options.permissions = argv[++i];
        break;
      case "--source":
        options.source = argv[++i];
        break;
      case "--network":
        options.network = argv[++i];
        break;
      case "--max-attempts":
        options.maxAttempts = Number(argv[++i]);
        break;
      case "--backoff-ms":
        options.backoffMs = Number(argv[++i]);
        break;
      case "--live":
        options.live = true;
        break;
      default:
        if (arg.startsWith("--")) throw new DeploymentRollbackError("unknown_flag", `Unknown flag: ${arg}`);
        positionals.push(arg);
    }
  }
  options.command = positionals[0];
  return options;
}

const HELP_TEXT = `
PromptHash Deployment Rollback Verification (#1351)

Usage:
  node scripts/deployment-rollback.mjs verify  [options]
  node scripts/deployment-rollback.mjs execute [options]
  node scripts/deployment-rollback.mjs self-check

Options:
  --rollback-record <path>  Rollback record JSON (required for verify/execute)
  --manifest <path>         Deployment manifest JSON (optional; supplies defaults)
  --actor <id>              Actor identifier authorizing the rollback
  --role <role>             Actor role (admin | maintainer | release-manager | ...)
  --permissions <csv>       Comma-separated permissions (e.g. deployment:rollback)
  --network <name>          Override network (testnet | mainnet | local)
  --source <alias>          stellar-cli admin identity alias (default: admin)
  --live                    Use the stellar-cli adapter (reads/writes chain)
  --dry-run                 Build + verify the plan without mutating chain state
  --max-attempts <n>        Max transient-error retries (default: 3)
  --backoff-ms <n>          Base backoff between retries in ms (default: 0)
  --json                    Emit machine-readable JSON
  -h, --help                Show this help

Rollback record JSON shape:
  {
    "network": "testnet",
    "contract_id": "C...",
    "live_wasm_hash": "<hash currently live>",
    "previous_wasm_hash": "<hash to roll back to>",
    "change_class": "additive",
    "snapshot_restore_available": false
  }
`;

/** Offline adapter built purely from a rollback record (no chain access). */
function declaredAdapterFromRecord(record = {}) {
  const live = record.live_wasm_hash ?? record.liveWasmHash;
  const blobAvailable = record.target_blob_available ?? record.targetBlobAvailable;
  return {
    async getLiveWasmHash() {
      return live;
    },
    async wasmBlobExists() {
      // Default to "available" unless the record explicitly says otherwise.
      return blobAvailable === undefined ? true : Boolean(blobAvailable);
    },
  };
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

  if (options.command !== "verify" && options.command !== "execute") {
    process.stderr.write(`Unknown command '${options.command}'. Run with --help.\n`);
    return 2;
  }

  if (!options.rollbackRecord) {
    process.stderr.write("--rollback-record <path> is required for verify/execute.\n");
    return 2;
  }

  let plan;
  let record;
  try {
    record = readJsonFile(options.rollbackRecord, "Rollback record");
    const manifest = options.manifest ? readJsonFile(options.manifest, "Manifest") : {};
    if (options.network) record = { ...record, network: options.network };
    plan = buildRollbackPlan({ manifest, rollbackRecord: record });
  } catch (err) {
    process.stderr.write(`[${err.code ?? "error"}] ${err.message}\n`);
    return 1;
  }

  const actor = options.actor
    ? { id: options.actor, role: options.role, permissions: options.permissions }
    : undefined;

  const adapter = options.live
    ? createStellarCliAdapter({ network: plan.network, source: options.source })
    : declaredAdapterFromRecord(record);

  if (options.command === "verify") {
    const report = await verifyRollbackReadiness(plan, { adapter, actor });
    process.stdout.write(`${formatReadinessReport(report, { json: options.json })}\n`);
    return report.canRollback ? 0 : 1;
  }

  const result = await executeRollback(plan, {
    adapter,
    actor,
    dryRun: options.dryRun,
    maxAttempts: options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    backoffMs: options.backoffMs ?? 0,
  });
  process.stdout.write(`${formatExecutionReport(result, { json: options.json })}\n`);
  return result.verified ? 0 : 1;
}

/**
 * Offline coverage of the normal, failure, retry, and authorization paths.
 * Returns 0 if every scenario behaves as expected, 1 otherwise.
 */
export async function runSelfCheck(log = console) {
  const actor = { id: "ops-admin", role: "admin", permissions: new Set(["admin"]) };
  const baseRecord = {
    network: "testnet",
    contract_id: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
    live_wasm_hash: "hash_new",
    previous_wasm_hash: "hash_prev",
    change_class: "additive",
  };

  const scenarios = [];

  // 1. Normal path -> success + verified.
  {
    const plan = buildRollbackPlan({ rollbackRecord: baseRecord });
    const state = { live: "hash_new" };
    const adapter = {
      async getLiveWasmHash() {
        return state.live;
      },
      async wasmBlobExists() {
        return true;
      },
      async rollbackToWasm({ wasmHash }) {
        state.live = wasmHash;
      },
    };
    const result = await executeRollback(plan, { adapter, actor });
    scenarios.push(["normal", result.status === "success" && result.verified]);
  }

  // 2. Failure path -> missing target blob blocks the rollback.
  {
    const plan = buildRollbackPlan({ rollbackRecord: baseRecord });
    const result = await executeRollback(plan, {
      adapter: { async wasmBlobExists() { return false; } },
      actor,
    });
    scenarios.push([
      "failure/target_blob_unavailable",
      result.status === "blocked" && result.blockers.some((b) => b.code === "target_blob_unavailable"),
    ]);
  }

  // 3. Failure path -> incompatible change requires snapshot restore.
  {
    const plan = buildRollbackPlan({
      rollbackRecord: { ...baseRecord, change_class: "incompatible", snapshot_restore_available: false },
    });
    const result = await verifyRollbackReadiness(plan, { adapter: { async wasmBlobExists() { return true; } }, actor });
    scenarios.push([
      "failure/requires_snapshot_restore",
      !result.canRollback && result.blockers.some((b) => b.code === "requires_snapshot_restore"),
    ]);
  }

  // 4. Retry path -> transient error retried, then success.
  {
    const plan = buildRollbackPlan({ rollbackRecord: baseRecord });
    const state = { live: "hash_new", attempts: 0 };
    const adapter = {
      async getLiveWasmHash() {
        return state.live;
      },
      async wasmBlobExists() {
        return true;
      },
      async rollbackToWasm({ wasmHash }) {
        state.attempts += 1;
        if (state.attempts === 1) {
          const err = new Error("RPC timeout");
          err.retryable = true;
          throw err;
        }
        state.live = wasmHash;
      },
    };
    const result = await executeRollback(plan, { adapter, actor, maxAttempts: 3 });
    scenarios.push(["retry/transient_then_success", result.status === "success" && result.attempts === 2]);
  }

  // 5. Retry path -> exhausted retries fail closed.
  {
    const plan = buildRollbackPlan({ rollbackRecord: baseRecord });
    const adapter = {
      async wasmBlobExists() {
        return true;
      },
      async rollbackToWasm() {
        const err = new Error("RPC down");
        err.retryable = true;
        throw err;
      },
    };
    const result = await executeRollback(plan, { adapter, actor, maxAttempts: 2 });
    scenarios.push(["retry/exhausted", result.status === "failed" && result.attempts === 2]);
  }

  // 6. Idempotency -> a prior attempt already reached the target.
  {
    const plan = buildRollbackPlan({ rollbackRecord: baseRecord });
    const result = await executeRollback(plan, {
      adapter: {
        async getLiveWasmHash() {
          return "hash_prev";
        },
        async wasmBlobExists() {
          return true;
        },
      },
      actor,
    });
    scenarios.push(["retry/idempotent_already_at_target", result.status === "already_rolled_back" && result.verified]);
  }

  // 7. Authorization path -> unauthorized actor is blocked.
  {
    const plan = buildRollbackPlan({ rollbackRecord: baseRecord });
    const result = await verifyRollbackReadiness(plan, {
      adapter: { async wasmBlobExists() { return true; } },
      actor: { id: "viewer", role: "viewer", permissions: new Set(["prompts:read"]) },
    });
    scenarios.push(["authorization/denied", !result.canRollback && result.blockers.some((b) => b.code === "unauthorized")]);
  }

  // 8. Authorization path -> permission-only actor is authorized.
  {
    const plan = buildRollbackPlan({ rollbackRecord: baseRecord });
    const result = await verifyRollbackReadiness(plan, {
      adapter: { async wasmBlobExists() { return true; } },
      actor: { id: "release-bot", role: "operator", permissions: new Set([ROLLBACK_PERMISSION]) },
    });
    scenarios.push(["authorization/permission_grant", result.canRollback]);
  }

  let failures = 0;
  log.log("PromptHash deployment rollback self-check:");
  for (const [name, ok] of scenarios) {
    if (!ok) failures += 1;
    log.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);
  }
  if (failures === 0) {
    log.log("All rollback verification scenarios passed.");
    return 0;
  }
  log.error(`${failures} scenario(s) failed.`);
  return 1;
}

// Execute the CLI only when invoked directly (not when imported by tests).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli().then((code) => process.exit(code));
}
