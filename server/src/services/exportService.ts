import connectDb from "../db/connectDb";
import { ExportRecord, type IExportRecord } from "../models/ExportRecord";
import Prompt from "../models/Prompt";
import { beginTransfer, TransferCancelledError } from "./transferExecution";
import { hashWalletAddress } from "../services/auditTrail";
import {
  EXPORT_FIELD_POLICY_VERSION,
  ExportFieldAuthError,
  authorizeExportFields,
  buildPromptMongooseSelect,
  projectAuthorizedExportRecord,
  verifyDownloadFieldAuthorization,
  type ExportActorRole,
  type ExportFieldAuthContext,
} from "./exportFieldAuth";
import crypto from "crypto";

/**
 * Export scope definitions - what record types are included in each export mode.
 */
export const EXPORT_SCOPES = {
  PROMPT: "prompt",
  HISTORY: "history",
  FULL: "full",
} as const;

export type ExportScope = (typeof EXPORT_SCOPES)[keyof typeof EXPORT_SCOPES];

/**
 * Export retention: exports are valid for 24 hours after generation.
 */
export const EXPORT_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * Check if a user is authorized to export another user's data.
 * Regular users can only export their own data.
 * Admin users (with admin token) can export any user's data.
 */
async function isAuthorizedForExport(
  requestingUserId: string,
  targetUserId: string,
  isAdmin: boolean,
): Promise<boolean> {
  if (isAdmin) {
    return true;
  }
  // Regular users can only export their own data
  return requestingUserId === targetUserId;
}

/**
 * Build a privacy-safe export record for a prompt.
 * Wallet addresses are hashed; raw sensitive data is excluded.
 */
export interface ExportFieldOptions {
  requestedFields?: readonly string[];
  scopes?: readonly string[];
  role?: ExportActorRole;
}

function buildExportPrompt(
  prompt: any,
  authorizedFields: readonly string[],
): Record<string, unknown> {
  const fullCandidate: Record<string, unknown> = {
    _id: prompt._id,
    onChainId: prompt.onChainId,
    title: prompt.title,
    category: prompt.category,
    isActive: prompt.isActive,
    price: prompt.price,
    // Include wallet hash instead of raw address for privacy
    ownerWalletHash: prompt.owner
      ? hashWalletAddress(String(prompt.owner))
      : null,
    contentHash: prompt.contentHash ?? null,
    // Always exclude encryptedPrompt and full description.
    createdAt: prompt.createdAt,
    updatedAt: prompt.updatedAt,
    lifecycleState: prompt.lifecycleState,
  };
  return projectAuthorizedExportRecord(fullCandidate, authorizedFields);
}

/**
 * Build a history entry for export.
 * Includes lifecycle events without exposing sensitive data.
 */
function buildExportHistoryEntry(
  prompt: any,
  event: any,
  authorizedFields: readonly string[],
): Record<string, unknown> {
  const fullCandidate: Record<string, unknown> = {
    promptId: prompt._id,
    event: event.to ?? event.action,
    result: event.from ?? event.result,
    timestamp: event.at ?? event.createdAt,
    // Wallet hash for privacy (may be null if event doesn't involve a wallet)
    walletHash: event.walletHash ?? null,
    lifecycleState: prompt.lifecycleState,
  };
  return projectAuthorizedExportRecord(fullCandidate, authorizedFields);
}

function resolveScopeFields(
  scope: ExportScope,
  ctx: ExportFieldAuthContext,
  requestedFields?: readonly string[],
): { promptFields: string[]; historyFields: string[]; allAuthorizedFields: string[] } {
  if (scope === "prompt") {
    const promptFields = authorizeExportFields("prompt", ctx, requestedFields);
    return { promptFields, historyFields: [], allAuthorizedFields: promptFields };
  }
  if (scope === "history") {
    const historyFields = authorizeExportFields("history", ctx, requestedFields);
    return { promptFields: [], historyFields, allAuthorizedFields: historyFields };
  }
  if (requestedFields !== undefined) {
    // Full scope with explicit field selection validates each field against
    // its applicable record type without permitting forbidden or unauthorized fields.
    const defaultPrompt = new Set(authorizeExportFields("prompt", ctx));
    const defaultHistory = new Set(authorizeExportFields("history", ctx));
    const promptReq: string[] = [];
    const historyReq: string[] = [];
    const unrecognized: string[] = [];
    for (const raw of requestedFields) {
      const field = typeof raw === "string" ? raw.trim() : "";
      if (!field) continue;
      if (defaultPrompt.has(field)) promptReq.push(field);
      if (defaultHistory.has(field)) historyReq.push(field);
      if (!defaultPrompt.has(field) && !defaultHistory.has(field)) {
        unrecognized.push(field);
      }
    }
    if (unrecognized.length > 0) {
      // Delegate to prompt rules to produce canonical forbidden/unauthorized/unknown error.
      authorizeExportFields("prompt", ctx, unrecognized);
    }
    const promptFields =
      promptReq.length > 0 ? authorizeExportFields("prompt", ctx, promptReq) : [];
    const historyFields =
      historyReq.length > 0 ? authorizeExportFields("history", ctx, historyReq) : [];
    if (promptFields.length === 0 && historyFields.length === 0) {
      throw new ExportFieldAuthError(
        "EMPTY_FIELD_SELECTION",
        "At least one valid export field must be requested.",
      );
    }
    return {
      promptFields,
      historyFields,
      allAuthorizedFields: Array.from(new Set([...promptFields, ...historyFields])),
    };
  }
  const promptFields = authorizeExportFields("prompt", ctx);
  const historyFields = authorizeExportFields("history", ctx);
  return {
    promptFields,
    historyFields,
    allAuthorizedFields: Array.from(new Set([...promptFields, ...historyFields])),
  };
}

/**
 * Run a user-owned data export.
 *
 * @param requestingUserId - ID of the user requesting the export
 * @param targetUserId - ID of the user whose data to export (defaults to requesting user)
 * @param scope - export scope: "prompt", "history", or "full"
 * @param isAdmin - whether the requesting user is an admin
 * @returns ExportRecord object
 */
export async function runUserExport(
  requestingUserId: string,
  targetUserId?: string,
  scope: ExportScope = "prompt",
  isAdmin = false,
  options: {
    transferId?: string;
    signal?: AbortSignal;
    onStarted?: (id: string) => void;
    requestedFields?: readonly string[];
    scopes?: readonly string[];
    role?: ExportActorRole;
  } = {},
): Promise<IExportRecord> {
  const userIdToExport = targetUserId || requestingUserId;
  if (
    !requestingUserId ||
    !(await isAuthorizedForExport(requestingUserId, userIdToExport, isAdmin))
  ) {
    throw Object.assign(
      new Error("Not authorized to export this user's data"),
      { status: 403 },
    );
  }
  if (!Object.values(EXPORT_SCOPES).includes(scope)) {
    throw Object.assign(new Error("Invalid export scope"), { status: 400 });
  }
  const isSelfExport = requestingUserId === userIdToExport;
  const fieldAuthCtx: ExportFieldAuthContext = {
    isSelfExport,
    role: options.role ?? (isSelfExport ? "owner" : "admin"),
    scopes: options.scopes,
  };
  // Validate field-level authorization BEFORE creating any DB record or transfer.
  const { allAuthorizedFields } = resolveScopeFields(
    scope,
    fieldAuthCtx,
    options.requestedFields,
  );
  await connectDb();
  const execution = await beginTransfer(
    requestingUserId,
    "export",
    {
      userIdToExport,
      scope,
      ...(options.requestedFields ? { fields: allAuthorizedFields } : {}),
    },
    options.transferId,
    options.signal,
  );
  options.onStarted?.(execution.id);
  // Stable artifact identity makes creation/retry safe after a lost DB reply.
  const exportId = execution.id;
  try {
    const now = new Date();
    const exportRecord = await execution.step("artifact", exportId, () =>
      ExportRecord.findOneAndUpdate(
        { _id: exportId },
        {
          $setOnInsert: {
            userId: userIdToExport,
            scope,
            status: "pending",
            generatedAt: now,
            expiresAt: new Date(now.getTime() + EXPORT_RETENTION_MS),
            metadata: {
              schemaVersion: "1.0.0",
              recordCount: 0,
              includeWalletHashes: true,
              includeHistory: scope !== "prompt",
              authorizedFields: allAuthorizedFields,
              fieldPolicyVersion: EXPORT_FIELD_POLICY_VERSION,
            },
            auditTrail: {
              action: "user_export_initiated",
              performedBy: requestingUserId,
              reason: `Export request for scope=${scope}`,
            },
          },
        },
        { upsert: true, new: true, runValidators: true },
      ),
    );
    if (exportRecord.expiresAt <= now)
      throw new Error("Export expired; create a new transfer");
    const records = await collectExportRecords(
      userIdToExport,
      scope,
      isSelfExport,
      () => execution.check(),
      {
        requestedFields: options.requestedFields,
        scopes: options.scopes,
        role: fieldAuthCtx.role,
      },
    );
    const downloadUrl = `/api/exports/${exportId}/download`;
    const completed = await execution.step("publish", exportId, () =>
      ExportRecord.findByIdAndUpdate(
        exportId,
        {
          $set: {
            status: "completed",
            fileUrl: downloadUrl,
            integrityChecksum: exportChecksum(records),
            "metadata.recordCount": records.length,
          },
        },
        { new: true },
      ),
    );
    await execution.finish("completed");
    return completed as IExportRecord;
  } catch (err) {
    const cancelled = err instanceof TransferCancelledError;
    // Never publish an artifact after cancellation/failure. No physical object
    // storage exists in this service; future adapters must delete temp objects.
    await ExportRecord.updateOne(
      { _id: exportId },
      {
        $set: {
          status: cancelled ? "cancelled" : "failed",
          "metadata.recordCount": 0,
        },
        $unset: { fileUrl: "", integrityChecksum: "" },
      },
    );
    await execution.finish(cancelled ? "cancelled" : "failed");
    throw err;
  }
}

export async function collectExportRecords(
  userId: string,
  scope: ExportScope,
  isSelfExport: boolean,
  check?: () => Promise<void>,
  fieldOptions?: ExportFieldOptions,
): Promise<unknown[]> {
  const fieldAuthCtx: ExportFieldAuthContext = {
    isSelfExport,
    role: fieldOptions?.role ?? (isSelfExport ? "owner" : "admin"),
    scopes: fieldOptions?.scopes,
  };
  const { promptFields, historyFields } = resolveScopeFields(
    scope,
    fieldAuthCtx,
    fieldOptions?.requestedFields,
  );

  const records: any[] = [];
  const selectProjection = buildPromptMongooseSelect(
    promptFields,
    scope !== "prompt" && historyFields.length > 0,
  );
  // Cursor avoids loading the entire source collection before cancellation
  // can be observed. It is closed on success, failure and cancellation.
  const cursor = Prompt.find({ owner: userId })
    .select(selectProjection)
    .sort({ _id: 1 })
    .lean()
    .cursor();
  try {
    for await (const prompt of cursor) {
      await check?.();
      if (scope !== "history" && promptFields.length > 0)
        records.push(buildExportPrompt(prompt, promptFields));
      if (scope !== "prompt" && historyFields.length > 0) {
        records.push(
          ...(prompt.lifecycleHistory ?? [])
            .slice(0, 100)
            .map((event: any) =>
              buildExportHistoryEntry(prompt, event, historyFields),
            ),
        );
      }
    }
  } finally {
    await cursor.close();
  }
  await check?.();
  return records;
}

export function mayDownloadExport(
  record: {
    userId: unknown;
    auditTrail?: { performedBy?: string };
    metadata?: { authorizedFields?: readonly string[] };
  },
  requester: string,
  options?: { scopes?: readonly string[]; role?: ExportActorRole },
): boolean {
  if (!requester || !record.auditTrail?.performedBy) return false;
  const owner = String(record.userId);
  const ownerMatches = requester === owner;
  if (record.auditTrail.performedBy === owner && !ownerMatches) return false;

  // Re-verify field-level authorization on download so scope downgrades fail closed.
  if (record.metadata?.authorizedFields && record.metadata.authorizedFields.length > 0) {
    return verifyDownloadFieldAuthorization(record.metadata.authorizedFields, {
      isSelfExport: ownerMatches,
      role: options?.role ?? (ownerMatches ? "owner" : "admin"),
      scopes: options?.scopes,
    });
  }
  return true;
}

/**
 * Generate a SHA-256 checksum of exported records for integrity verification.
 */
function exportChecksum(records: any[]): string {
  const hash = crypto.createHash("sha256");
  for (const record of records) {
    // Canonical JSON with sorted keys for deterministic checksum
    const canonical = JSON.stringify(record, Object.keys(record).sort());
    hash.update(canonical);
    hash.update("\n");
  }
  return hash.digest("hex");
}

/**
 * Verify an exported bundle's integrity checksum.
 */
export function verifyExportChecksum(
  records: any[],
  checksum: string,
): boolean {
  return exportChecksum(records) === checksum;
}

/**
 * List exports for a user (or admin can list all).
 */
export async function listUserExports(
  userId: string,
  isAdmin = false,
  limit = 10,
): Promise<IExportRecord[]> {
  await connectDb();

  const filter: any = { userId };
  if (!isAdmin) {
    // Non-admin can only see their own exports
    // This is handled by the caller ensuring the right userId
  }

  return ExportRecord.find(filter)
    .sort({ generatedAt: -1 })
    .limit(limit)
    .lean();
}

/**
 * Clean up expired exports (should be run as a scheduled job).
 */
export async function cleanupExpiredExports(): Promise<number> {
  await connectDb();

  const result = await ExportRecord.deleteMany({
    expiresAt: { $lt: new Date() },
    status: { $in: ["completed", "failed", "cancelled", "expired"] },
  });

  return result.deletedCount;
}

export default {
  runUserExport,
  listUserExports,
  cleanupExpiredExports,
  verifyExportChecksum,
  EXPORT_SCOPES,
  EXPORT_RETENTION_MS,
};
