/**
 * Background job queue — enqueue, retry with backoff, dead-letter, observability.
 *
 * Requirements:
 * - Jobs can be enqueued, retried, and observed.
 * - Failed jobs do not silently disappear — after maxAttempts they go to dead_letter.
 * - Retry uses exponential backoff: delay = baseDelay * 2^(attempt-1) (deterministic for tests).
 * - Idempotency via dedupeKey: enqueue with same key within window returns existing job.
 * - Payloads are small and versioned (see types.ts).
 * - Avoid long-running work in request handlers — enqueue instead.
 */

import crypto from "crypto";
import JobRecord from "../models/JobRecord";
import type { JobType, JobPayload, EnqueueOptions, JobRecordDTO } from "./types";

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_DEDUPE_WINDOW_MS = 60_000;

/**
 * Admission ceilings for expensive background work (#1009).
 *
 * Every queued job consumes worker time, database connections, and downstream
 * capacity. A request burst that enqueues thousands of exports or analytics
 * runs must get a fast, retryable rejection instead of growing the queue
 * without bound and starving settlement work.
 *
 * Limits count `pending` + `processing` jobs per type. Settlement and
 * entitlement repairs keep generous ceilings because they are the critical
 * path; expensive reporting/cleanup work is deliberately tighter.
 *
 * Override per environment:
 *   JOB_QUEUE_MAX_PENDING_EXPORT_CSV=10
 *   JOB_QUEUE_MAX_PENDING_ANALYTICS_AGGREGATE=25
 *
 * A value of 0 disables the ceiling for that type (not recommended in
 * production; documented for controlled maintenance windows).
 */
export const DEFAULT_MAX_PENDING_BY_TYPE: Record<JobType, number> = {
  settlement_poll: 1_000,
  entitlement_repair: 500,
  analytics_aggregate: 50,
  export_csv: 25,
  stale_dispute_cleanup: 10,
  retention_cleanup: 5,
  stale_cache_repair: 50,
};

export interface QueuePressure {
  type: JobType;
  limit: number;
  pending: number;
  processing: number;
  total: number;
  saturated: boolean;
  /** Suggested client retry delay when saturated. */
  retryAfterMs: number;
}

export class QueueBackpressureError extends Error {
  readonly code = "queue_backpressure";
  readonly httpStatus = 429;
  readonly type: JobType;
  readonly limit: number;
  readonly pending: number;
  readonly processing: number;
  readonly retryAfterMs: number;

  constructor(pressure: QueuePressure) {
    super(
      `Queue for ${pressure.type} is at capacity (${pressure.total}/${pressure.limit} pending+processing). Retry after ${pressure.retryAfterMs}ms.`,
    );
    this.name = "QueueBackpressureError";
    this.type = pressure.type;
    this.limit = pressure.limit;
    this.pending = pressure.pending;
    this.processing = pressure.processing;
    this.retryAfterMs = pressure.retryAfterMs;
  }
}

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

export function maxPendingForType(type: JobType, env: NodeJS.ProcessEnv = process.env): number {
  const key = `JOB_QUEUE_MAX_PENDING_${type.toUpperCase()}`;
  return positiveInteger(env[key], DEFAULT_MAX_PENDING_BY_TYPE[type] ?? 50);
}

const MIN_RETRY_AFTER_MS = 1_000;

/** Current depth and saturation state for one job type. */
export async function getQueuePressure(
  type: JobType,
  limit = maxPendingForType(type),
): Promise<QueuePressure> {
  const [rows, next] = await Promise.all([
    JobRecord.aggregate([
      { $match: { type, status: { $in: ["pending", "processing"] } } },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
    JobRecord.findOne({ type, status: "pending" })
      .sort({ nextRunAt: 1 })
      .select("nextRunAt")
      .lean(),
  ]);

  let pending = 0;
  let processing = 0;
  for (const row of rows as Array<{ _id: string; count: number }>) {
    if (row._id === "pending") pending = row.count;
    if (row._id === "processing") processing = row.count;
  }
  const total = pending + processing;

  let retryAfterMs = MIN_RETRY_AFTER_MS;
  if (limit > 0 && total >= limit && next?.nextRunAt) {
    const wait = new Date(next.nextRunAt).getTime() - Date.now();
    retryAfterMs = Math.max(MIN_RETRY_AFTER_MS, wait);
  }

  return {
    type,
    limit,
    pending,
    processing,
    total,
    saturated: limit > 0 && total >= limit,
    retryAfterMs,
  };
}

/**
 * Throw a retryable 429 when admitting another job would exceed the type's
 * ceiling. Admission is a database count, so it is self-healing after a
 * worker restart (no leaked in-memory semaphore). Two processes can race in
 * the tiny window between count and insert; the ceiling is therefore a
 * strict serial bound and a best-effort concurrent bound. Workers additionally
 * drain at their own concurrency, so an overshoot cannot grow without limit.
 */
export async function assertQueueCapacity(
  type: JobType,
  options: { maxPending?: number } = {},
): Promise<QueuePressure> {
  const limit = options.maxPending ?? maxPendingForType(type);
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError("maxPending must be a non-negative safe integer");
  }
  const pressure = await getQueuePressure(type, limit);
  if (pressure.saturated) throw new QueueBackpressureError(pressure);
  return pressure;
}

function toDto(doc: any): JobRecordDTO {
  return {
    id: String(doc._id),
    type: doc.type,
    status: doc.status,
    payload: doc.payload,
    attempts: doc.attempts,
    maxAttempts: doc.maxAttempts,
    lastError: doc.lastError,
    correlationId: doc.correlationId ?? null,
    nextRunAt: doc.nextRunAt,
    createdAt: doc.createdAt,
    archivedAt: doc.archivedAt ?? null,
    outageDeferrals: doc.outageDeferrals ?? 0,
  };
}

function hashPayload(payload: JobPayload): string {
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

export function computeBackoffDelayMs(attempt: number, baseDelayMs = DEFAULT_BASE_DELAY_MS): number {
  // Deterministic exponential backoff, no random jitter (keeps tests stable).
  // attempt is 1-indexed for the retry that just failed.
  return baseDelayMs * Math.pow(2, Math.max(0, attempt - 1));
}

export async function enqueueJob(
  type: JobType,
  payload: JobPayload,
  options: EnqueueOptions = {}
): Promise<JobRecordDTO> {
  if (!payload || typeof payload.version !== "number") {
    throw new Error("Job payload must be versioned with a numeric `version` field.");
  }
  const payloadJson = JSON.stringify(payload);
  if (payloadJson.length > 4096) {
    throw new Error(`Job payload too large: ${payloadJson.length} bytes > 4096 (keep payloads small and versioned).`);
  }

  const dedupeKey = options.dedupeKey ?? `${type}:${hashPayload(payload)}`;
  const dedupeWindowMs = options.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;

  // Idempotency: if a pending/processing job with same dedupeKey was created
  // within the window, return it instead of duplicating.
  if (dedupeKey) {
    const since = new Date(Date.now() - dedupeWindowMs);
    const existing = await JobRecord.findOne({
      type,
      dedupeKey,
      status: { $in: ["pending", "processing"] },
      createdAt: { $gte: since },
    }).sort({ createdAt: -1 });
    if (existing) {
      // A retry of an already queued job is never rejected by backpressure;
      // returning the existing id is what makes callers' retries idempotent.
      return toDto(existing);
    }
  }

  await assertQueueCapacity(type, { maxPending: options.maxPending });

  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const delayMs = options.delayMs ?? 0;
  const nextRunAt = new Date(Date.now() + delayMs);

  const doc = await JobRecord.create({
    type,
    status: "pending",
    payload,
    payloadVersion: payload.version,
    dedupeKey,
    attempts: 0,
    maxAttempts,
    lastError: null,
    nextRunAt,
    correlationId: options.correlationId ?? null,
  });

  return toDto(doc);
}

export async function getJobById(id: string): Promise<JobRecordDTO | null> {
  const doc = await JobRecord.findById(id);
  return doc ? toDto(doc) : null;
}

export async function listJobs(filter: { status?: string; type?: JobType; limit?: number } = {}): Promise<JobRecordDTO[]> {
  const query: any = {};
  if (filter.status) query.status = filter.status;
  if (filter.type) query.type = filter.type;
  const docs = await JobRecord.find(query).sort({ createdAt: -1, _id: -1 }).limit(filter.limit ?? 50);
  return docs.map(toDto);
}

export async function getDeadLetterJobs(limit = 50): Promise<JobRecordDTO[]> {
  return listJobs({ status: "dead_letter", limit });
}

/**
 * Claim the next due job (atomically). Uses findOneAndUpdate with status/nextRunAt.
 * `workerId` is for observability / leasing.
 */
export async function claimNextJob(workerId: string): Promise<JobRecordDTO | null> {
  const now = new Date();
  const doc = await JobRecord.findOneAndUpdate(
    {
      status: "pending",
      nextRunAt: { $lte: now },
    },
    {
      $set: { status: "processing", lockedAt: now, lockedBy: workerId },
    },
    { sort: { nextRunAt: 1, createdAt: 1 }, returnDocument: "after" }
  );
  return doc ? toDto(doc) : null;
}

/** Thrown when a worker reports on a job whose lease it no longer holds. */
export class JobLeaseLostError extends Error {
  readonly code = "job_lease_lost";
  constructor(id: string, workerId: string) {
    super(`Worker ${workerId} no longer holds the lease on job ${id}`);
    this.name = "JobLeaseLostError";
  }
}

/**
 * Only the worker holding the lease may report on a job (#1330). Without a
 * workerId the old unguarded behaviour is kept for existing callers.
 */
function ownedBy(id: string, workerId?: string) {
  return workerId ? { _id: id, status: "processing", lockedBy: workerId } : { _id: id };
}

const historyEntry = (attempt: number | undefined, at: Date, error: string) => ({
  $each: [{ attempt, at, error: error.slice(0, 500) }],
  $slice: -10,
});

/** Returns false when `workerId` was given and no longer owns the job. */
export async function markJobCompleted(id: string, workerId?: string): Promise<boolean> {
  const updated = await JobRecord.findOneAndUpdate(ownedBy(id, workerId), {
    $set: { status: "completed", completedAt: new Date(), lastError: null, lockedAt: null, lockedBy: null },
  });
  return Boolean(updated);
}

export async function markJobFailed(
  id: string,
  error: string,
  opts: { baseDelayMs?: number; workerId?: string } = {}
): Promise<JobRecordDTO> {
  const doc = await JobRecord.findById(id);
  if (!doc) throw new Error(`Job ${id} not found`);
  const attempts = doc.attempts + 1;
  const willRetry = attempts < doc.maxAttempts;
  const now = new Date();
  const message = String(error);

  // Dead-letter when out of attempts: failed jobs never silently disappear.
  const $set: Record<string, unknown> = willRetry
    ? { status: "pending", nextRunAt: new Date(now.getTime() + computeBackoffDelayMs(attempts, opts.baseDelayMs)) }
    : { status: "dead_letter" };
  const updated = await JobRecord.findOneAndUpdate(
    ownedBy(id, opts.workerId),
    {
      $set: { ...$set, lastError: message.slice(0, 2000), lockedAt: null, lockedBy: null },
      $inc: { attempts: 1 },
      $push: { attemptHistory: historyEntry(attempts, now, message) },
    },
    { returnDocument: "after" }
  );
  if (!updated) throw new JobLeaseLostError(id, opts.workerId!);
  return toDto(updated);
}

/** Outage deferrals allowed before a dependency failure counts as an attempt. */
export const DEFAULT_MAX_OUTAGE_DEFERRALS = 20;
const MAX_OUTAGE_DEFER_DELAY_MS = 5 * 60_000;

export function maxOutageDeferrals(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInteger(env.JOB_QUEUE_MAX_OUTAGE_DEFERRALS, DEFAULT_MAX_OUTAGE_DEFERRALS);
}

/**
 * Put a job back to `pending` because a dependency is down (#1329). Does not
 * spend an attempt, so an outage cannot dead-letter the whole queue; the
 * caller enforces the deferral cap. Throws JobLeaseLostError if not owned.
 */
export async function deferJob(
  id: string,
  workerId: string,
  reason: string,
  opts: { deferrals: number; baseDelayMs?: number }
): Promise<JobRecordDTO> {
  const now = new Date();
  const delayMs = Math.min(MAX_OUTAGE_DEFER_DELAY_MS, computeBackoffDelayMs(opts.deferrals + 1, opts.baseDelayMs));
  const error = `Deferred (dependency outage): ${reason}`;
  const updated = await JobRecord.findOneAndUpdate(
    ownedBy(id, workerId),
    {
      $set: { status: "pending", nextRunAt: new Date(now.getTime() + delayMs), lastError: error.slice(0, 2000), lockedAt: null, lockedBy: null },
      $inc: { outageDeferrals: 1 },
      $push: { attemptHistory: historyEntry(undefined, now, error) },
    },
    { returnDocument: "after" }
  );
  if (!updated) throw new JobLeaseLostError(id, workerId);
  return toDto(updated);
}

export class DeadLetterRequeueError extends Error {
  constructor(readonly httpStatus: 404 | 409, message: string) {
    super(message);
    this.name = "DeadLetterRequeueError";
  }
}

/**
 * Atomically move one dead-letter job back to `pending` (#1331). Concurrent
 * requeues of the same job cannot both succeed: the second sees 409.
 */
export async function requeueDeadLetter(
  id: string,
  opts: { requestedBy?: string; reason?: string } = {}
): Promise<JobRecordDTO> {
  const now = new Date();
  const note = `Requeued by ${opts.requestedBy ?? "unknown"}${opts.reason ? `: ${opts.reason}` : ""}`;
  // `archivedAt: null` also matches legacy records that lack the field.
  const updated = await JobRecord.findOneAndUpdate(
    { _id: id, status: "dead_letter", archivedAt: null },
    {
      $set: { status: "pending", nextRunAt: now, lastError: null, attempts: 0, outageDeferrals: 0, lockedAt: null, lockedBy: null },
      $push: { attemptHistory: historyEntry(undefined, now, note) },
    },
    { returnDocument: "after" }
  );
  if (updated) return toDto(updated);

  const doc = await JobRecord.findById(id);
  if (!doc) throw new DeadLetterRequeueError(404, `Job ${id} not found`);
  if (doc.archivedAt) throw new DeadLetterRequeueError(409, `Job ${id} is archived and cannot be requeued`);
  throw new DeadLetterRequeueError(409, `Job ${id} is not dead_letter (status=${doc.status})`);
}

const WALLET_PATTERN = /\bG[A-Z2-7]{55}\b/g;

export type RedactedJob = Omit<JobRecordDTO, "payload"> & {
  payloadVersion: number | null;
  payloadKeys: string[];
};

/**
 * View safe for jobs:read callers (#1331): payload values dropped, error cut
 * to 500 chars with Stellar wallet addresses masked.
 */
export function redactJob(job: JobRecordDTO): RedactedJob {
  const { payload, ...rest } = job;
  const fields = (payload ?? {}) as unknown as Record<string, unknown>;
  return {
    ...rest,
    payloadVersion: typeof fields.version === "number" ? fields.version : null,
    payloadKeys: Object.keys(fields).sort(),
    lastError: job.lastError ? job.lastError.slice(0, 500).replace(WALLET_PATTERN, "G…") : null,
  };
}

export const JOB_STATUSES = ["pending", "processing", "completed", "failed", "dead_letter"] as const;

export interface JobInvariantInput {
  _id?: unknown;
  id?: string;
  status: string;
  attempts?: number;
  maxAttempts?: number;
  outageDeferrals?: number;
  lockedBy?: string | null;
  lockedAt?: Date | null;
}

export type JobInvariantCode =
  | "unknown_status"
  | "negative_counter"
  | "attempts_exceed_max"
  | "processing_without_owner"
  | "owner_without_processing";

/**
 * Attempt balance and lease ownership invariants for one record (#1330).
 * Returns every violated code; an empty array means the record is sound.
 */
export function checkJobInvariants(job: JobInvariantInput): JobInvariantCode[] {
  const out: JobInvariantCode[] = [];
  const attempts = job.attempts ?? 0;
  const maxAttempts = job.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  if (!(JOB_STATUSES as readonly string[]).includes(job.status)) out.push("unknown_status");
  if (attempts < 0 || (job.outageDeferrals ?? 0) < 0) out.push("negative_counter");
  if (attempts > maxAttempts) out.push("attempts_exceed_max");
  const owned = Boolean(job.lockedBy) && Boolean(job.lockedAt);
  if (job.status === "processing" && !owned) out.push("processing_without_owner");
  if (job.status !== "processing" && (job.lockedBy || job.lockedAt)) out.push("owner_without_processing");
  return out;
}

/** Scan for records that break an invariant. Read-only; repair is manual. */
export async function scanJobInvariants(
  limit = 100
): Promise<Array<{ id: string; type: string; status: string; violations: JobInvariantCode[] }>> {
  const docs = await JobRecord.find({
    $or: [
      { status: { $nin: [...JOB_STATUSES] } },
      { attempts: { $lt: 0 } },
      { outageDeferrals: { $lt: 0 } },
      { $expr: { $gt: ["$attempts", { $ifNull: ["$maxAttempts", DEFAULT_MAX_ATTEMPTS] }] } },
      { status: "processing", $or: [{ lockedBy: null }, { lockedAt: null }] },
      { status: { $ne: "processing" }, $or: [{ lockedBy: { $ne: null } }, { lockedAt: { $ne: null } }] },
    ],
  })
    .limit(limit)
    .lean();
  return (docs as any[]).map((doc) => ({
    id: String(doc._id),
    type: doc.type,
    status: doc.status,
    violations: checkJobInvariants(doc),
  }));
}

/** Longer than any healthy job should run; a live job past this would run twice. */
export const DEFAULT_STALE_JOB_LEASE_MS = 15 * 60_000;

/**
 * Release jobs left in `processing` by a worker that died. The abandoned run
 * counts as an attempt, so a job that keeps killing its worker is dead-lettered.
 * Safe to run from several processes and to repeat after an interruption.
 */
export async function recoverStaleJobs(
  leaseMs = DEFAULT_STALE_JOB_LEASE_MS,
  now = new Date()
): Promise<{ requeued: number; deadLettered: number }> {
  const stale = { status: "processing", lockedAt: { $lt: new Date(now.getTime() - leaseMs) } };
  const error = "Worker lease expired";
  const release = (status: "pending" | "dead_letter") => ({
    $set: { status, lastError: error, nextRunAt: now, lockedAt: null, lockedBy: null },
    $inc: { attempts: 1 },
    $push: { attemptHistory: { $each: [{ at: now, error }], $slice: -10 } },
  });

  // Exhausted jobs first, so the second update cannot pick them up.
  const dead = await JobRecord.updateMany(
    { ...stale, $expr: { $gte: [{ $add: ["$attempts", 1] }, "$maxAttempts"] } },
    release("dead_letter")
  );
  const requeued = await JobRecord.updateMany(stale, release("pending"));
  return { requeued: requeued.modifiedCount, deadLettered: dead.modifiedCount };
}

// ── Helpers for tests / observability ───────────────────────────────────────

export async function countJobsByStatus(): Promise<Record<string, number>> {
  const agg = await JobRecord.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]);
  const out: Record<string, number> = {};
  for (const row of agg) out[row._id] = row.count;
  return out;
}
