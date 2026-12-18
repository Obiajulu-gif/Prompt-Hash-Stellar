import { describe, expect, it } from "vitest";
import { problemCategories, toProblemDetails } from "../services/problemDetailsTaxonomy";

describe("problemDetailsTaxonomy (#1394)", () => {
  it("gives every category a distinct status", () => {
    const statuses = problemCategories().map((c) => toProblemDetails(c).status);
    expect(new Set(statuses).size).toBe(statuses.length);
  });

  it("builds a body with a stable type URI and optional fields", () => {
    expect(toProblemDetails("rate_limited", { detail: "slow down", instance: "/x", code: "RL" })).toMatchObject({
      type: "https://prompthash.example/problems/rate-limited",
      status: 429,
      retryable: true,
      detail: "slow down",
      instance: "/x",
      code: "RL",
    });
  });

  it("falls back to internal for unknown or prototype categories and hides 5xx detail", () => {
    expect(toProblemDetails("nope", { detail: "stack" })).toMatchObject({ status: 500 });
    expect(toProblemDetails("nope", { detail: "stack" }).detail).toBeUndefined();
    expect(toProblemDetails("constructor").status).toBe(500);
  });
});
