#!/usr/bin/env node

/**
 * Release readiness gate (Issue #1002).
 *
 * Blocks a high-risk release when migration, security, smoke-test or rollback
 * evidence is missing — not just when a job failed. A job that was skipped
 * while its path was touched counts as missing.
 *
 * Inputs (env, as set by .github/workflows/release-readiness.yml):
 *   PR_BODY, HIGH_RISK, HAS_MIGRATION, HAS_CONTRACT_CHANGE,
 *   CHECKLIST_RESULT, MIGRATION_RESULT, CONTRACT_RESULT, READINESS_RESULT
 *
 * Local use:
 *   PR_BODY="$(cat body.md)" HIGH_RISK=true CHECKLIST_RESULT=success READINESS_RESULT=success node scripts/release-readiness-gate.mjs
 *
 * A checklist item may be skipped only through the PR template's Exception
 * block: an "Incident ticket:" value plus the item's key in "Skipped items:".
 */

import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** key → checklist text fragment that must appear as a ticked box. */
export const REQUIRED_EVIDENCE = {
  smoke: "Smoke verification passes",
  security: "Security checks pass",
  "rollback-plan": "Rollback plan described",
  "rollback-rehearsal": "Rollback rehearsed",
  "recovery-evidence": "Recovery evidence linked",
};

export const MIGRATION_EVIDENCE = {
  "migration-dry-run": "Schema migration dry-run passes",
  "migration-reversible": "No irreversible data transforms",
};

export const ALL_EVIDENCE_KEYS = new Set([
  ...Object.keys(REQUIRED_EVIDENCE),
  ...Object.keys(MIGRATION_EVIDENCE),
]);

const PLACEHOLDER_TICKET = /^(tbd|n\/?a|none|todo|pending|-+|_+)$/i;

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isTicked(body, fragment) {
  return new RegExp(`^\\s*[-*]\\s*\\[[xX]\\]\\s*${escapeRegExp(fragment)}`, "m").test(body);
}

/** Strip HTML comments so template placeholders never count as values. */
function fieldValue(body, label) {
  const line = body.replace(/<!--[\s\S]*?-->/g, "").match(new RegExp(`^${label}:(.*)$`, "m"));
  return line ? line[1].trim() : "";
}

export function parseException(body) {
  const rawTicket = fieldValue(body, "Incident ticket");
  const ticket = rawTicket && !PLACEHOLDER_TICKET.test(rawTicket) ? rawTicket : "";
  const skipped = fieldValue(body, "Skipped items")
    .split(/[,\s]+/)
    .filter(Boolean);
  return { ticket, skipped: ticket ? skipped : [] };
}

/**
 * @returns {{ ok: boolean, failures: string[], waived: string[] }}
 */
export function evaluateReleaseGate(input) {
  const failures = [];
  const waived = [];
  // Fail closed: if path detection itself broke we cannot know the risk level.
  if (input.detectResult && input.detectResult !== "success") {
    return { ok: false, failures: [`High-risk detection job ${input.detectResult}.`], waived };
  }
  if (!input.highRisk) return { ok: true, failures, waived };

  const body = input.prBody ?? "";
  const exception = parseException(body);

  const jobOk = (name, result, required) => {
    if (result === "failure" || result === "cancelled" || result === "timed_out") {
      failures.push(`${name} job ${result}.`);
    } else if (required && result !== "success") {
      failures.push(`${name} job did not run (result: ${result || "missing"}).`);
    }
  };
  jobOk("Checklist", input.jobs?.checklist, true);
  jobOk("Migration dry-run", input.jobs?.migration, input.hasMigration);
  jobOk("Contract upgrade preflight", input.jobs?.contract, input.hasContractChange);
  // Runs on every PR (scripts/release-readiness.mjs --self-test, #1047).
  jobOk("Readiness self-test", input.jobs?.readiness, true);

  for (const key of exception.skipped) {
    if (!ALL_EVIDENCE_KEYS.has(key)) {
      failures.push(`Invalid waiver key: "${key}" is not a recognized gate evidence key.`);
    }
  }

  const required = { ...REQUIRED_EVIDENCE, ...(input.hasMigration ? MIGRATION_EVIDENCE : {}) };
  for (const [key, fragment] of Object.entries(required)) {
    if (isTicked(body, fragment)) continue;
    if (exception.skipped.includes(key)) waived.push(key);
    else failures.push(`Missing evidence: "${fragment}" (${key}) is not checked.`);
  }

  // Optional authorization checks (maintainer approvals, anti-self-approval, waiver scope).
  if (input.authorization) {
    const actor = String(input.authorization.actor ?? "").trim().toLowerCase();
    const approvers = Array.isArray(input.authorization.approvers)
      ? [...new Set(input.authorization.approvers.map((a) => String(a).trim().toLowerCase()).filter(Boolean))]
      : [];
    const independentApprovers = approvers.filter((a) => !actor || a !== actor);
    const defaultRequired = input.hasContractChange || input.hasPayoutChange ? 2 : 1;
    const requiredApprovals = input.authorization.requiredApprovals ?? defaultRequired;

    if (independentApprovers.length < requiredApprovals) {
      failures.push(
        `Authorization failed: ${independentApprovers.length}/${requiredApprovals} independent maintainer approval(s) provided.`,
      );
    }
    if (waived.length > 0 && !input.authorization.hasAdminScope && independentApprovers.length === 0) {
      failures.push("Authorization failed: incident waivers require admin scope or independent maintainer approval.");
    }
  }

  return { ok: failures.length === 0, failures, waived };
}

/**
 * Partition gate failures into retryable (transient CI cancellations/timeouts)
 * vs blocking (missing evidence, authorization failure, failed checks).
 */
export function classifyGateFailures(result) {
  const retryable = [];
  const blocking = [];
  for (const failure of result?.failures ?? []) {
    if (/job (cancelled|timed_out)\./i.test(failure)) retryable.push(failure);
    else blocking.push(failure);
  }
  return { retryable, blocking };
}

/**
 * Execute a gate input fetcher + evaluation with bounded retries for transient
 * infrastructure failures. Fails closed if retries are exhausted or on
 * non-retryable errors.
 */
export async function evaluateReleaseGateWithRetry(fetchInput, { maxRetries = 2, delayMs = 0 } = {}) {
  let attempts = 0;
  let lastError;
  const boundedRetries = Math.max(0, Math.min(5, Number.isInteger(maxRetries) ? maxRetries : 2));
  for (let i = 0; i <= boundedRetries; i++) {
    attempts = i + 1;
    try {
      const input = await fetchInput(i);
      const result = evaluateReleaseGate(input);
      return { ...result, attempts, classification: classifyGateFailures(result) };
    } catch (err) {
      lastError = err;
      if (err?.retryable === false || i >= boundedRetries) {
        return {
          ok: false,
          failures: [`Gate evaluation failed after ${attempts} attempt(s): ${err?.message ?? "unknown error"}`],
          waived: [],
          attempts,
          classification: {
            retryable: err?.retryable === false ? [] : [`${err?.message ?? "unknown error"}`],
            blocking: err?.retryable === false ? [`${err?.message ?? "unknown error"}`] : [],
          },
        };
      }
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
    }
  }
  return {
    ok: false,
    failures: [`Gate evaluation failed: ${lastError?.message ?? "unknown error"}`],
    waived: [],
    attempts,
    classification: { retryable: [], blocking: [`${lastError?.message ?? "unknown error"}`] },
  };
}

export function runGateSelfTest() {
  const fullBody = [
    "- [x] Smoke verification passes",
    "- [x] Security checks pass",
    "- [x] Rollback plan described",
    "- [x] Rollback rehearsed",
    "- [x] Recovery evidence linked",
  ].join("\n");
  const baseJobs = { checklist: "success", migration: "skipped", contract: "skipped", readiness: "success" };

  const cases = [
    {
      name: "normal",
      expectOk: true,
      result: evaluateReleaseGate({
        highRisk: true,
        prBody: fullBody,
        jobs: baseJobs,
        authorization: { actor: "author1", approvers: ["maint1"], hasAdminScope: true },
      }),
    },
    {
      name: "missing-evidence",
      expectOk: false,
      result: evaluateReleaseGate({ highRisk: true, prBody: "", jobs: baseJobs }),
    },
    {
      name: "self-approval-denied",
      expectOk: false,
      result: evaluateReleaseGate({
        highRisk: true,
        prBody: fullBody,
        jobs: baseJobs,
        authorization: { actor: "author1", approvers: ["author1"] },
      }),
    },
    {
      name: "retryable-cancelled-job",
      expectOk: false,
      result: evaluateReleaseGate({
        highRisk: true,
        hasContractChange: true,
        prBody: fullBody,
        jobs: { ...baseJobs, contract: "cancelled" },
      }),
    },
    {
      name: "waiver-with-ticket",
      expectOk: true,
      result: evaluateReleaseGate({
        highRisk: true,
        prBody: `${fullBody.replace("- [x] Smoke verification passes", "- [ ] Smoke verification passes")}\nIncident ticket: INC-1363\nSkipped items: smoke`,
        jobs: baseJobs,
        authorization: { actor: "author1", approvers: ["maint1"], hasAdminScope: true },
      }),
    },
  ];

  const results = cases.map((c) => ({
    name: c.name,
    expectOk: c.expectOk,
    ok: c.result.ok,
    passed: c.result.ok === c.expectOk,
    failures: c.result.failures,
    waived: c.result.waived,
  }));
  return { success: results.every((r) => r.passed), results };
}

function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has("--self-test")) {
    const report = runGateSelfTest();
    if (args.has("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log("Release readiness gate self-test");
      for (const r of report.results) {
        console.log(`${r.passed ? "PASS" : "FAIL"} [${r.name}] ok=${r.ok}${r.failures.length ? ` - ${r.failures.join("; ")}` : ""}`);
      }
      console.log(report.success ? "SELF-TEST PASSED" : "SELF-TEST FAILED");
    }
    return report.success ? 0 : 1;
  }

  const env = process.env;
  const approvers = env.GATE_APPROVERS
    ? env.GATE_APPROVERS.split(",").map((s) => s.trim()).filter(Boolean)
    : undefined;
  const authorization = approvers || env.GATE_ACTOR || env.GATE_ADMIN_SCOPE
    ? {
        actor: env.GATE_ACTOR,
        approvers: approvers ?? [],
        hasAdminScope: env.GATE_ADMIN_SCOPE === "true",
        requiredApprovals: env.REQUIRED_APPROVALS ? Number(env.REQUIRED_APPROVALS) : undefined,
      }
    : undefined;

  const result = evaluateReleaseGate({
    prBody: env.PR_BODY,
    detectResult: env.DETECT_RESULT,
    highRisk: env.HIGH_RISK === "true",
    hasMigration: env.HAS_MIGRATION === "true",
    hasContractChange: env.HAS_CONTRACT_CHANGE === "true",
    hasPayoutChange: env.HAS_PAYOUT_CHANGE === "true",
    authorization,
    jobs: {
      checklist: env.CHECKLIST_RESULT,
      migration: env.MIGRATION_RESULT,
      contract: env.CONTRACT_RESULT,
      readiness: env.READINESS_RESULT,
    },
  });

  if (args.has("--json")) {
    console.log(JSON.stringify({ ...result, classification: classifyGateFailures(result) }, null, 2));
    return result.ok ? 0 : 1;
  }

  if (result.ok && env.HIGH_RISK !== "true") {
    console.log("✅ Not a high-risk change. Release readiness gate passed.");
    return 0;
  }
  for (const key of result.waived) console.log(`⚠️  Waived by exception: ${key}`);
  if (result.ok) {
    console.log("✅ Release readiness gate passed.");
    return 0;
  }
  for (const f of result.failures) console.log(`❌ ${f}`);
  console.log("\nFix the items above before merging. See docs/RELEASE_READINESS_CHECKLIST.md.");
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
