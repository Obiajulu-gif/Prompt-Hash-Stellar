import { describe, expect, it } from "vitest";
import { activeKeys, rotateRing, signingKey, verificationKeys, type RingKey } from "../services/keyRotation";

const old: RingKey = { id: "k1", secret: "s1", notBefore: 0, notAfter: Number.POSITIVE_INFINITY };

describe("keyRotation (#1396)", () => {
  it("signs with the new key and keeps the old one verifiable during the overlap", () => {
    const ring = rotateRing([old], { id: "k2", secret: "s2" }, 1000, 500);
    expect(signingKey(ring, 1000)?.id).toBe("k2");
    expect(activeKeys(ring, 1200).map((k) => k.id)).toEqual(["k2", "k1"]);
    expect(verificationKeys(ring, 1200, "k1")).toHaveLength(1);
  });

  it("retires the old key exactly when the overlap ends", () => {
    const ring = rotateRing([old], { id: "k2", secret: "s2" }, 1000, 500);
    expect(activeKeys(ring, 1499).map((k) => k.id)).toContain("k1");
    expect(activeKeys(ring, 1500).map((k) => k.id)).toEqual(["k2"]);
  });

  it("has no signing key before any key is valid", () => {
    expect(signingKey([{ ...old, notBefore: 10 }], 5)).toBeNull();
  });

  it("rejects duplicate ids and negative overlap and does not mutate the ring", () => {
    const ring = [old];
    expect(() => rotateRing(ring, { id: "k1", secret: "x" }, 1, 1)).toThrow();
    expect(() => rotateRing(ring, { id: "k3", secret: "x" }, 1, -1)).toThrow();
    rotateRing(ring, { id: "k4", secret: "x" }, 1, 1);
    expect(ring).toEqual([old]);
  });
});
