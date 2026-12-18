import { describe, expect, it } from "vitest";
import { MAX_CONTENT_BYTES, validateUntrustedContent } from "../services/failClosedContentValidation";

describe("failClosedContentValidation (#1413)", () => {
  it("accepts clean content", async () => {
    expect(await validateUntrustedContent("Write a haiku about rust.")).toEqual({ accepted: true, failed: [] });
  });

  it("rejects script tags, null bytes, empty and oversized content", async () => {
    expect((await validateUntrustedContent("<script>x</script>")).failed).toContain("no-script-tags");
    expect((await validateUntrustedContent("a\0b")).failed).toContain("no-null-bytes");
    expect((await validateUntrustedContent("   ")).failed).toContain("non-empty");
    expect((await validateUntrustedContent("x".repeat(MAX_CONTENT_BYTES + 1))).failed).toContain("max-size");
  });

  it("rejects non-string input without throwing", async () => {
    for (const bad of [null, undefined, 42, {}, []]) {
      expect((await validateUntrustedContent(bad)).accepted).toBe(false);
    }
  });

  it("fails closed when a check throws or returns a non-true value", async () => {
    const throwing = [{ name: "boom", run: () => { throw new Error("x"); } }];
    const truthy = [{ name: "truthy", run: () => 1 as unknown as boolean }];
    expect(await validateUntrustedContent("ok", throwing)).toEqual({ accepted: false, failed: ["boom"] });
    expect((await validateUntrustedContent("ok", truthy)).accepted).toBe(false);
  });

  it("never accepts when there are no checks", async () => {
    expect((await validateUntrustedContent("ok", [])).accepted).toBe(false);
  });
});
