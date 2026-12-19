/**
 * Audit-grade admin action receipts (#1412).
 * A receipt binds actor, action, target and time to a SHA-256 digest of its
 * canonical form, chained to the previous receipt, so editing or removing a
 * receipt breaks verification. Secrets are never stored: only a redacted copy
 * of the parameters is included.
 */
import { createHash } from "node:crypto";

export interface AdminReceipt {
  seq: number;
  actor: string;
  action: string;
  target: string;
  at: string;
  params: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

const SENSITIVE = /secret|token|password|key|authorization/i;
const GENESIS = "0".repeat(64);

function redact(params: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(params)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, SENSITIVE.test(k) ? "[redacted]" : v]),
  );
}

function digest(r: Omit<AdminReceipt, "hash">): string {
  return createHash("sha256")
    .update(JSON.stringify([r.seq, r.actor, r.action, r.target, r.at, r.params, r.prevHash]))
    .digest("hex");
}

export function issueReceipt(
  previous: AdminReceipt | null,
  input: { actor: string; action: string; target: string; params?: Record<string, unknown>; at?: Date },
): AdminReceipt {
  const body = {
    seq: (previous?.seq ?? 0) + 1,
    actor: input.actor,
    action: input.action,
    target: input.target,
    at: (input.at ?? new Date()).toISOString(),
    params: redact(input.params ?? {}),
    prevHash: previous?.hash ?? GENESIS,
  };
  return { ...body, hash: digest(body) };
}

/** Returns the seq of the first broken receipt, or null when the chain is intact. */
export function verifyReceiptChain(receipts: AdminReceipt[]): number | null {
  let prev = GENESIS;
  for (let i = 0; i < receipts.length; i += 1) {
    const { hash, ...body } = receipts[i];
    if (body.seq !== i + 1 || body.prevHash !== prev || digest(body) !== hash) return receipts[i].seq;
    prev = hash;
  }
  return null;
}
