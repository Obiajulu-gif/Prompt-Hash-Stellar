/**
 * Fail-closed validation for untrusted content (#1413).
 * Content is accepted only when every check passes. A check that throws, or
 * returns anything other than an explicit `true`, counts as a rejection, so a
 * broken validator can never let content through.
 */
export interface ContentCheck {
  name: string;
  run: (content: string) => boolean | Promise<boolean>;
}

export interface ValidationVerdict {
  accepted: boolean;
  failed: string[];
}

export const MAX_CONTENT_BYTES = 64 * 1024;

export const baseChecks: ContentCheck[] = [
  { name: "is-string", run: (c) => typeof c === "string" },
  { name: "non-empty", run: (c) => typeof c === "string" && c.trim().length > 0 },
  { name: "max-size", run: (c) => Buffer.byteLength(c, "utf8") <= MAX_CONTENT_BYTES },
  { name: "no-null-bytes", run: (c) => !c.includes("\0") },
  { name: "no-script-tags", run: (c) => !/<\s*script\b/i.test(c) },
];

export async function validateUntrustedContent(
  content: unknown,
  checks: ContentCheck[] = baseChecks,
): Promise<ValidationVerdict> {
  const failed: string[] = [];
  for (const check of checks) {
    try {
      if ((await check.run(content as string)) !== true) failed.push(check.name);
    } catch {
      failed.push(check.name);
    }
    if (typeof content !== "string") break; // later checks assume a string
  }
  return { accepted: failed.length === 0 && checks.length > 0, failed };
}
