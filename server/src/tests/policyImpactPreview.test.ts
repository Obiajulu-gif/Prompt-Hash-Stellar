import { describe, expect, it } from "vitest";
import { previewPolicyImpact } from "../services/policyImpactPreview";

const records = [
  { id: "c", visibility: "public" },
  { id: "a", visibility: "private" },
  { id: "b", visibility: "public" },
  { id: "d", visibility: "private" },
];

describe("policyImpactPreview (#1410)", () => {
  it("counts affected records and returns a sorted sample", () => {
    const res = previewPolicyImpact(records, (r) => r.visibility === "public");
    expect(res).toEqual({ evaluated: 4, affected: 2, sample: ["b", "c"], truncated: false, isNoop: false });
  });

  it("bounds the sample and marks truncation", () => {
    const res = previewPolicyImpact(records, () => true, { sampleSize: 2 });
    expect(res.sample).toEqual(["a", "b"]);
    expect(res.truncated).toBe(true);
    expect(res.affected).toBe(4);
  });

  it("reports a no-op and never mutates records", () => {
    const frozen = Object.freeze(records.map((r) => Object.freeze({ ...r })));
    const res = previewPolicyImpact([...frozen], () => false);
    expect(res.isNoop).toBe(true);
    expect(res.sample).toEqual([]);
  });
});
