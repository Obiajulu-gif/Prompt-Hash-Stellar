import { describe, expect, it } from "vitest";
import { reconcileProjection } from "../services/projectionReconciliationReport";

describe("projectionReconciliationReport (#1397)", () => {
  const source = [
    { id: "1", price: 5, title: "a" },
    { id: "2", price: 7, title: "b" },
    { id: "3", price: 9, title: "c" },
  ];

  it("reports a consistent projection", () => {
    expect(reconcileProjection(source, structuredClone(source), ["price", "title"])).toEqual({
      checked: 3, missing: [], orphaned: [], divergent: [], consistent: true,
    });
  });

  it("finds missing, orphaned and divergent records deterministically", () => {
    const projection = [
      { id: "2", price: 8, title: "b" },
      { id: "3", price: 9, title: "changed" },
      { id: "9", price: 1, title: "ghost" },
    ];
    const report = reconcileProjection(source, projection, ["price", "title"]);
    expect(report.missing).toEqual(["1"]);
    expect(report.orphaned).toEqual(["9"]);
    expect(report.divergent).toEqual([
      { id: "2", fields: ["price"] },
      { id: "3", fields: ["title"] },
    ]);
    expect(report.consistent).toBe(false);
  });

  it("does not mutate its inputs", () => {
    const frozen = Object.freeze(source.map((s) => Object.freeze({ ...s })));
    expect(() => reconcileProjection(frozen as never, [], ["price"])).not.toThrow();
  });
});
