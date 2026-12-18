import { describe, expect, it } from "vitest";
import { issueReceipt, verifyReceiptChain, type AdminReceipt } from "../services/adminActionReceipt";

function chain(): AdminReceipt[] {
  const a = issueReceipt(null, { actor: "ops1", action: "ban", target: "u1", at: new Date("2026-01-01") });
  const b = issueReceipt(a, { actor: "ops1", action: "unban", target: "u1", at: new Date("2026-01-02") });
  const c = issueReceipt(b, { actor: "ops2", action: "ban", target: "u2", at: new Date("2026-01-03") });
  return [a, b, c];
}

describe("adminActionReceipt (#1412)", () => {
  it("verifies an intact chain", () => {
    expect(verifyReceiptChain(chain())).toBeNull();
  });

  it("detects an edited receipt", () => {
    const receipts = chain();
    receipts[1] = { ...receipts[1], target: "someone-else" };
    expect(verifyReceiptChain(receipts)).toBe(2);
  });

  it("detects a removed receipt", () => {
    const receipts = chain();
    receipts.splice(1, 1);
    expect(verifyReceiptChain(receipts)).toBe(3);
  });

  it("redacts sensitive params and is deterministic", () => {
    const at = new Date("2026-01-01");
    const r1 = issueReceipt(null, { actor: "a", action: "x", target: "t", at, params: { apiKey: "sk-123", n: 1 } });
    const r2 = issueReceipt(null, { actor: "a", action: "x", target: "t", at, params: { n: 1, apiKey: "sk-123" } });
    expect(r1.params).toEqual({ apiKey: "[redacted]", n: 1 });
    expect(r1.hash).toBe(r2.hash);
  });
});
