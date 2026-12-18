/**
 * Migration Backfill Checkpoints & Resume Service (Issue #1407).
 *
 * Extends the operator backfill engine (#966) with durable, migration-scoped
 * checkpoints, exclusive lease locking, retryable per-record failure tracking,
 * configuration drift detection (plan checksums), LIFO rollback undo logs,
 * and fail-closed role/scope authorization.
 *
 * Preserves all existing `backfillEngine.ts` and `migrationRunner.ts` contracts.
 * See `docs/operations/migration-backfill-checkpoints.md` for architecture,
 * edge cases, and recovery/rollback runbooks.
 */

import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type mongoose from "mongoose";
import { canonicalJson } from "./canonicalSerialization";
import type {
  BackfillJob,
  BackfillPlan,
  BackfillRecord,
  DiffEntry,
} from "./backfillEngine";

export type MigrationBackfillStatus =
  | "created"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "rolled_back";

export type MigrationBackfillScope =
  | "migration:backfill:read"
  | "migration:backfill:write"
  | "migration:backfill:rollback";

export type MigrationBackfillErrorCode =
  | "INVALID_INPUT"
  | "AUTHORIZATION_REQUIRED"
  | "INSUFFICIENT_SCOPE"
  | "CHECKPOINT_NOT_FOUND"
  | "CHECKPOINT_ALREADY_EXISTS"
  | "LEASE_HELD"
  | "LEASE_LOST"
  | "CHECKSUM_MISMATCH"
  | "INVALID_STATE_TRANSITION"
  | "MAX_RETRIES_EXHAUSTED"
  | "ROLLBACK_UNSUPPORTED"
  | "STORAGE_ERROR";

export class MigrationBackfillError extends Error {
  constructor(
    readonly code: MigrationBackfillErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "MigrationBackfillError";
  }
}

export interface MigrationBackfillActor {
  sub: string;
  role: string;
  scopes: readonly string[];
}

export interface MigrationBackfillJob extends BackfillJob {
  /**
   * Optional targeted lookup used when retrying previously failed records.
   * When omitted, retries fall back to scanning or report `fetchById` unavailable.
   */
  fetchById?: (id: string) => Promise<BackfillRecord | null>;
  /**
   * Optional custom revert handler invoked during rollback.
   * Defaults to calling `apply({ id, data: {} }, before)` when omitted.
   */
  revert?: (
    recordId: string,
    before: Record<string, unknown>,
  ) => Promise<void>;
}

export interface MigrationBackfillLease {
  token: string;
  owner: string;
  acquiredAt: string;
  expiresAt: string;
}

export interface FailedRecordEntry {
  id: string;
  error: string;
  attempts: number;
  retryable: boolean;
  lastAttemptAt: string;
  phase: "plan" | "apply" | "fetch";
}

export interface UndoLogEntry {
  recordId: string;
  batchNumber: number;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  appliedAt: string;
}

export type CheckpointAuditEventType =
  | "created"
  | "started"
  | "resumed"
  | "batch_committed"
  | "paused"
  | "retry_succeeded"
  | "retry_failed"
  | "retry_exhausted"
  | "failed"
  | "completed"
  | "rolled_back"
  | "lease_reclaimed";

export interface CheckpointAuditEvent {
  type: CheckpointAuditEventType;
  actor: string;
  timestamp: string;
  details?: Record<string, unknown>;
}

export interface MigrationBackfillTotals {
  scanned: number;
  planned: number;
  applied: number;
  skipped: number;
  failed: number;
  retried: number;
  rolledBack: number;
}

export interface MigrationBackfillCheckpoint {
  checkpointId: string;
  migrationId: string;
  jobName: string;
  targetSchemaVersion: number;
  planChecksum: string;
  status: MigrationBackfillStatus;
  cursor: string | null;
  batchSize: number;
  maxRecordRetries: number;
  totals: MigrationBackfillTotals;
  batchesCompleted: number;
  failedRecords: Record<string, FailedRecordEntry>;
  undoLog: UndoLogEntry[];
  lease: MigrationBackfillLease | null;
  auditTrail: CheckpointAuditEvent[];
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  rolledBackAt: string | null;
  lastError: string | null;
}

export interface CreateCheckpointInput {
  checkpointId?: string;
  migrationId: string;
  jobName: string;
  targetSchemaVersion: number;
  batchSize?: number;
  maxRecordRetries?: number;
}

export interface ListCheckpointsFilter {
  migrationId?: string;
  jobName?: string;
  status?: MigrationBackfillStatus;
}

export interface RunOrResumeOptions {
  /** Default false for explicit execute/resume; set true for side-effect-free preview. */
  dryRun?: boolean;
  /** Stop after scanning this many records in this invocation (leaves status paused). */
  maxRecords?: number;
  /** Stop after committing this many batches in this invocation (leaves status paused). */
  maxBatches?: number;
  /** Maximum number of diffs captured in dry-run reports. Default 200. */
  diffLimit?: number;
  /** Retry retryable failed records before scanning new pages. Default true. */
  retryFailedFirst?: boolean;
  /** Lease duration in milliseconds. Default 5 minutes. */
  leaseMs?: number;
  /** Override expected schema version check when resuming. Default false. */
  allowChecksumMismatch?: boolean;
  /** Maximum undo log entries retained per checkpoint. Default 10000. */
  maxUndoEntries?: number;
  /** Custom error classifier; defaults to treating all errors as retryable except SchemaVersionError/ValidationError. */
  isRetryableError?: (err: unknown) => boolean;
}

export interface RunOrResumeReport {
  checkpointId: string;
  migrationId: string;
  jobName: string;
  dryRun: boolean;
  resumedFrom: string | null;
  status: MigrationBackfillStatus;
  cursor: string | null;
  scanned: number;
  planned: number;
  applied: number;
  skipped: number;
  failed: number;
  retriedSucceeded: number;
  retriedFailed: number;
  batchesCommitted: number;
  unresolvedFailures: number;
  diffs: DiffEntry[];
  diffsTruncated: boolean;
  failures: Array<{ id: string; error: string; retryable: boolean; attempts: number }>;
  complete: boolean;
}

export interface RetryFailedOptions {
  recordIds?: string[];
  forceResetAttempts?: boolean;
  leaseMs?: number;
  isRetryableError?: (err: unknown) => boolean;
}

export interface RetryFailedReport {
  checkpointId: string;
  attempted: number;
  succeeded: number;
  failed: number;
  exhausted: number;
  remainingFailures: number;
  status: MigrationBackfillStatus;
  results: Array<{
    id: string;
    outcome: "succeeded" | "failed" | "exhausted" | "not_found";
    error?: string;
  }>;
}

export interface RollbackOptions {
  dryRun?: boolean;
  maxRecords?: number;
  leaseMs?: number;
}

export interface RollbackReport {
  checkpointId: string;
  dryRun: boolean;
  reverted: number;
  failed: number;
  remainingUndoEntries: number;
  status: MigrationBackfillStatus;
  diffs: Array<{ recordId: string; restore: Record<string, unknown> }>;
  failures: Array<{ recordId: string; error: string }>;
}

export interface MigrationBackfillCheckpointStore {
  get(checkpointId: string): Promise<MigrationBackfillCheckpoint | null>;
  list(filter?: ListCheckpointsFilter): Promise<MigrationBackfillCheckpoint[]>;
  create(checkpoint: MigrationBackfillCheckpoint): Promise<void>;
  save(checkpoint: MigrationBackfillCheckpoint): Promise<void>;
  acquireLease(
    checkpointId: string,
    owner: string,
    leaseMs: number,
    now: Date,
  ): Promise<{ lease: MigrationBackfillLease; reclaimedExpired: boolean }>;
  releaseLease(checkpointId: string, token: string): Promise<void>;
  forceClearLease(checkpointId: string): Promise<void>;
}

export const DEFAULT_BACKFILL_BATCH_SIZE = 100;
export const DEFAULT_MAX_RECORD_RETRIES = 3;
export const DEFAULT_LEASE_MS = 5 * 60 * 1000;
export const DEFAULT_DIFF_LIMIT = 200;
export const DEFAULT_MAX_UNDO_ENTRIES = 10_000;

const MAX_AUDIT_EVENTS = 500;
const MAX_ERROR_LENGTH = 500;

function describeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.length > MAX_ERROR_LENGTH ? `${raw.slice(0, MAX_ERROR_LENGTH)}...` : raw;
}

function defaultIsRetryableError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const candidate = err as { name?: unknown; code?: unknown; retryable?: unknown };
    if (typeof candidate.retryable === "boolean") {
      return candidate.retryable;
    }
    if (
      candidate.name === "SchemaVersionError" ||
      candidate.name === "ValidationError" ||
      candidate.code === "NON_RETRYABLE"
    ) {
      return false;
    }
  }
  return true;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function appendAudit(
  checkpoint: MigrationBackfillCheckpoint,
  event: CheckpointAuditEvent,
): void {
  checkpoint.auditTrail.push(event);
  if (checkpoint.auditTrail.length > MAX_AUDIT_EVENTS) {
    checkpoint.auditTrail.splice(0, checkpoint.auditTrail.length - MAX_AUDIT_EVENTS);
  }
}

export function computePlanChecksum(input: {
  migrationId: string;
  jobName: string;
  targetSchemaVersion: number;
  batchSize: number;
}): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        migrationId: input.migrationId,
        jobName: input.jobName,
        targetSchemaVersion: input.targetSchemaVersion,
        batchSize: input.batchSize,
      }),
    )
    .digest("hex");
}

/**
 * Fail-closed authorization check enforced on every checkpoint operation.
 */
export function assertMigrationBackfillAuthorization(
  actor: MigrationBackfillActor | null | undefined,
  requiredScope: MigrationBackfillScope,
): MigrationBackfillActor {
  const sub = actor?.sub?.trim();
  if (!actor || !sub || actor.role !== "admin") {
    throw new MigrationBackfillError(
      "AUTHORIZATION_REQUIRED",
      "An authenticated admin session is required for migration backfill checkpoint operations.",
    );
  }

  const scopes = new Set(actor.scopes ?? []);
  const allowed =
    scopes.has("admin") ||
    scopes.has(requiredScope) ||
    (requiredScope === "migration:backfill:read" &&
      (scopes.has("migration:backfill:write") ||
        scopes.has("migration:backfill:rollback") ||
        scopes.has("schema:read") ||
        scopes.has("schema:write"))) ||
    (requiredScope === "migration:backfill:write" &&
      (scopes.has("migration:backfill:rollback") || scopes.has("schema:write")));

  if (!allowed) {
    throw new MigrationBackfillError(
      "INSUFFICIENT_SCOPE",
      `Admin actor "${sub}" lacks required scope "${requiredScope}".`,
      { requiredScope },
    );
  }

  return {
    sub,
    role: actor.role,
    scopes: Array.from(scopes),
  };
}

export function migrationBackfillErrorRemedy(code: MigrationBackfillErrorCode): string {
  switch (code) {
    case "INVALID_INPUT":
      return "Verify migrationId, jobName, targetSchemaVersion, and numeric bounds are valid.";
    case "AUTHORIZATION_REQUIRED":
      return "Authenticate with a valid admin bearer token before invoking checkpoint operations.";
    case "INSUFFICIENT_SCOPE":
      return "Request an admin token carrying the required migration:backfill scope.";
    case "CHECKPOINT_NOT_FOUND":
      return "List checkpoints to verify the checkpointId or create a new checkpoint first.";
    case "CHECKPOINT_ALREADY_EXISTS":
      return "Resume the existing checkpoint or specify a distinct checkpointId.";
    case "LEASE_HELD":
      return "Wait for the active worker to finish or reclaim the lease once it expires.";
    case "LEASE_LOST":
      return "Inspect checkpoint progress and resume safely; committed batches are preserved.";
    case "CHECKSUM_MISMATCH":
      return "Confirm the migration job definition matches the checkpoint, or pass allowChecksumMismatch if intentionally upgraded.";
    case "INVALID_STATE_TRANSITION":
      return "Inspect checkpoint status before retrying, resuming, pausing, or rolling back.";
    case "MAX_RETRIES_EXHAUSTED":
      return "Inspect failedRecords, fix underlying data, and retry with forceResetAttempts or roll back.";
    case "ROLLBACK_UNSUPPORTED":
      return "No undo entries are recorded for this checkpoint; restore from backup snapshot if required.";
    case "STORAGE_ERROR":
      return "Check checkpoint store availability and permissions, then retry the operation.";
  }
}

export function migrationBackfillErrorHttpStatus(code: MigrationBackfillErrorCode): number {
  switch (code) {
    case "INVALID_INPUT":
      return 400;
    case "AUTHORIZATION_REQUIRED":
      return 401;
    case "INSUFFICIENT_SCOPE":
      return 403;
    case "CHECKPOINT_NOT_FOUND":
      return 404;
    case "CHECKPOINT_ALREADY_EXISTS":
    case "LEASE_HELD":
    case "LEASE_LOST":
    case "CHECKSUM_MISMATCH":
    case "INVALID_STATE_TRANSITION":
      return 409;
    case "MAX_RETRIES_EXHAUSTED":
    case "ROLLBACK_UNSUPPORTED":
      return 422;
    case "STORAGE_ERROR":
      return 500;
  }
}

function diffOf(
  record: BackfillRecord,
  changes: Record<string, unknown>,
): DiffEntry["changes"] {
  const out: DiffEntry["changes"] = {};
  for (const [key, after] of Object.entries(changes)) {
    out[key] = { before: record.data[key], after };
  }
  return out;
}

function captureBeforeImage(
  record: BackfillRecord,
  changes: Record<string, unknown>,
): Record<string, unknown> {
  const before: Record<string, unknown> = {};
  for (const key of Object.keys(changes)) {
    before[key] = record.data[key] === undefined ? null : clone(record.data[key]);
  }
  return before;
}

function validateCheckpointId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed || !/^[a-zA-Z0-9._:-]{1,128}$/.test(trimmed)) {
    throw new MigrationBackfillError(
      "INVALID_INPUT",
      "checkpointId must be 1-128 characters matching [a-zA-Z0-9._:-].",
    );
  }
  return trimmed;
}

/**
 * Deterministic in-memory store for unit/integration tests and dry runs.
 */
export class InMemoryMigrationBackfillCheckpointStore
  implements MigrationBackfillCheckpointStore
{
  private readonly records = new Map<string, MigrationBackfillCheckpoint>();

  async get(checkpointId: string): Promise<MigrationBackfillCheckpoint | null> {
    const found = this.records.get(checkpointId);
    return found ? clone(found) : null;
  }

  async list(filter?: ListCheckpointsFilter): Promise<MigrationBackfillCheckpoint[]> {
    const items = Array.from(this.records.values()).filter((cp) => {
      if (filter?.migrationId && cp.migrationId !== filter.migrationId) return false;
      if (filter?.jobName && cp.jobName !== filter.jobName) return false;
      if (filter?.status && cp.status !== filter.status) return false;
      return true;
    });
    return items
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((cp) => clone(cp));
  }

  async create(checkpoint: MigrationBackfillCheckpoint): Promise<void> {
    if (this.records.has(checkpoint.checkpointId)) {
      throw new MigrationBackfillError(
        "CHECKPOINT_ALREADY_EXISTS",
        `Checkpoint "${checkpoint.checkpointId}" already exists.`,
      );
    }
    this.records.set(checkpoint.checkpointId, clone(checkpoint));
  }

  async save(checkpoint: MigrationBackfillCheckpoint): Promise<void> {
    if (!this.records.has(checkpoint.checkpointId)) {
      throw new MigrationBackfillError(
        "CHECKPOINT_NOT_FOUND",
        `Checkpoint "${checkpoint.checkpointId}" does not exist.`,
      );
    }
    this.records.set(checkpoint.checkpointId, clone(checkpoint));
  }

  async acquireLease(
    checkpointId: string,
    owner: string,
    leaseMs: number,
    now: Date,
  ): Promise<{ lease: MigrationBackfillLease; reclaimedExpired: boolean }> {
    const existing = this.records.get(checkpointId);
    if (!existing) {
      throw new MigrationBackfillError(
        "CHECKPOINT_NOT_FOUND",
        `Checkpoint "${checkpointId}" not found.`,
      );
    }

    let reclaimedExpired = false;
    if (existing.lease) {
      const expiresAtMs = Date.parse(existing.lease.expiresAt);
      if (Number.isFinite(expiresAtMs) && expiresAtMs > now.getTime()) {
        throw new MigrationBackfillError(
          "LEASE_HELD",
          `Checkpoint "${checkpointId}" is locked by "${existing.lease.owner}" until ${existing.lease.expiresAt}.`,
          { owner: existing.lease.owner, expiresAt: existing.lease.expiresAt },
        );
      }
      reclaimedExpired = true;
    }

    const lease: MigrationBackfillLease = {
      token: randomUUID(),
      owner,
      acquiredAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + leaseMs).toISOString(),
    };
    existing.lease = lease;
    return { lease: clone(lease), reclaimedExpired };
  }

  async releaseLease(checkpointId: string, token: string): Promise<void> {
    const existing = this.records.get(checkpointId);
    if (existing && existing.lease?.token === token) {
      existing.lease = null;
    }
  }

  async forceClearLease(checkpointId: string): Promise<void> {
    const existing = this.records.get(checkpointId);
    if (!existing) {
      throw new MigrationBackfillError(
        "CHECKPOINT_NOT_FOUND",
        `Checkpoint "${checkpointId}" not found.`,
      );
    }
    existing.lease = null;
  }
}

/**
 * Atomic file-backed checkpoint store. Each checkpoint is stored as a JSON
 * document written via temp-file + rename so mid-write crashes never corrupt
 * previously committed checkpoint state.
 */
export class FileMigrationBackfillCheckpointStore
  implements MigrationBackfillCheckpointStore
{
  constructor(private readonly directory: string) {}

  private filePathFor(checkpointId: string): string {
    const safeName = checkpointId.replace(/[^a-zA-Z0-9._-]/g, "_");
    return path.join(this.directory, `${safeName}.json`);
  }

  private async atomicWrite(
    filePath: string,
    checkpoint: MigrationBackfillCheckpoint,
  ): Promise<void> {
    try {
      await fs.mkdir(this.directory, { recursive: true });
      const tmp = `${filePath}.${randomUUID()}.tmp`;
      await fs.writeFile(tmp, `${JSON.stringify(checkpoint, null, 2)}\n`, "utf8");
      await fs.rename(tmp, filePath);
    } catch (err) {
      throw new MigrationBackfillError(
        "STORAGE_ERROR",
        `Failed to persist checkpoint "${checkpoint.checkpointId}": ${describeError(err)}`,
      );
    }
  }

  async get(checkpointId: string): Promise<MigrationBackfillCheckpoint | null> {
    const filePath = this.filePathFor(checkpointId);
    try {
      const raw = await fs.readFile(filePath, "utf8");
      return JSON.parse(raw) as MigrationBackfillCheckpoint;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new MigrationBackfillError(
        "STORAGE_ERROR",
        `Failed to read checkpoint "${checkpointId}": ${describeError(err)}`,
      );
    }
  }

  async list(filter?: ListCheckpointsFilter): Promise<MigrationBackfillCheckpoint[]> {
    try {
      const entries = await fs.readdir(this.directory);
      const checkpoints: MigrationBackfillCheckpoint[] = [];
      for (const entry of entries) {
        if (!entry.endsWith(".json")) continue;
        const raw = await fs.readFile(path.join(this.directory, entry), "utf8");
        const cp = JSON.parse(raw) as MigrationBackfillCheckpoint;
        if (filter?.migrationId && cp.migrationId !== filter.migrationId) continue;
        if (filter?.jobName && cp.jobName !== filter.jobName) continue;
        if (filter?.status && cp.status !== filter.status) continue;
        checkpoints.push(cp);
      }
      return checkpoints.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new MigrationBackfillError(
        "STORAGE_ERROR",
        `Failed to list checkpoints: ${describeError(err)}`,
      );
    }
  }

  async create(checkpoint: MigrationBackfillCheckpoint): Promise<void> {
    const existing = await this.get(checkpoint.checkpointId);
    if (existing) {
      throw new MigrationBackfillError(
        "CHECKPOINT_ALREADY_EXISTS",
        `Checkpoint "${checkpoint.checkpointId}" already exists.`,
      );
    }
    await this.atomicWrite(this.filePathFor(checkpoint.checkpointId), checkpoint);
  }

  async save(checkpoint: MigrationBackfillCheckpoint): Promise<void> {
    await this.atomicWrite(this.filePathFor(checkpoint.checkpointId), checkpoint);
  }

  async acquireLease(
    checkpointId: string,
    owner: string,
    leaseMs: number,
    now: Date,
  ): Promise<{ lease: MigrationBackfillLease; reclaimedExpired: boolean }> {
    const existing = await this.get(checkpointId);
    if (!existing) {
      throw new MigrationBackfillError(
        "CHECKPOINT_NOT_FOUND",
        `Checkpoint "${checkpointId}" not found.`,
      );
    }
    let reclaimedExpired = false;
    if (existing.lease) {
      const expiresAtMs = Date.parse(existing.lease.expiresAt);
      if (Number.isFinite(expiresAtMs) && expiresAtMs > now.getTime()) {
        throw new MigrationBackfillError(
          "LEASE_HELD",
          `Checkpoint "${checkpointId}" is locked by "${existing.lease.owner}" until ${existing.lease.expiresAt}.`,
          { owner: existing.lease.owner, expiresAt: existing.lease.expiresAt },
        );
      }
      reclaimedExpired = true;
    }

    const lease: MigrationBackfillLease = {
      token: randomUUID(),
      owner,
      acquiredAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + leaseMs).toISOString(),
    };
    existing.lease = lease;
    await this.save(existing);
    return { lease, reclaimedExpired };
  }

  async releaseLease(checkpointId: string, token: string): Promise<void> {
    const existing = await this.get(checkpointId);
    if (existing && existing.lease?.token === token) {
      existing.lease = null;
      await this.save(existing);
    }
  }

  async forceClearLease(checkpointId: string): Promise<void> {
    const existing = await this.get(checkpointId);
    if (!existing) {
      throw new MigrationBackfillError(
        "CHECKPOINT_NOT_FOUND",
        `Checkpoint "${checkpointId}" not found.`,
      );
    }
    existing.lease = null;
    await this.save(existing);
  }
}

/**
 * MongoDB-backed checkpoint store using atomic `findOneAndUpdate` for lease
 * acquisition, aligned with `server/src/db/migrationRunner.ts`.
 */
export class MongoMigrationBackfillCheckpointStore
  implements MigrationBackfillCheckpointStore
{
  private indexEnsured = false;

  constructor(
    private readonly db: mongoose.mongo.Db,
    private readonly collectionName = "migration_backfill_checkpoints",
  ) {}

  private async collection(): Promise<mongoose.mongo.Collection> {
    const col = this.db.collection(this.collectionName);
    if (!this.indexEnsured) {
      await col.createIndex({ checkpointId: 1 }, { unique: true });
      await col.createIndex({ migrationId: 1, status: 1 });
      this.indexEnsured = true;
    }
    return col;
  }

  private stripMongoId(doc: Record<string, unknown>): MigrationBackfillCheckpoint {
    const { _id: _ignored, ...rest } = doc;
    return rest as unknown as MigrationBackfillCheckpoint;
  }

  async get(checkpointId: string): Promise<MigrationBackfillCheckpoint | null> {
    const col = await this.collection();
    const doc = (await col.findOne({ checkpointId })) as Record<string, unknown> | null;
    return doc ? this.stripMongoId(doc) : null;
  }

  async list(filter?: ListCheckpointsFilter): Promise<MigrationBackfillCheckpoint[]> {
    const col = await this.collection();
    const query: Record<string, unknown> = {};
    if (filter?.migrationId) query.migrationId = filter.migrationId;
    if (filter?.jobName) query.jobName = filter.jobName;
    if (filter?.status) query.status = filter.status;
    const docs = (await col.find(query).sort({ createdAt: 1 }).toArray()) as Array<
      Record<string, unknown>
    >;
    return docs.map((doc) => this.stripMongoId(doc));
  }

  async create(checkpoint: MigrationBackfillCheckpoint): Promise<void> {
    const col = await this.collection();
    try {
      await col.insertOne(clone(checkpoint) as unknown as mongoose.mongo.Document);
    } catch (err) {
      if (typeof err === "object" && err !== null && "code" in err && err.code === 11000) {
        throw new MigrationBackfillError(
          "CHECKPOINT_ALREADY_EXISTS",
          `Checkpoint "${checkpoint.checkpointId}" already exists.`,
        );
      }
      throw new MigrationBackfillError(
        "STORAGE_ERROR",
        `Failed to create checkpoint "${checkpoint.checkpointId}": ${describeError(err)}`,
      );
    }
  }

  async save(checkpoint: MigrationBackfillCheckpoint): Promise<void> {
    const col = await this.collection();
    const res = await col.replaceOne(
      { checkpointId: checkpoint.checkpointId },
      clone(checkpoint) as unknown as mongoose.mongo.Document,
    );
    if (res.matchedCount === 0) {
      throw new MigrationBackfillError(
        "CHECKPOINT_NOT_FOUND",
        `Checkpoint "${checkpoint.checkpointId}" not found.`,
      );
    }
  }

  async acquireLease(
    checkpointId: string,
    owner: string,
    leaseMs: number,
    now: Date,
  ): Promise<{ lease: MigrationBackfillLease; reclaimedExpired: boolean }> {
    const col = await this.collection();
    const existing = await this.get(checkpointId);
    if (!existing) {
      throw new MigrationBackfillError(
        "CHECKPOINT_NOT_FOUND",
        `Checkpoint "${checkpointId}" not found.`,
      );
    }

    const hadExpiredLease =
      existing.lease !== null && Date.parse(existing.lease.expiresAt) <= now.getTime();
    const lease: MigrationBackfillLease = {
      token: randomUUID(),
      owner,
      acquiredAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + leaseMs).toISOString(),
    };

    const updated = await col.findOneAndUpdate(
      {
        checkpointId,
        $or: [
          { lease: null },
          { lease: { $exists: false } },
          { "lease.expiresAt": { $lte: now.toISOString() } },
        ],
      },
      { $set: { lease } },
      { returnDocument: "after" },
    );

    const updatedDoc =
      updated && typeof updated === "object" && "value" in updated
        ? (updated.value as Record<string, unknown> | null)
        : (updated as Record<string, unknown> | null);

    if (!updatedDoc || (updatedDoc.lease as MigrationBackfillLease | undefined)?.token !== lease.token) {
      throw new MigrationBackfillError(
        "LEASE_HELD",
        `Checkpoint "${checkpointId}" is currently locked by another worker.`,
      );
    }

    return { lease, reclaimedExpired: hadExpiredLease };
  }

  async releaseLease(checkpointId: string, token: string): Promise<void> {
    const col = await this.collection();
    await col.updateOne(
      { checkpointId, "lease.token": token },
      { $set: { lease: null } },
    );
  }

  async forceClearLease(checkpointId: string): Promise<void> {
    const col = await this.collection();
    const res = await col.updateOne({ checkpointId }, { $set: { lease: null } });
    if (res.matchedCount === 0) {
      throw new MigrationBackfillError(
        "CHECKPOINT_NOT_FOUND",
        `Checkpoint "${checkpointId}" not found.`,
      );
    }
  }
}

export interface MigrationBackfillManagerOptions {
  now?: () => Date;
}

/**
 * Coordinates lifecycle, leasing, batch checkpointing, retries, and rollback
 * for migration backfills.
 */
export class MigrationBackfillCheckpointManager {
  private readonly nowFn: () => Date;

  constructor(
    private readonly store: MigrationBackfillCheckpointStore,
    options: MigrationBackfillManagerOptions = {},
  ) {
    this.nowFn = options.now ?? (() => new Date());
  }

  async createCheckpoint(
    input: CreateCheckpointInput,
    actor: MigrationBackfillActor | null | undefined,
  ): Promise<MigrationBackfillCheckpoint> {
    const verifiedActor = assertMigrationBackfillAuthorization(
      actor,
      "migration:backfill:write",
    );

    const migrationId = input.migrationId?.trim();
    const jobName = input.jobName?.trim();
    if (!migrationId) {
      throw new MigrationBackfillError("INVALID_INPUT", "migrationId is required.");
    }
    if (!jobName) {
      throw new MigrationBackfillError("INVALID_INPUT", "jobName is required.");
    }
    if (!Number.isInteger(input.targetSchemaVersion) || input.targetSchemaVersion < 1) {
      throw new MigrationBackfillError(
        "INVALID_INPUT",
        "targetSchemaVersion must be a positive integer.",
      );
    }

    const batchSize = input.batchSize ?? DEFAULT_BACKFILL_BATCH_SIZE;
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 5000) {
      throw new MigrationBackfillError(
        "INVALID_INPUT",
        "batchSize must be an integer between 1 and 5000.",
      );
    }

    const maxRecordRetries = input.maxRecordRetries ?? DEFAULT_MAX_RECORD_RETRIES;
    if (!Number.isInteger(maxRecordRetries) || maxRecordRetries < 0 || maxRecordRetries > 20) {
      throw new MigrationBackfillError(
        "INVALID_INPUT",
        "maxRecordRetries must be an integer between 0 and 20.",
      );
    }

    const checkpointId = validateCheckpointId(
      input.checkpointId ?? `${migrationId}:${jobName}`,
    );

    const nowIso = this.nowFn().toISOString();
    const checkpoint: MigrationBackfillCheckpoint = {
      checkpointId,
      migrationId,
      jobName,
      targetSchemaVersion: input.targetSchemaVersion,
      planChecksum: computePlanChecksum({
        migrationId,
        jobName,
        targetSchemaVersion: input.targetSchemaVersion,
        batchSize,
      }),
      status: "created",
      cursor: null,
      batchSize,
      maxRecordRetries,
      totals: {
        scanned: 0,
        planned: 0,
        applied: 0,
        skipped: 0,
        failed: 0,
        retried: 0,
        rolledBack: 0,
      },
      batchesCompleted: 0,
      failedRecords: {},
      undoLog: [],
      lease: null,
      auditTrail: [
        {
          type: "created",
          actor: verifiedActor.sub,
          timestamp: nowIso,
          details: {
            migrationId,
            jobName,
            targetSchemaVersion: input.targetSchemaVersion,
            batchSize,
            maxRecordRetries,
          },
        },
      ],
      createdBy: verifiedActor.sub,
      updatedBy: verifiedActor.sub,
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: null,
      rolledBackAt: null,
      lastError: null,
    };

    await this.store.create(checkpoint);
    return clone(checkpoint);
  }

  async getCheckpoint(
    checkpointId: string,
    actor: MigrationBackfillActor | null | undefined,
  ): Promise<MigrationBackfillCheckpoint> {
    assertMigrationBackfillAuthorization(actor, "migration:backfill:read");
    const cp = await this.store.get(checkpointId);
    if (!cp) {
      throw new MigrationBackfillError(
        "CHECKPOINT_NOT_FOUND",
        `Checkpoint "${checkpointId}" not found.`,
      );
    }
    return cp;
  }

  async listCheckpoints(
    filter: ListCheckpointsFilter | undefined,
    actor: MigrationBackfillActor | null | undefined,
  ): Promise<MigrationBackfillCheckpoint[]> {
    assertMigrationBackfillAuthorization(actor, "migration:backfill:read");
    return this.store.list(filter);
  }

  async pauseCheckpoint(
    checkpointId: string,
    actor: MigrationBackfillActor | null | undefined,
    reason?: string,
  ): Promise<MigrationBackfillCheckpoint> {
    const verifiedActor = assertMigrationBackfillAuthorization(
      actor,
      "migration:backfill:write",
    );
    const cp = await this.store.get(checkpointId);
    if (!cp) {
      throw new MigrationBackfillError(
        "CHECKPOINT_NOT_FOUND",
        `Checkpoint "${checkpointId}" not found.`,
      );
    }
    if (cp.status === "completed" || cp.status === "rolled_back") {
      throw new MigrationBackfillError(
        "INVALID_STATE_TRANSITION",
        `Cannot pause checkpoint "${checkpointId}" in terminal status "${cp.status}".`,
      );
    }

    const nowIso = this.nowFn().toISOString();
    cp.status = "paused";
    cp.updatedBy = verifiedActor.sub;
    cp.updatedAt = nowIso;
    appendAudit(cp, {
      type: "paused",
      actor: verifiedActor.sub,
      timestamp: nowIso,
      details: reason ? { reason } : undefined,
    });
    await this.store.save(cp);
    return clone(cp);
  }

  async reclaimLease(
    checkpointId: string,
    actor: MigrationBackfillActor | null | undefined,
    options: { force?: boolean } = {},
  ): Promise<MigrationBackfillCheckpoint> {
    const verifiedActor = assertMigrationBackfillAuthorization(
      actor,
      "migration:backfill:rollback",
    );
    const cp = await this.store.get(checkpointId);
    if (!cp) {
      throw new MigrationBackfillError(
        "CHECKPOINT_NOT_FOUND",
        `Checkpoint "${checkpointId}" not found.`,
      );
    }
    if (!cp.lease) {
      return cp;
    }

    const now = this.nowFn();
    const isExpired = Date.parse(cp.lease.expiresAt) <= now.getTime();
    if (!isExpired && !options.force) {
      throw new MigrationBackfillError(
        "LEASE_HELD",
        `Lease on "${checkpointId}" is active until ${cp.lease.expiresAt}. Pass force=true to override.`,
      );
    }

    const previousOwner = cp.lease.owner;
    await this.store.forceClearLease(checkpointId);
    const refreshed = (await this.store.get(checkpointId))!;
    if (refreshed.status === "running") {
      refreshed.status = "paused";
    }
    refreshed.updatedBy = verifiedActor.sub;
    refreshed.updatedAt = now.toISOString();
    appendAudit(refreshed, {
      type: "lease_reclaimed",
      actor: verifiedActor.sub,
      timestamp: now.toISOString(),
      details: { previousOwner, forced: Boolean(options.force) },
    });
    await this.store.save(refreshed);
    return clone(refreshed);
  }

  /**
   * Starts or resumes a migration backfill from its saved cursor.
   * - Dry-run mode previews diffs without acquiring a lease, mutating records, or updating the checkpoint.
   * - Live mode acquires an exclusive lease, optionally retries retryable failed records first,
   *   walks batches from `cursor`, records undo snapshots, and persists progress after each batch.
   */
  async runOrResume(
    checkpointId: string,
    job: MigrationBackfillJob,
    actor: MigrationBackfillActor | null | undefined,
    options: RunOrResumeOptions = {},
  ): Promise<RunOrResumeReport> {
    const dryRun = options.dryRun ?? false;
    const verifiedActor = assertMigrationBackfillAuthorization(
      actor,
      dryRun ? "migration:backfill:read" : "migration:backfill:write",
    );

    const cp = await this.store.get(checkpointId);
    if (!cp) {
      throw new MigrationBackfillError(
        "CHECKPOINT_NOT_FOUND",
        `Checkpoint "${checkpointId}" not found.`,
      );
    }

    if (cp.jobName !== job.name) {
      throw new MigrationBackfillError(
        "CHECKSUM_MISMATCH",
        `Checkpoint "${checkpointId}" belongs to job "${cp.jobName}", not "${job.name}".`,
      );
    }

    const expectedChecksum = computePlanChecksum({
      migrationId: cp.migrationId,
      jobName: job.name,
      targetSchemaVersion: cp.targetSchemaVersion,
      batchSize: cp.batchSize,
    });
    if (!options.allowChecksumMismatch && cp.planChecksum !== expectedChecksum) {
      throw new MigrationBackfillError(
        "CHECKSUM_MISMATCH",
        `Checkpoint "${checkpointId}" plan checksum mismatch.`,
      );
    }

    if (cp.status === "rolled_back") {
      throw new MigrationBackfillError(
        "INVALID_STATE_TRANSITION",
        `Checkpoint "${checkpointId}" has been rolled back and cannot be resumed.`,
      );
    }

    // Completed checkpoint is an idempotent no-op.
    if (cp.status === "completed") {
      return {
        checkpointId: cp.checkpointId,
        migrationId: cp.migrationId,
        jobName: cp.jobName,
        dryRun,
        resumedFrom: cp.cursor,
        status: cp.status,
        cursor: cp.cursor,
        scanned: 0,
        planned: 0,
        applied: 0,
        skipped: 0,
        failed: 0,
        retriedSucceeded: 0,
        retriedFailed: 0,
        batchesCommitted: 0,
        unresolvedFailures: Object.keys(cp.failedRecords).length,
        diffs: [],
        diffsTruncated: false,
        failures: [],
        complete: true,
      };
    }

    const maxRecords = options.maxRecords ?? Number.POSITIVE_INFINITY;
    const maxBatches = options.maxBatches ?? Number.POSITIVE_INFINITY;
    const diffLimit = options.diffLimit ?? DEFAULT_DIFF_LIMIT;
    const retryFailedFirst = options.retryFailedFirst ?? true;
    const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    const maxUndoEntries = options.maxUndoEntries ?? DEFAULT_MAX_UNDO_ENTRIES;
    const isRetryableError = options.isRetryableError ?? defaultIsRetryableError;

    const report: RunOrResumeReport = {
      checkpointId: cp.checkpointId,
      migrationId: cp.migrationId,
      jobName: cp.jobName,
      dryRun,
      resumedFrom: cp.cursor,
      status: cp.status,
      cursor: cp.cursor,
      scanned: 0,
      planned: 0,
      applied: 0,
      skipped: 0,
      failed: 0,
      retriedSucceeded: 0,
      retriedFailed: 0,
      batchesCommitted: 0,
      unresolvedFailures: Object.keys(cp.failedRecords).length,
      diffs: [],
      diffsTruncated: false,
      failures: [],
      complete: false,
    };

    // Dry-run path: no lease, no writes, no checkpoint mutation.
    if (dryRun) {
      let cursor = cp.cursor;
      let batches = 0;
      while (report.scanned < maxRecords && batches < maxBatches) {
        const limit = Math.min(cp.batchSize, maxRecords - report.scanned);
        const page = await job.fetchPage(cursor, limit);
        if (page.length === 0) {
          report.complete = true;
          break;
        }
        batches += 1;
        for (const record of page) {
          report.scanned += 1;
          let plan: BackfillPlan;
          try {
            plan = job.plan(record);
          } catch (err) {
            report.failed += 1;
            report.failures.push({
              id: record.id,
              error: describeError(err),
              retryable: isRetryableError(err),
              attempts: 1,
            });
            continue;
          }
          if (plan.kind === "skip") {
            report.skipped += 1;
            continue;
          }
          report.planned += 1;
          if (report.diffs.length < diffLimit) {
            report.diffs.push({
              id: record.id,
              changes: diffOf(record, plan.changes),
            });
          } else {
            report.diffsTruncated = true;
          }
        }
        cursor = page[page.length - 1].id;
        report.cursor = cursor;
        if (page.length < limit) {
          report.complete = true;
          break;
        }
      }
      return report;
    }

    // Live execution path: acquire exclusive lease.
    const now = this.nowFn();
    const { lease, reclaimedExpired } = await this.store.acquireLease(
      checkpointId,
      verifiedActor.sub,
      leaseMs,
      now,
    );

    const active = (await this.store.get(checkpointId))!;
    const wasResumed = active.status !== "created";
    active.status = "running";
    active.lease = lease;
    active.lastError = null;
    active.updatedBy = verifiedActor.sub;
    active.updatedAt = now.toISOString();
    if (reclaimedExpired) {
      appendAudit(active, {
        type: "lease_reclaimed",
        actor: verifiedActor.sub,
        timestamp: now.toISOString(),
        details: { newToken: lease.token },
      });
    }
    appendAudit(active, {
      type: wasResumed ? "resumed" : "started",
      actor: verifiedActor.sub,
      timestamp: now.toISOString(),
      details: { resumedFrom: active.cursor },
    });
    await this.store.save(active);

    try {
      // Phase 1: Retry previously failed retryable records before advancing cursor.
      if (retryFailedFirst && job.fetchById) {
        const retryableIds = Object.values(active.failedRecords)
          .filter((entry) => entry.retryable && entry.attempts < active.maxRecordRetries)
          .map((entry) => entry.id);

        for (const failedId of retryableIds) {
          const entry = active.failedRecords[failedId];
          const attemptTime = this.nowFn().toISOString();
          try {
            const record = await job.fetchById(failedId);
            if (!record) {
              delete active.failedRecords[failedId];
              continue;
            }
            const plan = job.plan(record);
            if (plan.kind === "update") {
              const before = captureBeforeImage(record, plan.changes);
              await job.apply(record, plan.changes);
              if (active.undoLog.length < maxUndoEntries) {
                active.undoLog.push({
                  recordId: record.id,
                  batchNumber: active.batchesCompleted,
                  before,
                  after: clone(plan.changes),
                  appliedAt: attemptTime,
                });
              }
              active.totals.applied += 1;
              report.applied += 1;
            } else {
              active.totals.skipped += 1;
              report.skipped += 1;
            }
            delete active.failedRecords[failedId];
            active.totals.retried += 1;
            report.retriedSucceeded += 1;
            appendAudit(active, {
              type: "retry_succeeded",
              actor: verifiedActor.sub,
              timestamp: attemptTime,
              details: { recordId: failedId, attempts: entry.attempts + 1 },
            });
          } catch (err) {
            const nextAttempts = entry.attempts + 1;
            const retryable =
              isRetryableError(err) && nextAttempts < active.maxRecordRetries;
            const message = describeError(err);
            active.failedRecords[failedId] = {
              id: failedId,
              error: message,
              attempts: nextAttempts,
              retryable,
              lastAttemptAt: attemptTime,
              phase: "apply",
            };
            report.retriedFailed += 1;
            report.failures.push({
              id: failedId,
              error: message,
              retryable,
              attempts: nextAttempts,
            });
            appendAudit(active, {
              type: retryable ? "retry_failed" : "retry_exhausted",
              actor: verifiedActor.sub,
              timestamp: attemptTime,
              details: { recordId: failedId, attempts: nextAttempts, error: message },
            });
          }
        }
        if (retryableIds.length > 0) {
          active.updatedAt = this.nowFn().toISOString();
          await this.store.save(active);
        }
      }

      // Phase 2: Scan and apply pages from saved cursor.
      let exhausted = false;
      while (report.scanned < maxRecords && report.batchesCommitted < maxBatches) {
        const limit = Math.min(active.batchSize, maxRecords - report.scanned);
        const page = await job.fetchPage(active.cursor, limit);
        if (page.length === 0) {
          exhausted = true;
          break;
        }

        const nextBatchNumber = active.batchesCompleted + 1;
        for (const record of page) {
          report.scanned += 1;
          active.totals.scanned += 1;

          let plan: BackfillPlan;
          try {
            plan = job.plan(record);
          } catch (err) {
            const retryable = isRetryableError(err) && 1 < active.maxRecordRetries;
            const message = describeError(err);
            report.failed += 1;
            active.totals.failed += 1;
            active.failedRecords[record.id] = {
              id: record.id,
              error: message,
              attempts: 1,
              retryable,
              lastAttemptAt: this.nowFn().toISOString(),
              phase: "plan",
            };
            report.failures.push({
              id: record.id,
              error: message,
              retryable,
              attempts: 1,
            });
            continue;
          }

          if (plan.kind === "skip") {
            report.skipped += 1;
            active.totals.skipped += 1;
            continue;
          }

          report.planned += 1;
          active.totals.planned += 1;

          try {
            const before = captureBeforeImage(record, plan.changes);
            await job.apply(record, plan.changes);
            report.applied += 1;
            active.totals.applied += 1;
            if (active.undoLog.length < maxUndoEntries) {
              active.undoLog.push({
                recordId: record.id,
                batchNumber: nextBatchNumber,
                before,
                after: clone(plan.changes),
                appliedAt: this.nowFn().toISOString(),
              });
            }
          } catch (err) {
            const retryable = isRetryableError(err) && 1 < active.maxRecordRetries;
            const message = describeError(err);
            report.failed += 1;
            active.totals.failed += 1;
            active.failedRecords[record.id] = {
              id: record.id,
              error: message,
              attempts: 1,
              retryable,
              lastAttemptAt: this.nowFn().toISOString(),
              phase: "apply",
            };
            report.failures.push({
              id: record.id,
              error: message,
              retryable,
              attempts: 1,
            });
          }
        }

        // Verify lease ownership before committing batch checkpoint.
        const currentStored = await this.store.get(checkpointId);
        if (!currentStored?.lease || currentStored.lease.token !== lease.token) {
          throw new MigrationBackfillError(
            "LEASE_LOST",
            `Lease lost for checkpoint "${checkpointId}" before committing batch ${nextBatchNumber}.`,
          );
        }

        active.cursor = page[page.length - 1].id;
        active.batchesCompleted = nextBatchNumber;
        report.cursor = active.cursor;
        report.batchesCommitted += 1;
        const commitTime = this.nowFn().toISOString();
        active.updatedAt = commitTime;
        active.updatedBy = verifiedActor.sub;
        appendAudit(active, {
          type: "batch_committed",
          actor: verifiedActor.sub,
          timestamp: commitTime,
          details: {
            batchNumber: nextBatchNumber,
            cursor: active.cursor,
            batchSize: page.length,
          },
        });
        await this.store.save(active);

        if (page.length < limit) {
          exhausted = true;
          break;
        }
      }

      const unresolved = Object.keys(active.failedRecords).length;
      const finishTime = this.nowFn().toISOString();
      active.updatedAt = finishTime;
      active.updatedBy = verifiedActor.sub;

      if (exhausted && unresolved === 0) {
        active.status = "completed";
        active.completedAt = finishTime;
        report.complete = true;
        appendAudit(active, {
          type: "completed",
          actor: verifiedActor.sub,
          timestamp: finishTime,
          details: { totals: active.totals },
        });
      } else if (exhausted && unresolved > 0) {
        active.status = "failed";
        active.lastError = `${unresolved} record(s) failed during migration backfill.`;
        report.complete = false;
        appendAudit(active, {
          type: "failed",
          actor: verifiedActor.sub,
          timestamp: finishTime,
          details: { unresolvedFailures: unresolved },
        });
      } else {
        // Staged run hit maxRecords or maxBatches -> cleanly pause for next resume.
        active.status = "paused";
        report.complete = false;
        appendAudit(active, {
          type: "paused",
          actor: verifiedActor.sub,
          timestamp: finishTime,
          details: { cursor: active.cursor, reason: "staged_limit_reached" },
        });
      }

      active.lease = null;
      await this.store.save(active);

      report.status = active.status;
      report.cursor = active.cursor;
      report.unresolvedFailures = unresolved;
      return report;
    } catch (err) {
      if (err instanceof MigrationBackfillError && err.code === "LEASE_LOST") {
        throw err;
      }
      const failTime = this.nowFn().toISOString();
      const message = describeError(err);
      try {
        const latest = await this.store.get(checkpointId);
        if (latest && latest.lease?.token === lease.token) {
          latest.status = "failed";
          latest.lastError = message;
          latest.lease = null;
          latest.updatedAt = failTime;
          latest.updatedBy = verifiedActor.sub;
          appendAudit(latest, {
            type: "failed",
            actor: verifiedActor.sub,
            timestamp: failTime,
            details: { error: message },
          });
          await this.store.save(latest);
        }
      } catch {
        // Best-effort failure persistence; always release lease in finally.
      }
      throw err;
    } finally {
      await this.store.releaseLease(checkpointId, lease.token);
    }
  }

  /**
   * Explicitly retries failed records tracked on a checkpoint.
   */
  async retryFailedRecords(
    checkpointId: string,
    job: MigrationBackfillJob,
    actor: MigrationBackfillActor | null | undefined,
    options: RetryFailedOptions = {},
  ): Promise<RetryFailedReport> {
    const verifiedActor = assertMigrationBackfillAuthorization(
      actor,
      "migration:backfill:write",
    );

    if (!job.fetchById) {
      throw new MigrationBackfillError(
        "INVALID_INPUT",
        `Job "${job.name}" does not implement fetchById required for targeted record retries.`,
      );
    }

    const cp = await this.store.get(checkpointId);
    if (!cp) {
      throw new MigrationBackfillError(
        "CHECKPOINT_NOT_FOUND",
        `Checkpoint "${checkpointId}" not found.`,
      );
    }
    if (cp.status === "rolled_back" || cp.status === "completed") {
      throw new MigrationBackfillError(
        "INVALID_STATE_TRANSITION",
        `Cannot retry failed records on checkpoint "${checkpointId}" with status "${cp.status}".`,
      );
    }

    const now = this.nowFn();
    const { lease } = await this.store.acquireLease(
      checkpointId,
      verifiedActor.sub,
      options.leaseMs ?? DEFAULT_LEASE_MS,
      now,
    );

    const active = (await this.store.get(checkpointId))!;
    const isRetryableError = options.isRetryableError ?? defaultIsRetryableError;
    const requestedIds = options.recordIds ?? Object.keys(active.failedRecords);

    const results: RetryFailedReport["results"] = [];
    let attempted = 0;
    let succeeded = 0;
    let failed = 0;
    let exhausted = 0;

    try {
      for (const id of requestedIds) {
        const entry = active.failedRecords[id];
        if (!entry) {
          results.push({ id, outcome: "not_found" });
          continue;
        }
        if (options.forceResetAttempts) {
          entry.attempts = 0;
          entry.retryable = true;
        }
        if (!entry.retryable || entry.attempts >= active.maxRecordRetries) {
          exhausted += 1;
          results.push({
            id,
            outcome: "exhausted",
            error: `Record "${id}" reached max retries (${active.maxRecordRetries}).`,
          });
          continue;
        }

        attempted += 1;
        const attemptTime = this.nowFn().toISOString();
        try {
          const record = await job.fetchById(id);
          if (!record) {
            delete active.failedRecords[id];
            succeeded += 1;
            results.push({ id, outcome: "succeeded" });
            continue;
          }
          const plan = job.plan(record);
          if (plan.kind === "update") {
            const before = captureBeforeImage(record, plan.changes);
            await job.apply(record, plan.changes);
            active.undoLog.push({
              recordId: record.id,
              batchNumber: active.batchesCompleted,
              before,
              after: clone(plan.changes),
              appliedAt: attemptTime,
            });
            active.totals.applied += 1;
          } else {
            active.totals.skipped += 1;
          }
          delete active.failedRecords[id];
          active.totals.retried += 1;
          succeeded += 1;
          results.push({ id, outcome: "succeeded" });
          appendAudit(active, {
            type: "retry_succeeded",
            actor: verifiedActor.sub,
            timestamp: attemptTime,
            details: { recordId: id, attempts: entry.attempts + 1 },
          });
        } catch (err) {
          const nextAttempts = entry.attempts + 1;
          const stillRetryable =
            isRetryableError(err) && nextAttempts < active.maxRecordRetries;
          const message = describeError(err);
          active.failedRecords[id] = {
            id,
            error: message,
            attempts: nextAttempts,
            retryable: stillRetryable,
            lastAttemptAt: attemptTime,
            phase: "apply",
          };
          if (stillRetryable) {
            failed += 1;
            results.push({ id, outcome: "failed", error: message });
          } else {
            exhausted += 1;
            results.push({ id, outcome: "exhausted", error: message });
          }
          appendAudit(active, {
            type: stillRetryable ? "retry_failed" : "retry_exhausted",
            actor: verifiedActor.sub,
            timestamp: attemptTime,
            details: { recordId: id, attempts: nextAttempts, error: message },
          });
        }
      }

      const remaining = Object.keys(active.failedRecords).length;
      const finishTime = this.nowFn().toISOString();
      if (remaining === 0 && active.status === "failed") {
        active.status = "paused";
        active.lastError = null;
      }
      active.updatedAt = finishTime;
      active.updatedBy = verifiedActor.sub;
      active.lease = null;
      await this.store.save(active);

      return {
        checkpointId: active.checkpointId,
        attempted,
        succeeded,
        failed,
        exhausted,
        remainingFailures: remaining,
        status: active.status,
        results,
      };
    } finally {
      await this.store.releaseLease(checkpointId, lease.token);
    }
  }

  /**
   * Rolls back applied changes in LIFO order using the checkpoint's undo log.
   * Requires `migration:backfill:rollback` (or `admin`) scope.
   */
  async rollbackCheckpoint(
    checkpointId: string,
    job: MigrationBackfillJob,
    actor: MigrationBackfillActor | null | undefined,
    options: RollbackOptions = {},
  ): Promise<RollbackReport> {
    const verifiedActor = assertMigrationBackfillAuthorization(
      actor,
      "migration:backfill:rollback",
    );
    const dryRun = options.dryRun ?? false;

    const cp = await this.store.get(checkpointId);
    if (!cp) {
      throw new MigrationBackfillError(
        "CHECKPOINT_NOT_FOUND",
        `Checkpoint "${checkpointId}" not found.`,
      );
    }
    if (cp.status === "rolled_back") {
      return {
        checkpointId: cp.checkpointId,
        dryRun,
        reverted: 0,
        failed: 0,
        remainingUndoEntries: 0,
        status: "rolled_back",
        diffs: [],
        failures: [],
      };
    }
    if (cp.undoLog.length === 0) {
      throw new MigrationBackfillError(
        "ROLLBACK_UNSUPPORTED",
        `Checkpoint "${checkpointId}" has no recorded undo log entries to roll back.`,
      );
    }

    const maxRecords = options.maxRecords ?? cp.undoLog.length;
    const reversedEntries = [...cp.undoLog].reverse().slice(0, maxRecords);

    if (dryRun) {
      return {
        checkpointId: cp.checkpointId,
        dryRun: true,
        reverted: 0,
        failed: 0,
        remainingUndoEntries: cp.undoLog.length,
        status: cp.status,
        diffs: reversedEntries.map((entry) => ({
          recordId: entry.recordId,
          restore: clone(entry.before),
        })),
        failures: [],
      };
    }

    const now = this.nowFn();
    const { lease } = await this.store.acquireLease(
      checkpointId,
      verifiedActor.sub,
      options.leaseMs ?? DEFAULT_LEASE_MS,
      now,
    );

    const active = (await this.store.get(checkpointId))!;
    const revertedIds: number[] = [];
    const diffs: RollbackReport["diffs"] = [];
    const failures: RollbackReport["failures"] = [];

    try {
      const totalEntries = active.undoLog.length;
      const startIndex = Math.max(0, totalEntries - maxRecords);

      for (let idx = totalEntries - 1; idx >= startIndex; idx -= 1) {
        const entry = active.undoLog[idx];
        try {
          if (job.revert) {
            await job.revert(entry.recordId, entry.before);
          } else {
            await job.apply({ id: entry.recordId, data: {} }, entry.before);
          }
          revertedIds.push(idx);
          diffs.push({ recordId: entry.recordId, restore: clone(entry.before) });
          active.totals.rolledBack += 1;
        } catch (err) {
          failures.push({
            recordId: entry.recordId,
            error: describeError(err),
          });
        }
      }

      // Remove successfully reverted entries from undoLog.
      const revertedSet = new Set(revertedIds);
      active.undoLog = active.undoLog.filter((_, idx) => !revertedSet.has(idx));

      const finishTime = this.nowFn().toISOString();
      if (active.undoLog.length === 0 && failures.length === 0) {
        active.status = "rolled_back";
        active.rolledBackAt = finishTime;
        active.cursor = null;
      } else if (failures.length > 0) {
        active.status = "failed";
        active.lastError = `Rollback failed for ${failures.length} record(s).`;
      } else {
        active.status = "paused";
      }

      active.updatedAt = finishTime;
      active.updatedBy = verifiedActor.sub;
      active.lease = null;
      appendAudit(active, {
        type: "rolled_back",
        actor: verifiedActor.sub,
        timestamp: finishTime,
        details: {
          reverted: revertedIds.length,
          failed: failures.length,
          remainingUndoEntries: active.undoLog.length,
        },
      });
      await this.store.save(active);

      return {
        checkpointId: active.checkpointId,
        dryRun: false,
        reverted: revertedIds.length,
        failed: failures.length,
        remainingUndoEntries: active.undoLog.length,
        status: active.status,
        diffs,
        failures,
      };
    } finally {
      await this.store.releaseLease(checkpointId, lease.token);
    }
  }
}
