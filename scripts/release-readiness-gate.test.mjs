import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  classifyGateFailures,
  evaluateReleaseGate,
  evaluateReleaseGateWithRetry,
  parseException,
  runGateSelfTest,
} from "./release-readiness-gate.mjs";
import {
  checkMigrationPlan,
  checkRollbackPlan,
  checkSmokeResults,
  evaluateReleaseReadiness,
  runSelfTest,
} from "./release-readiness.mjs";

const TEMPLATE = readFileSync(
  resolve(fileURLToPath(new URL("..", import.meta.url)), ".github/pull_request_template.md"),
  "utf8",
);
const tickAll = (body) => body.replace(/- \[ \]/g, "- [x]");

const base = {
  highRisk: true,
  hasMigration: false,
  hasContractChange: false,
  jobs: { checklist: "success", migration: "skipped", contract: "skipped", readiness: "success" },
};

test("normal path: passes fully checked high-risk PR with independent maintainer approval", () => {
  const res = evaluateReleaseGate({
    ...base,
    prBody: tickAll(TEMPLATE),
    authorization: { actor: "author1", approvers: ["maintainer1"], hasAdminScope: true },
  });
  assert.deepEqual(res, { ok: true, failures: [], waived: [] });
});

test("failure path: rejects missing evidence, placeholder tickets, and unknown waiver keys", () => {
  const unchecked = evaluateReleaseGate({ ...base, prBody: TEMPLATE });
  assert.equal(unchecked.ok, false);
  assert.ok(unchecked.failures.length >= 5);

  const placeholder = tickAll(TEMPLATE)
    .replace("- [x] Smoke verification", "- [ ] Smoke verification")
    .replace(/Incident ticket: <!--.*-->/, "Incident ticket: TBD")
    .replace(/Skipped items: <!--.*-->/, "Skipped items: smoke");
  assert.equal(parseException(placeholder).ticket, "");
  assert.equal(evaluateReleaseGate({ ...base, prBody: placeholder }).ok, false);

  const unknownKey = tickAll(TEMPLATE)
    .replace(/Incident ticket: <!--.*-->/, "Incident ticket: INC-500")
    .replace(/Skipped items: <!--.*-->/, "Skipped items: made-up-key");
  const badKeyRes = evaluateReleaseGate({ ...base, prBody: unknownKey });
  assert.equal(badKeyRes.ok, false);
  assert.ok(badKeyRes.failures.some((f) => f.includes('Invalid waiver key: "made-up-key"')));
});

test("authorization path: blocks self-approval and requires two approvals for contract/payout changes", () => {
  const selfOnly = evaluateReleaseGate({
    ...base,
    prBody: tickAll(TEMPLATE),
    authorization: { actor: "alice", approvers: ["alice"] },
  });
  assert.equal(selfOnly.ok, false);
  assert.match(selfOnly.failures[0], /0\/1 independent maintainer/);

  const oneContract = evaluateReleaseGate({
    ...base,
    hasContractChange: true,
    jobs: { ...base.jobs, contract: "success" },
    prBody: tickAll(TEMPLATE),
    authorization: { actor: "alice", approvers: ["bob"] },
  });
  assert.equal(oneContract.ok, false);
  assert.match(oneContract.failures[0], /1\/2 independent maintainer/);

  const twoContract = evaluateReleaseGate({
    ...base,
    hasContractChange: true,
    jobs: { ...base.jobs, contract: "success" },
    prBody: tickAll(TEMPLATE),
    authorization: { actor: "alice", approvers: ["bob", "carol"] },
  });
  assert.equal(twoContract.ok, true);
});

test("retry path: classifies transient job failures and retries transient gate evaluation errors", async () => {
  const timedOut = evaluateReleaseGate({
    ...base,
    hasContractChange: true,
    prBody: tickAll(TEMPLATE),
    jobs: { ...base.jobs, contract: "timed_out" },
  });
  const classified = classifyGateFailures(timedOut);
  assert.equal(classified.retryable.length, 1);
  assert.equal(classified.blocking.length, 0);

  let attempts = 0;
  const recovered = await evaluateReleaseGateWithRetry(
    async () => {
      attempts++;
      if (attempts < 2) throw new Error("transient status API error");
      return { ...base, prBody: tickAll(TEMPLATE) };
    },
    { maxRetries: 2, delayMs: 0 },
  );
  assert.equal(recovered.ok, true);
  assert.equal(recovered.attempts, 2);

  let nonRetryAttempts = 0;
  const nonRetryable = await evaluateReleaseGateWithRetry(
    async () => {
      nonRetryAttempts++;
      const err = new Error("forbidden");
      err.retryable = false;
      throw err;
    },
    { maxRetries: 3, delayMs: 0 },
  );
  assert.equal(nonRetryable.ok, false);
  assert.equal(nonRetryAttempts, 1);
});

test("release-readiness module fails closed on empty smoke layers and runs cross-platform --self-test", () => {
  assert.equal(checkSmokeResults({}).pass, false);
  assert.equal(checkSmokeResults({ api_health: "timeout" }).failures[0].includes("retryable"), true);
  assert.equal(checkMigrationPlan([{ name: "001", hasDown: true, dryRunPassed: true }]).pass, true);
  assert.equal(checkRollbackPlan({ strategy: "flag-disable", commandDocumented: true, tested: true }).pass, true);
  assert.equal(
    evaluateReleaseReadiness({
      migrations: [],
      smoke: { api_health: "pass" },
      rollback: { strategy: "flag-disable", commandDocumented: true, tested: true },
      authorized: { adminScope: true, reason: "release-1363" },
    }).ready,
    true,
  );
  assert.equal(runSelfTest().success, true);
  assert.equal(runGateSelfTest().success, true);

  const gateCli = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./release-readiness-gate.mjs", import.meta.url)), "--self-test"],
    { encoding: "utf8" },
  );
  assert.equal(gateCli.status, 0);
  assert.match(gateCli.stdout, /SELF-TEST PASSED/);

  const readinessCli = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./release-readiness.mjs", import.meta.url)), "--self-test"],
    { encoding: "utf8" },
  );
  assert.equal(readinessCli.status, 0);
  assert.match(readinessCli.stdout, /SELF-TEST PASSED/);
});
