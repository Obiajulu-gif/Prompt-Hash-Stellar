/**
 * Permission-Aware Export with Field Redaction (Issue #1117).
 *
 * Complements `exportService.ts` and `auditExportRedaction.ts` with a
 * generalized, permission-aware export pipeline for marketplace records
 * (prompts, purchases, payouts, lifecycle history):
 *
 * - Enforces role & scope authorization before reading or serializing records.
 * - Applies deterministic field-level redaction, pseudonymization, or removal
 *   based on caller permissions and requested profile.
 * - Never silently downgrades an unauthorized profile request (explicit 403).
 * - Always strips defense-in-depth secret fields regardless of caller role.
 * - Supports idempotent retries and atomic rollback of partial artifacts on failure.
 * - Produces a canonical SHA-256 checksum and redaction manifest for verification.
 */

import { createHash } from "node:crypto";
import { canonicalJson } from "./canonicalSerialization";

export type ExportRole =
  | "owner"
  | "support_readonly"
  | "compliance_auditor"
  | "admin"
  | "external_partner";

export type ExportRedactionProfile =
  | "external_minimal"
  | "support_redacted"
  | "compliance_pseudonymized"
  | "owner_full"
  | "admin_full";

export const EXPORT_SCOPES_PERMISSION = {
  READ: "exports:read",
  WRITE: "exports:write",
  PII: "exports:pii",
  FINANCIAL: "exports:financial",
  FULL: "exports:full",
} as const;

export const REDACTED_MARKER = "[REDACTED]";
const PSEUDONYM_PREFIX = "pseud_";
const PSEUDONYM_DOMAIN = "prompthash-export-v1:";

/**
 * Defense-in-depth secret fields that MUST NEVER appear in any export output,
 * even for `owner_full` or `admin_full` profiles.
 */
export const NEVER_EXPORT_SECRET_FIELDS: ReadonlySet<string> = new Set([
  "encryptedPrompt",
  "privateKey",
  "secretKey",
  "apiSecret",
  "sessionToken",
  "passwordHash",
  "signingSecret",
]);

/** Fields treated as PII / direct identifiers. */
export const PII_FIELDS: ReadonlySet<string> = new Set([
  "ownerWallet",
  "buyerWallet",
  "email",
  "clientIp",
  "ipAddress",
]);

/** Fields treated as sensitive financial details. */
export const FINANCIAL_FIELDS: ReadonlySet<string> = new Set([
  "payoutAmountStroops",
  "platformFeeStroops",
  "taxId",
  "bankAccountRef",
]);

/** Owner-only integrity fields (excluded from non-owner exports unless admin_full). */
export const OWNER_INTEGRITY_FIELDS: ReadonlySet<string> = new Set([
  "contentHash",
  "internalNotes",
]);

export interface ExportCallerPrincipal {
  actorId: string;
  role: ExportRole;
  scopes: readonly string[];
}

export interface PermissionAwareExportRequest {
  idempotencyKey: string;
  targetUserId: string;
  caller: ExportCallerPrincipal;
  profile: ExportRedactionProfile;
  records: readonly Record<string, unknown>[];
  /** Optional simulated or real sink hook (e.g. object store write) for retry/rollback testing. */
  persistArtifact?: (artifact: PermissionAwareExportArtifact) => void | Promise<void>;
  /** Optional cleanup hook invoked when persistence fails partway. */
  rollbackArtifact?: (exportId: string) => void | Promise<void>;
}

export interface RedactionManifest {
  schemaVersion: "2.0.0";
  profile: ExportRedactionProfile;
  callerRole: ExportRole;
  redactedFields: string[];
  pseudonymizedFields: string[];
  droppedSecretFields: string[];
  recordCount: number;
}

export interface PermissionAwareExportArtifact {
  exportId: string;
  idempotencyKey: string;
  targetUserId: string;
  status: "completed" | "failed";
  manifest: RedactionManifest;
  records: Record<string, unknown>[];
  integrityChecksum: string;
}

export type PermissionExportErrorCode =
  | "EXPORT_UNAUTHORIZED"
  | "EXPORT_PROFILE_FORBIDDEN"
  | "EXPORT_INVALID_REQUEST"
  | "EXPORT_PERSISTENCE_FAILED";

export class PermissionAwareExportError extends Error {
  constructor(
    readonly code: PermissionExportErrorCode,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "PermissionAwareExportError";
  }
}

export function deterministicPseudonym(field: string, value: string): string {
  const digest = createHash("sha256")
    .update(`${PSEUDONYM_DOMAIN}${field}:${value}`)
    .digest("hex");
  return `${PSEUDONYM_PREFIX}${digest.slice(0, 16)}`;
}

export function computeExportArtifactChecksum(
  records: readonly Record<string, unknown>[],
  manifest: RedactionManifest,
): string {
  return createHash("sha256")
    .update(canonicalJson({ manifest, records }))
    .digest("hex");
}

export function verifyPermissionAwareExport(
  artifact: PermissionAwareExportArtifact,
): boolean {
  if (artifact.status !== "completed") return false;
  const expected = computeExportArtifactChecksum(
    artifact.records,
    artifact.manifest,
  );
  return expected === artifact.integrityChecksum;
}

/**
 * Validates whether `caller` is permitted to run an export of `targetUserId`
 * under `profile`. Never silently downgrades: throws 403 on insufficient scope/role.
 */
export function assertExportAuthorized(
  caller: ExportCallerPrincipal,
  targetUserId: string,
  profile: ExportRedactionProfile,
): void {
  if (!caller.actorId || !targetUserId) {
    throw new PermissionAwareExportError(
      "EXPORT_INVALID_REQUEST",
      400,
      "caller.actorId and targetUserId are required",
    );
  }

  const scopes = new Set(caller.scopes);
  if (!scopes.has(EXPORT_SCOPES_PERMISSION.WRITE) && !scopes.has(EXPORT_SCOPES_PERMISSION.READ)) {
    throw new PermissionAwareExportError(
      "EXPORT_UNAUTHORIZED",
      403,
      "Caller lacks exports:read or exports:write scope",
    );
  }

  const isSelf = caller.actorId.toLowerCase() === targetUserId.toLowerCase();

  if (caller.role === "owner") {
    if (!isSelf) {
      throw new PermissionAwareExportError(
        "EXPORT_UNAUTHORIZED",
        403,
        "Owners may only export their own data",
      );
    }
    if (profile === "admin_full") {
      throw new PermissionAwareExportError(
        "EXPORT_PROFILE_FORBIDDEN",
        403,
        "Owner role cannot request admin_full profile",
      );
    }
    return;
  }

  if (caller.role === "external_partner") {
    if (profile !== "external_minimal") {
      throw new PermissionAwareExportError(
        "EXPORT_PROFILE_FORBIDDEN",
        403,
        `Role external_partner is restricted to external_minimal profile, not ${profile}`,
      );
    }
    return;
  }

  if (caller.role === "support_readonly") {
    if (profile !== "external_minimal" && profile !== "support_redacted") {
      throw new PermissionAwareExportError(
        "EXPORT_PROFILE_FORBIDDEN",
        403,
        `Role support_readonly cannot request profile ${profile}`,
      );
    }
    return;
  }

  if (caller.role === "compliance_auditor") {
    if (profile === "admin_full" || profile === "owner_full") {
      throw new PermissionAwareExportError(
        "EXPORT_PROFILE_FORBIDDEN",
        403,
        `Role compliance_auditor cannot request unredacted profile ${profile}`,
      );
    }
    if (
      profile === "compliance_pseudonymized" &&
      !scopes.has(EXPORT_SCOPES_PERMISSION.FINANCIAL)
    ) {
      throw new PermissionAwareExportError(
        "EXPORT_PROFILE_FORBIDDEN",
        403,
        "compliance_pseudonymized profile requires exports:financial scope",
      );
    }
    return;
  }

  if (caller.role === "admin") {
    if (profile === "admin_full") {
      if (
        !scopes.has(EXPORT_SCOPES_PERMISSION.FULL) ||
        !scopes.has(EXPORT_SCOPES_PERMISSION.PII) ||
        !scopes.has(EXPORT_SCOPES_PERMISSION.FINANCIAL)
      ) {
        throw new PermissionAwareExportError(
          "EXPORT_PROFILE_FORBIDDEN",
          403,
          "admin_full profile requires exports:full, exports:pii, and exports:financial scopes",
        );
      }
    }
    return;
  }

  throw new PermissionAwareExportError(
    "EXPORT_UNAUTHORIZED",
    403,
    `Unsupported export role: ${String(caller.role)}`,
  );
}

type FieldAction = "keep" | "pseudonymize" | "redact" | "drop";

function resolveFieldAction(
  field: string,
  profile: ExportRedactionProfile,
  scopes: ReadonlySet<string>,
): FieldAction {
  if (NEVER_EXPORT_SECRET_FIELDS.has(field)) {
    return "drop";
  }

  if (PII_FIELDS.has(field)) {
    if (profile === "admin_full" && scopes.has(EXPORT_SCOPES_PERMISSION.PII)) {
      return "keep";
    }
    if (profile === "owner_full") {
      return "keep";
    }
    if (profile === "compliance_pseudonymized" || profile === "support_redacted") {
      return "pseudonymize";
    }
    return "redact";
  }

  if (FINANCIAL_FIELDS.has(field)) {
    if (
      profile === "owner_full" ||
      profile === "admin_full" ||
      (profile === "compliance_pseudonymized" &&
        scopes.has(EXPORT_SCOPES_PERMISSION.FINANCIAL))
    ) {
      return "keep";
    }
    return "redact";
  }

  if (OWNER_INTEGRITY_FIELDS.has(field)) {
    if (profile === "owner_full" || profile === "admin_full") {
      return "keep";
    }
    return "redact";
  }

  return "keep";
}

function redactRecord(
  record: Record<string, unknown>,
  profile: ExportRedactionProfile,
  scopes: ReadonlySet<string>,
  tracker: {
    redacted: Set<string>;
    pseudonymized: Set<string>;
    droppedSecrets: Set<string>;
  },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const value = record[key];
    const action = resolveFieldAction(key, profile, scopes);

    if (action === "drop") {
      tracker.droppedSecrets.add(key);
      continue;
    }

    if (value === null || value === undefined) {
      out[key] = value;
      continue;
    }

    if (action === "redact") {
      tracker.redacted.add(key);
      out[key] = REDACTED_MARKER;
      continue;
    }

    if (action === "pseudonymize") {
      tracker.pseudonymized.add(key);
      out[key] = deterministicPseudonym(key, String(value));
      continue;
    }

    if (typeof value === "object" && !Array.isArray(value)) {
      out[key] = redactRecord(
        value as Record<string, unknown>,
        profile,
        scopes,
        tracker,
      );
      continue;
    }

    out[key] = value;
  }
  return out;
}

/**
 * Stateful coordinator for idempotent, retry-safe permission-aware exports.
 */
export class PermissionAwareExportService {
  private readonly completedByKey = new Map<string, PermissionAwareExportArtifact>();
  private readonly failedKeys = new Set<string>();

  async executeExport(
    req: PermissionAwareExportRequest,
  ): Promise<{ artifact: PermissionAwareExportArtifact; replayed: boolean }> {
    assertExportAuthorized(req.caller, req.targetUserId, req.profile);

    if (!req.idempotencyKey.trim()) {
      throw new PermissionAwareExportError(
        "EXPORT_INVALID_REQUEST",
        400,
        "idempotencyKey is required",
      );
    }

    const cacheKey = `${req.caller.actorId.toLowerCase()}:${req.targetUserId.toLowerCase()}:${req.profile}:${req.idempotencyKey}`;
    const existing = this.completedByKey.get(cacheKey);
    if (existing) {
      return { artifact: structuredClone(existing), replayed: true };
    }

    const exportId = `exp_${createHash("sha256")
      .update(cacheKey)
      .digest("hex")
      .slice(0, 20)}`;

    const scopes = new Set(req.caller.scopes);
    const tracker = {
      redacted: new Set<string>(),
      pseudonymized: new Set<string>(),
      droppedSecrets: new Set<string>(),
    };

    const redactedRecords = req.records.map((r) =>
      redactRecord(r, req.profile, scopes, tracker),
    );

    const manifest: RedactionManifest = {
      schemaVersion: "2.0.0",
      profile: req.profile,
      callerRole: req.caller.role,
      redactedFields: [...tracker.redacted].sort(),
      pseudonymizedFields: [...tracker.pseudonymized].sort(),
      droppedSecretFields: [...tracker.droppedSecrets].sort(),
      recordCount: redactedRecords.length,
    };

    const artifact: PermissionAwareExportArtifact = {
      exportId,
      idempotencyKey: req.idempotencyKey,
      targetUserId: req.targetUserId,
      status: "completed",
      manifest,
      records: redactedRecords,
      integrityChecksum: computeExportArtifactChecksum(redactedRecords, manifest),
    };

    try {
      if (req.persistArtifact) {
        await req.persistArtifact(artifact);
      }
      this.failedKeys.delete(cacheKey);
      this.completedByKey.set(cacheKey, structuredClone(artifact));
      return { artifact, replayed: false };
    } catch (err) {
      this.failedKeys.add(cacheKey);
      if (req.rollbackArtifact) {
        await req.rollbackArtifact(exportId);
      }
      throw new PermissionAwareExportError(
        "EXPORT_PERSISTENCE_FAILED",
        503,
        `Export ${exportId} failed during artifact persistence and was rolled back: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  hasFailedAttempt(
    actorId: string,
    targetUserId: string,
    profile: ExportRedactionProfile,
    idempotencyKey: string,
  ): boolean {
    const cacheKey = `${actorId.toLowerCase()}:${targetUserId.toLowerCase()}:${profile}:${idempotencyKey}`;
    return this.failedKeys.has(cacheKey);
  }
}
