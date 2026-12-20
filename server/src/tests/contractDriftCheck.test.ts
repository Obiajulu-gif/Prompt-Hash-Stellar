import { describe, expect, it } from "vitest";
import { checkContractDrift, type ContractShape } from "../services/contractDriftCheck";

const expected: ContractShape = {
  id: { type: "string", required: true },
  price: { type: "number", required: true },
  note: { type: "string" },
};

describe("contractDriftCheck (#1414)", () => {
  it("passes when shapes match", () => {
    expect(checkContractDrift(expected, structuredClone(expected))).toEqual({ breaking: [], compatible: [], ok: true });
  });

  it("treats added optional fields as compatible", () => {
    const res = checkContractDrift(expected, { ...expected, extra: { type: "string" } });
    expect(res).toEqual({ breaking: [], compatible: ["extra: added"], ok: true });
  });

  it("flags removed, retyped and newly required fields as breaking", () => {
    const res = checkContractDrift(expected, {
      id: { type: "number", required: true },
      note: { type: "string", required: true },
      mandatory: { type: "string", required: true },
    });
    expect(res.breaking).toEqual([
      "id: type string -> number",
      "mandatory: new required field",
      "note: optional -> required",
      "price: removed",
    ]);
    expect(res.ok).toBe(false);
  });
});
