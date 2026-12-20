import { describe, expect, it } from "vitest";
import { verifyRunbook, type Runbook } from "../services/runbookVerification";

const now = new Date("2026-06-01");
const good: Runbook = {
  name: "db-failover",
  reviewedAt: "2026-05-01",
  steps: [
    { id: "a", owner: "ops", command: "check-a" },
    { id: "b", owner: "ops", command: "check-b", dependsOn: ["a"] },
  ],
};

describe("runbookVerification (#1415)", () => {
  it("accepts a healthy runbook", () => {
    expect(verifyRunbook(good, { now })).toEqual([]);
  });

  it("flags stale reviews, bad dates and empty runbooks", () => {
    expect(verifyRunbook({ ...good, reviewedAt: "2025-01-01" }, { now })).toContain("runbook review is stale");
    expect(verifyRunbook({ ...good, reviewedAt: "nope" }, { now })).toContain("reviewedAt is not a valid date");
    expect(verifyRunbook({ ...good, steps: [] }, { now })).toContain("runbook has no steps");
  });

  it("flags missing owners, commands, duplicate ids and unknown dependencies", () => {
    const problems = verifyRunbook(
      { ...good, steps: [{ id: "a" }, { id: "a", owner: "o", command: "c", dependsOn: ["ghost"] }] },
      { now },
    );
    expect(problems).toEqual(
      expect.arrayContaining(["a: duplicate step id", "a: missing owner", "a: missing verification command", "a: unknown dependency ghost"]),
    );
  });

  it("detects dependency cycles", () => {
    const cyclic: Runbook = {
      ...good,
      steps: [
        { id: "a", owner: "o", command: "c", dependsOn: ["b"] },
        { id: "b", owner: "o", command: "c", dependsOn: ["a"] },
      ],
    };
    expect(verifyRunbook(cyclic, { now })).toContain("dependency cycle detected");
  });
});
