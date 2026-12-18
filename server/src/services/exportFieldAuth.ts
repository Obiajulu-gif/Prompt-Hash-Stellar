/**
 * Field-level export authorization engine (Issue #1406).
 *
 * Enforces OWASP API3:2023 (Broken Object Property Level Authorization) for
 * user and admin data exports at both the database projection layer and the
 * serialization layer.
 *
 * Security invariants:
 *   - Deny-by-default: only fields explicitly present in the schema policy can
 *     be exported; `FORBIDDEN_EXPORT_FIELDS` are unconditionally denied.
 *   - Fail-closed on explicit unauthorized field requests: requesting a field
 *     outside the caller's policy raises `ExportFieldAuthError` (HTTP 403)
 *     naming only the denied field names, never their values.
 *   - Re-authorization on download: if an export includes privileged fields
 *     (e.g., `contentHash`), download re-verifies the caller still holds
 *     ownership or the required field scope.
 *
 * Complexity:
 *   - Policy evaluation for F requested fields: O(F) time, O(F) space using
 *     precompiled ReadonlySet / ReadonlyMap lookups.
 *   - Per-record projection of K authorized fields: O(K) time, O(K) space via
 *     `projectAllowedFields`.
 */

import { projectAllowedFields } from "./sensitiveContent";

export const EXPORT_FIELD_POLICY_VERSION = "1.0.0";

export type ExportRecordKind = "prompt" | "history";
export type ExportActorRole = "owner" | "admin" | "support" | "auditor";

export type ExportFieldAuthErrorCode =
  | "FORBIDDEN_FIELD_REQUESTED"
  | "FIELD_AUTHORIZATION_DENIED"
  | "UNKNOWN_EXPORT_FIELD"
  | "EMPTY_FIELD_SELECTION";

export class ExportFieldAuthError extends Error {
  readonly code: ExportFieldAuthErrorCode;
  readonly deniedFields: readonly string[];
  readonly status: number;

  constructor(
    code: ExportFieldAuthErrorCode,
    message: string,
    deniedFields: readonly string[] = [],
  ) {
    super(message);
    this.name = "ExportFieldAuthError";
    this.code = code;
    this.deniedFields = deniedFields;
    this.status =
      code === "UNKNOWN_EXPORT_FIELD" || code === "EMPTY_FIELD_SELECTION" ? 400 : 403;
  }
}

export interface ExportFieldAuthContext {
  isSelfExport: boolean;
  role?: ExportActorRole;
  scopes?: readonly string[];
}

interface FieldRule {
  /** Underlying MongoDB field(s) required when querying `Prompt` documents. */
  dbSelect: readonly string[];
  /** Predicate deciding whether the caller is authorized for this field. */
  allow: (ctx: ExportFieldAuthContext, scopeSet: ReadonlySet<string>) => boolean;
}

/**
 * Fields that must NEVER leave the system in any export, regardless of role
 * or scopes. Checked in O(1) via Set.
 */
export const FORBIDDEN_EXPORT_FIELDS: ReadonlySet<string> = new Set([
  "encryptedPrompt",
  "wrappedKey",
  "encryptionIv",
  "privateKey",
  "secretSeed",
  "masterSeed",
  "description",
  "owner",
  "rawWallet",
  "walletAddress",
  "password",
  "adminToken",
  "internalNotes",
  "maintainerNote",
]);

export const EXPORT_FIELD_SCOPES = {
  INTEGRITY: "exports:fields:integrity",
  FINANCIAL: "exports:fields:financial",
  AUDIT: "exports:fields:audit",
} as const;

const isOwnerOrStandardAdmin = (ctx: ExportFieldAuthContext): boolean =>
  ctx.isSelfExport || (ctx.role ?? "admin") === "admin";

const PROMPT_FIELD_RULES: ReadonlyMap<string, FieldRule> = new Map<string, FieldRule>([
  ["_id", { dbSelect: ["_id"], allow: () => true }],
  ["onChainId", { dbSelect: ["onChainId"], allow: () => true }],
  ["title", { dbSelect: ["title"], allow: () => true }],
  ["category", { dbSelect: ["category"], allow: () => true }],
  ["isActive", { dbSelect: ["isActive"], allow: () => true }],
  [
    "price",
    {
      dbSelect: ["price"],
      allow: (ctx, scopes) =>
        isOwnerOrStandardAdmin(ctx) || scopes.has(EXPORT_FIELD_SCOPES.FINANCIAL),
    },
  ],
  [
    "ownerWalletHash",
    {
      dbSelect: ["owner"],
      allow: (ctx, scopes) =>
        isOwnerOrStandardAdmin(ctx) ||
        ctx.role === "support" ||
        scopes.has(EXPORT_FIELD_SCOPES.AUDIT),
    },
  ],
  [
    "contentHash",
    {
      dbSelect: ["contentHash"],
      allow: (ctx, scopes) =>
        ctx.isSelfExport || scopes.has(EXPORT_FIELD_SCOPES.INTEGRITY),
    },
  ],
  ["createdAt", { dbSelect: ["createdAt"], allow: () => true }],
  ["updatedAt", { dbSelect: ["updatedAt"], allow: () => true }],
  ["lifecycleState", { dbSelect: ["lifecycleState"], allow: () => true }],
]);

const HISTORY_FIELD_RULES: ReadonlyMap<string, FieldRule> = new Map<string, FieldRule>([
  ["promptId", { dbSelect: ["_id"], allow: () => true }],
  ["event", { dbSelect: ["lifecycleHistory"], allow: () => true }],
  ["result", { dbSelect: ["lifecycleHistory"], allow: () => true }],
  ["timestamp", { dbSelect: ["lifecycleHistory"], allow: () => true }],
  [
    "walletHash",
    {
      dbSelect: ["lifecycleHistory"],
      allow: (ctx, scopes) =>
        isOwnerOrStandardAdmin(ctx) ||
        ctx.role === "support" ||
        scopes.has(EXPORT_FIELD_SCOPES.AUDIT),
    },
  ],
  ["lifecycleState", { dbSelect: ["lifecycleState"], allow: () => true }],
]);

function rulesFor(kind: ExportRecordKind): ReadonlyMap<string, FieldRule> {
  return kind === "prompt" ? PROMPT_FIELD_RULES : HISTORY_FIELD_RULES;
}

/**
 * Returns the ordered list of fields authorized for `ctx` on `kind` in O(|P|).
 */
export function resolveDefaultAuthorizedFields(
  kind: ExportRecordKind,
  ctx: ExportFieldAuthContext,
): string[] {
  const scopeSet = new Set(ctx.scopes ?? []);
  const allowed: string[] = [];
  for (const [field, rule] of rulesFor(kind).entries()) {
    if (rule.allow(ctx, scopeSet)) {
      allowed.push(field);
    }
  }
  return allowed;
}

/**
 * Authorizes an export's field list in O(F) time.
 *
 * When `requestedFields` is omitted, returns the caller's default authorized
 * projection. When `requestedFields` is provided, every requested field is
 * checked strictly: forbidden, unknown, or unauthorized fields fail closed.
 */
export function authorizeExportFields(
  kind: ExportRecordKind,
  ctx: ExportFieldAuthContext,
  requestedFields?: readonly string[],
): string[] {
  if (requestedFields === undefined) {
    return resolveDefaultAuthorizedFields(kind, ctx);
  }

  if (!Array.isArray(requestedFields) || requestedFields.length === 0) {
    throw new ExportFieldAuthError(
      "EMPTY_FIELD_SELECTION",
      "At least one export field must be requested when specifying fields.",
    );
  }

  const rules = rulesFor(kind);
  const scopeSet = new Set(ctx.scopes ?? []);
  const seen = new Set<string>();
  const approved: string[] = [];
  const forbidden: string[] = [];
  const unknown: string[] = [];
  const unauthorized: string[] = [];

  for (const rawField of requestedFields) {
    const field = typeof rawField === "string" ? rawField.trim() : "";
    if (!field || seen.has(field)) continue;
    seen.add(field);

    if (FORBIDDEN_EXPORT_FIELDS.has(field)) {
      forbidden.push(field);
      continue;
    }

    const rule = rules.get(field);
    if (!rule) {
      unknown.push(field);
      continue;
    }

    if (!rule.allow(ctx, scopeSet)) {
      unauthorized.push(field);
      continue;
    }

    approved.push(field);
  }

  if (forbidden.length > 0) {
    throw new ExportFieldAuthError(
      "FORBIDDEN_FIELD_REQUESTED",
      `Export of sensitive field(s) is forbidden: ${forbidden.join(", ")}`,
      forbidden,
    );
  }

  if (unknown.length > 0) {
    throw new ExportFieldAuthError(
      "UNKNOWN_EXPORT_FIELD",
      `Unknown export field(s) for ${kind}: ${unknown.join(", ")}`,
      unknown,
    );
  }

  if (unauthorized.length > 0) {
    throw new ExportFieldAuthError(
      "FIELD_AUTHORIZATION_DENIED",
      `Caller is not authorized to export field(s): ${unauthorized.join(", ")}`,
      unauthorized,
    );
  }

  if (approved.length === 0) {
    throw new ExportFieldAuthError(
      "EMPTY_FIELD_SELECTION",
      "At least one valid export field must be requested.",
    );
  }

  return approved;
}

/**
 * Builds the minimal MongoDB `.select()` projection string for `Prompt` queries
 * from the authorized prompt/history fields so unauthorized attributes are
 * never read from the database.
 */
export function buildPromptMongooseSelect(
  promptFields: readonly string[],
  includeHistory: boolean,
): string {
  const dbFields = new Set<string>();
  for (const field of promptFields) {
    const rule = PROMPT_FIELD_RULES.get(field);
    if (rule) {
      for (const col of rule.dbSelect) dbFields.add(col);
    }
  }
  if (includeHistory) {
    dbFields.add("_id");
    dbFields.add("lifecycleState");
    dbFields.add("lifecycleHistory");
  }
  return Array.from(dbFields).join(" ");
}

/**
 * Projects a built export object strictly onto the authorized field allow-list.
 */
export function projectAuthorizedExportRecord<T extends Record<string, unknown>>(
  record: T,
  authorizedFields: readonly string[],
): Record<string, unknown> {
  return projectAllowedFields(record, authorizedFields);
}

/**
 * Re-verifies that a downloader is still authorized for every field contained
 * in a previously created export record (prevents access after scope downgrade).
 */
export function verifyDownloadFieldAuthorization(
  authorizedFields: readonly string[] | undefined,
  ctx: ExportFieldAuthContext,
): boolean {
  if (!authorizedFields || authorizedFields.length === 0) {
    return true;
  }

  const scopeSet = new Set(ctx.scopes ?? []);
  for (const field of authorizedFields) {
    if (FORBIDDEN_EXPORT_FIELDS.has(field)) return false;
    const promptRule = PROMPT_FIELD_RULES.get(field);
    const historyRule = HISTORY_FIELD_RULES.get(field);
    if (!promptRule && !historyRule) return false;
    if (promptRule && !promptRule.allow(ctx, scopeSet)) return false;
    if (!promptRule && historyRule && !historyRule.allow(ctx, scopeSet)) return false;
  }
  return true;
}
