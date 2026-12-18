import { describe, expect, it } from "vitest";
import { createRateLimitTelemetry } from "../services/rateLimitTelemetry";

function make() {
  let clock = 1_000;
  const t = createRateLimitTelemetry({ windowMs: 100, abuseRatio: 0.5, minRequests: 4, now: () => clock });
  return { t, advance: (ms: number) => void (clock += ms) };
}

describe("rateLimitTelemetry (#1398)", () => {
  it("tracks totals and the limited ratio", () => {
    const { t } = make();
    t.record("a", false);
    t.record("a", true);
    expect(t.stats("a")).toMatchObject({ total: 2, limited: 1, ratio: 0.5, abusive: false });
  });

  it("flags a subject only past minRequests and the abuse ratio", () => {
    const { t } = make();
    for (let i = 0; i < 4; i += 1) t.record("bad", true);
    for (let i = 0; i < 4; i += 1) t.record("good", false);
    t.record("few", true);
    expect(t.abusiveSubjects()).toEqual(["bad"]);
  });

  it("forgets hits outside the window", () => {
    const { t, advance } = make();
    for (let i = 0; i < 4; i += 1) t.record("bad", true);
    advance(101);
    expect(t.stats("bad")).toMatchObject({ total: 0, abusive: false });
    expect(t.abusiveSubjects()).toEqual([]);
  });
});
