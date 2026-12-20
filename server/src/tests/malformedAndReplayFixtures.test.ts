import { describe, it, expect } from "vitest";
import {
  evaluateSecurityFixture,
  loadMalformedPayloadFixtures,
  loadReplayAttackFixtures,
  validateInboundPayload,
} from "../services/securityPayloadFixtures";

describe("Malformed Payload and Replay Attack Fixtures (Issue #1119)", () => {
  it("loads and rejects every malformed payload fixture with zero side effects", async () => {
    const file = await loadMalformedPayloadFixtures();
    expect(file.schemaVersion).toBe("1.0.0");
    expect(file.fixtures.length).toBeGreaterThanOrEqual(8);

    for (const fixture of file.fixtures) {
      const outcome = evaluateSecurityFixture(fixture);
      expect(outcome.finalStatus, `fixture ${fixture.id}`).toBe(
        fixture.expectedStatus,
      );
      expect(outcome.finalReasonCode, `fixture ${fixture.id}`).toBe(
        fixture.expectedReasonCode,
      );
      expect(outcome.sideEffectCount, `fixture ${fixture.id}`).toBe(0);
    }
  });

  it("loads and verifies every replay attack, tampering, authorization, and retry fixture", async () => {
    const file = await loadReplayAttackFixtures();
    expect(file.schemaVersion).toBe("1.0.0");
    expect(file.fixtures.length).toBeGreaterThanOrEqual(9);

    for (const fixture of file.fixtures) {
      const outcome = evaluateSecurityFixture(fixture);
      expect(outcome.finalStatus, `fixture ${fixture.id}`).toBe(
        fixture.expectedStatus,
      );
      if (fixture.expectedReasonCode) {
        expect(outcome.finalReasonCode, `fixture ${fixture.id}`).toBe(
          fixture.expectedReasonCode,
        );
      }
      if (fixture.expectedSideEffects !== undefined) {
        expect(outcome.sideEffectCount, `fixture ${fixture.id}`).toBe(
          fixture.expectedSideEffects,
        );
      }
    }
  });

  it("distinguishes duplicate replay of processed event from legitimate retry after transient failure", async () => {
    const file = await loadReplayAttackFixtures();
    const dupFixture = file.fixtures.find((f) => f.id === "replay-exact-duplicate")!;
    const retryFixture = file.fixtures.find(
      (f) => f.id === "legitimate-retry-after-transient-failure",
    )!;

    const dupResult = evaluateSecurityFixture(dupFixture);
    expect(dupResult.deliveries.map((d) => d.status)).toEqual([
      "processed",
      "rejected_replay",
      "rejected_replay",
    ]);
    expect(dupResult.sideEffectCount).toBe(1);

    const retryResult = evaluateSecurityFixture(retryFixture);
    expect(retryResult.deliveries.map((d) => d.status)).toEqual([
      "transient_failure",
      "processed",
    ]);
    expect(retryResult.sideEffectCount).toBe(1);
  });

  it("rejects prototype pollution keys even when nested deeply in arrays or objects", () => {
    const nestedProto = JSON.stringify({
      promptId: "p1",
      buyer: "GUSER1",
      items: [{ ok: true }, { constructor: { prototype: { admin: true } } }],
    });
    const res = validateInboundPayload(nestedProto, "prompt.purchased");
    expect(res).toEqual({ ok: false, reasonCode: "FORBIDDEN_KEY" });
  });
});
