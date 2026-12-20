import { describe, expect, it } from "vitest";
import { createWebhookVerifier, signWebhook } from "../services/signedWebhookVerification";

const SECRET = "whsec_test";
function setup(start = 1_000_000) {
  let clock = start;
  const verify = createWebhookVerifier({ secret: SECRET, toleranceSec: 300, now: () => clock });
  return { verify, advance: (s: number) => void (clock += s), at: () => clock };
}

describe("signedWebhookVerification (#1399)", () => {
  it("accepts a fresh, correctly signed request", () => {
    const { verify, at } = setup();
    const body = '{"a":1}';
    expect(verify(at(), body, signWebhook(SECRET, at(), body))).toEqual({ ok: true });
  });

  it("rejects a replay of the same signature", () => {
    const { verify, at } = setup();
    const sig = signWebhook(SECRET, at(), "x");
    expect(verify(at(), "x", sig)).toEqual({ ok: true });
    expect(verify(at(), "x", sig)).toEqual({ ok: false, reason: "replayed" });
  });

  it("rejects stale and future timestamps at the tolerance boundary", () => {
    const { verify, at } = setup();
    const t = at();
    expect(verify(t - 300, "b", signWebhook(SECRET, t - 300, "b")).ok).toBe(true);
    expect(verify(t - 301, "b", signWebhook(SECRET, t - 301, "b"))).toEqual({ ok: false, reason: "stale_timestamp" });
    expect(verify(t + 301, "b", signWebhook(SECRET, t + 301, "b"))).toEqual({ ok: false, reason: "stale_timestamp" });
  });

  it("rejects tampered bodies, wrong secrets and malformed signatures", () => {
    const { verify, at } = setup();
    expect(verify(at(), "tampered", signWebhook(SECRET, at(), "orig"))).toEqual({ ok: false, reason: "bad_signature" });
    expect(verify(at(), "b", signWebhook("other", at(), "b"))).toEqual({ ok: false, reason: "bad_signature" });
    expect(verify(at(), "b", "zz")).toEqual({ ok: false, reason: "bad_signature" });
    expect(verify(1.5, "b", "00")).toEqual({ ok: false, reason: "bad_timestamp" });
  });
});
