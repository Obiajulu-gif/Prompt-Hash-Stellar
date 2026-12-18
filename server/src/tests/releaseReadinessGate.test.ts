/**
 * Tests for the release readiness gate (Issue #1002).
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import path from "path";
// @ts-expect-error -- untyped ESM script, executed directly in CI
import {
  classifyGateFailures,
  evaluateReleaseGate,
  evaluateReleaseGateWithRetry,
  runGateSelfTest,
} from "../../../scripts/release-readiness-gate.mjs";

const TEMPLATE = readFileSync(path.resolve(__dirname, "../../../.github/pull_request_template.md"), "utf8");
const tickAll = (body: string) => body.replace(/- \[ \]/g, "- [x]");

const base = {
  highRisk: true,
  hasMigration: false,
  hasContractChange: false,
  jobs: { checklist: "success", migration: "skipped", contract: "skipped", readiness: "success" },
};

describe("evaluateReleaseGate", () => {
  it("passes non-high-risk changes untouched", () => {
    expect(evaluateReleaseGate({ ...base, highRisk: false, prBody: "" }).ok).toBe(true);
  });

  it("fails closed when high-risk detection did not succeed", () => {
    const r = evaluateReleaseGate({ ...base, highRisk: false, detectResult: "failure", prBody: "" });
    expect(r).toEqual({ ok: false, failures: ["High-risk detection job failure."], waived: [] });
  });

  it("passes a fully checked PR template", () => {
    const r = evaluateReleaseGate({ ...base, prBody: tickAll(TEMPLATE) });
    expect(r).toEqual({ ok: true, failures: [], waived: [] });
  });

  it("blocks an unchecked template, naming each missing piece of evidence", () => {
    const r = evaluateReleaseGate({ ...base, prBody: TEMPLATE });
    expect(r.ok).toBe(false);
    for (const key of ["smoke", "security", "rollback-plan", "rollback-rehearsal", "recovery-evidence"]) {
      expect(r.failures.some((f: string) => f.includes(`(${key})`))).toBe(true);
    }
  });

  it("requires migration evidence and a successful dry-run job when migrations change", () => {
    const body = tickAll(TEMPLATE).replace("- [x] Schema migration dry-run", "- [ ] Schema migration dry-run");
    const r = evaluateReleaseGate({ ...base, hasMigration: true, prBody: body });
    expect(r.failures).toEqual([
      "Migration dry-run job did not run (result: skipped).",
      expect.stringContaining("(migration-dry-run)"),
    ]);
  });

  it("treats a failed or cancelled job as blocking", () => {
    const r = evaluateReleaseGate({
      ...base,
      hasContractChange: true,
      prBody: tickAll(TEMPLATE),
      jobs: { ...base.jobs, contract: "cancelled" },
    });
    expect(r.failures).toEqual(["Contract upgrade preflight job cancelled."]);
  });

  it("blocks when the readiness self-test (#1047) failed or did not run", () => {
    const failed = evaluateReleaseGate({ ...base, prBody: tickAll(TEMPLATE), jobs: { ...base.jobs, readiness: "failure" } });
    expect(failed.failures).toEqual(["Readiness self-test job failure."]);
    const missing = evaluateReleaseGate({ ...base, prBody: tickAll(TEMPLATE), jobs: { ...base.jobs, readiness: undefined } });
    expect(missing.failures).toEqual(["Readiness self-test job did not run (result: missing)."]);
  });

  it("allows waivers only with an incident ticket", () => {
    const body = tickAll(TEMPLATE)
      .replace("- [x] Smoke verification", "- [ ] Smoke verification")
      .replace(/Skipped items: <!--.*-->/, "Skipped items: smoke");
    expect(evaluateReleaseGate({ ...base, prBody: body }).ok).toBe(false);

    const withTicket = body.replace(/Incident ticket: <!--.*-->/, "Incident ticket: https://example.test/INC-42");
    expect(evaluateReleaseGate({ ...base, prBody: withTicket })).toEqual({ ok: true, failures: [], waived: ["smoke"] });
  });

  it("requires recovery evidence unless an incident waiver names the item", () => {
    const body = tickAll(TEMPLATE).replace(
      "- [x] Recovery evidence linked",
      "- [ ] Recovery evidence linked",
    );
    expect(evaluateReleaseGate({ ...base, prBody: body }).failures).toContain(
      'Missing evidence: "Recovery evidence linked" (recovery-evidence) is not checked.',
    );

    const waived = body
      .replace(/Incident ticket: <!--.*-->/, "Incident ticket: https://example.test/INC-43")
      .replace(/Skipped items: <!--.*-->/, "Skipped items: recovery-evidence");
    expect(evaluateReleaseGate({ ...base, prBody: waived })).toEqual({
      ok: true,
      failures: [],
      waived: ["recovery-evidence"],
    });
  });

  it("rejects placeholder incident tickets and unknown waiver keys (#1363)", () => {
    const placeholder = tickAll(TEMPLATE)
      .replace("- [x] Smoke verification", "- [ ] Smoke verification")
      .replace(/Incident ticket: <!--.*-->/, "Incident ticket: TBD")
      .replace(/Skipped items: <!--.*-->/, "Skipped items: smoke");
    expect(evaluateReleaseGate({ ...base, prBody: placeholder }).ok).toBe(false);

    const unknownKey = tickAll(TEMPLATE)
      .replace(/Incident ticket: <!--.*-->/, "Incident ticket: INC-99")
      .replace(/Skipped items: <!--.*-->/, "Skipped items: unknown-key");
    const r = evaluateReleaseGate({ ...base, prBody: unknownKey });
    expect(r.ok).toBe(false);
    expect(r.failures.some((f: string) => f.includes('Invalid waiver key: "unknown-key"'))).toBe(true);
  });

  it("enforces independent maintainer approvals and waiver authorization when supplied (#1363)", () => {
    const selfApproved = evaluateReleaseGate({
      ...base,
      prBody: tickAll(TEMPLATE),
      authorization: { actor: "alice", approvers: ["alice"] },
    });
    expect(selfApproved.ok).toBe(false);
    expect(selfApproved.failures[0]).toMatch(/0\/1 independent maintainer/);

    const contractOneApproval = evaluateReleaseGate({
      ...base,
      hasContractChange: true,
      jobs: { ...base.jobs, contract: "success" },
      prBody: tickAll(TEMPLATE),
      authorization: { actor: "alice", approvers: ["bob"] },
    });
    expect(contractOneApproval.ok).toBe(false);
    expect(contractOneApproval.failures[0]).toMatch(/1\/2 independent maintainer/);

    const contractTwoApprovals = evaluateReleaseGate({
      ...base,
      hasContractChange: true,
      jobs: { ...base.jobs, contract: "success" },
      prBody: tickAll(TEMPLATE),
      authorization: { actor: "alice", approvers: ["bob", "carol"] },
    });
    expect(contractTwoApprovals.ok).toBe(true);
  });

  it("classifies retryable job failures and retries transient gate evaluation errors (#1363)", async () => {
    const r = evaluateReleaseGate({
      ...base,
      hasContractChange: true,
      prBody: tickAll(TEMPLATE),
      jobs: { ...base.jobs, contract: "timed_out" },
    });
    const classified = classifyGateFailures(r);
    expect(classified.retryable).toHaveLength(1);
    expect(classified.blocking).toHaveLength(0);

    let tries = 0;
    const retried = await evaluateReleaseGateWithRetry(
      async () => {
        tries++;
        if (tries < 2) throw new Error("transient GitHub API 503");
        return { ...base, prBody: tickAll(TEMPLATE) };
      },
      { maxRetries: 2, delayMs: 0 },
    );
    expect(retried.ok).toBe(true);
    expect(retried.attempts).toBe(2);

    const selfTest = runGateSelfTest();
    expect(selfTest.success).toBe(true);
  });
});
