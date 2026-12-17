/**
 * User-Visible Operation History with Redaction (Issues #923, #1409).
 *
 * Exposes a user-scoped, paginated timeline of marketplace & recovery
 * operations while enforcing strict visibility boundaries and bounded deep
 * redaction of internal metadata, credentials, Stellar secret seeds, and
 * diagnostic internals.
 *
 * Complexity:
 *   - User bucket lookup: O(1) via Map<string, OperationEventInput[]>.
 *   - Per-user retention cap: O(1) amortized eviction bounded by MAX_EVENTS_PER_USER.
 *   - Query + sort for one user's E_u events: O(E_u log E_u) time, O(E_u) space.
 *   - Deep redaction on paginated slice of size L (L <= 100): O(L) bounded by
 *     MAX_REDACTION_DEPTH (6) and MAX_REDACTION_ENTRIES (100).
 */

export interface OperationEventInput {
  id: string;
  userId: string;
  eventType: string;
  timestamp: string;
  status: "success" | "pending" | "failed";
  summary: string;
  metadata?: Record<string, unknown>;
  isInternalOnly?: boolean;
  isDeleted?: boolean;
  retryable?: boolean;
  attemptCount?: number;
  failureReason?: string;
}

export interface UserOperationRecord {
  id: string;
  eventType: string;
  timestamp: string;
  status: "success" | "pending" | "failed";
  summary: string;
  metadata?: Record<string, unknown>;
  retryable?: boolean;
  attemptCount?: number;
  failureReason?: string;
}

export interface HistoryQueryOptions {
  userId: string;
  callingUserId: string;
  callerScopes?: readonly string[];
  page?: number;
  limit?: number;
  eventType?: string;
  status?: string;
}

export interface PaginatedOperationHistory {
  operations: UserOperationRecord[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export class OperationHistoryError extends Error {
  readonly code: "UNAUTHORIZED" | "INVALID_QUERY" | "NOT_FOUND" | "TRANSIENT_FAILURE";
  readonly status: number;

  constructor(
    code: "UNAUTHORIZED" | "INVALID_QUERY" | "NOT_FOUND" | "TRANSIENT_FAILURE",
    message: string,
    status: number,
  ) {
    super(message);
    this.name = "OperationHistoryError";
    this.code = code;
    this.status = status;
  }
}

export const HISTORY_READ_ADMIN_SCOPE = "history:read";
export const MAX_EVENTS_PER_USER = 1_000;
export const MAX_PAGE_LIMIT = 100;
const MAX_REDACTION_DEPTH = 6;
const MAX_REDACTION_ENTRIES = 100;
const MAX_STRING_LENGTH = 2_048;

const INTERNAL_EVENT_TYPES = new Set([
  "MAINTAINER_FLAG",
  "SYSTEM_HEALTH_CHECK",
  "ADMIN_OVERRIDE",
  "INTERNAL_AUDIT",
]);

const INTERNAL_METADATA_KEYS = new Set([
  "internalFlagReason",
  "maintainerNote",
  "internalNodeIp",
  "encryptionIv",
  "masterSeed",
  "adminToken",
  "databaseId",
  "rawQuery",
  "stackTrace",
  "wrappedKey",
  "encryptedPrompt",
  "privateKey",
  "secretSeed",
  "signingSecret",
  "authorization",
]);

const SENSITIVE_KEY_PATTERN =
  /(secret|private[_-]?key|privatekey|mnemonic|seed|password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|admin[_-]?token|bearer|encrypted[_-]?prompt|wrapped[_-]?key|ciphertext|plaintext|stack[_-]?trace|maintainer[_-]?note|internal[_-]?flag|raw[_-]?query|internal[_-]?node)/i;

// Patterns scrubbed from user-visible text fields (summary, failureReason, string metadata):
// - Stellar StrKey secret seeds (S + 55 base32 chars, RFC 4648)
// - Bearer tokens & JWTs
// - Database / Redis connection URIs with credentials
// - Private RFC1918 IPv4 addresses
const STELLAR_SECRET_SEED_REGEX = /\bS[A-Z2-7]{55}\b/g;
const BEARER_TOKEN_REGEX = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_REGEX = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const CONNECTION_URI_REGEX = /\b(?:mongodb(?:\+srv)?|rediss?|postgres(?:ql)?):\/\/[^\s"'<>]+/gi;
const PRIVATE_IPV4_REGEX =
  /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g;

function normalizeUserId(userId: string): string {
  return typeof userId === "string" ? userId.trim().toLowerCase() : "";
}

function isSensitiveKey(key: string): boolean {
  return INTERNAL_METADATA_KEYS.has(key) || SENSITIVE_KEY_PATTERN.test(key);
}

/**
 * Scrubs secret material and internal infrastructure identifiers from free-text
 * fields while keeping user-actionable descriptions intact.
 */
export function scrubSensitiveText(text: string): string {
  const bounded =
    text.length > MAX_STRING_LENGTH
      ? `${text.slice(0, MAX_STRING_LENGTH)}…[truncated]`
      : text;

  return bounded
    .replace(STELLAR_SECRET_SEED_REGEX, "[REDACTED_SECRET]")
    .replace(JWT_REGEX, "[REDACTED_TOKEN]")
    .replace(BEARER_TOKEN_REGEX, "Bearer [REDACTED_TOKEN]")
    .replace(CONNECTION_URI_REGEX, "[REDACTED_URI]")
    .replace(PRIVATE_IPV4_REGEX, "[REDACTED_IP]");
}

function sanitizeValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
  stats: { strippedFields: number; scrubbedValues: number },
): unknown {
  if (depth > MAX_REDACTION_DEPTH) {
    stats.scrubbedValues += 1;
    return "[TRUNCATED]";
  }

  if (typeof value === "string") {
    const scrubbed = scrubSensitiveText(value);
    if (scrubbed !== value) stats.scrubbedValues += 1;
    return scrubbed;
  }

  if (value === null || typeof value !== "object") {
    return value;
  }

  if (seen.has(value)) {
    stats.scrubbedValues += 1;
    return "[CIRCULAR]";
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value
        .slice(0, MAX_REDACTION_ENTRIES)
        .map((item) => sanitizeValue(item, depth + 1, seen, stats));
    }

    const sanitized: Record<string, unknown> = {};
    let kept = 0;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(key)) {
        stats.strippedFields += 1;
        continue; // Strip internal/secret fields completely
      }
      if (kept >= MAX_REDACTION_ENTRIES) {
        stats.strippedFields += 1;
        break;
      }
      kept += 1;
      sanitized[key] = sanitizeValue(entry, depth + 1, seen, stats);
    }
    return sanitized;
  } finally {
    seen.delete(value);
  }
}

export function redactInternalMetadata(
  metadata?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!metadata) return undefined;
  const stats = { strippedFields: 0, scrubbedValues: 0 };
  const result = sanitizeValue(metadata, 0, new WeakSet<object>(), stats);
  return result as Record<string, unknown>;
}

/**
 * Redacts a single operation event into a user-safe record.
 */
export function redactOperationRecord(event: OperationEventInput): UserOperationRecord {
  const record: UserOperationRecord = {
    id: event.id,
    eventType: event.eventType,
    timestamp: event.timestamp,
    status: event.status,
    summary: scrubSensitiveText(event.summary),
    metadata: redactInternalMetadata(event.metadata),
  };

  if (event.retryable !== undefined) {
    record.retryable = event.retryable;
  }
  if (event.attemptCount !== undefined) {
    record.attemptCount = event.attemptCount;
  }
  if (event.failureReason !== undefined) {
    record.failureReason = scrubSensitiveText(event.failureReason);
  }

  return record;
}

/**
 * Projects a persisted `OperationCheckpoint`-shaped document into a user-visible
 * operation event suitable for redaction and display.
 */
export function projectCheckpointToHistoryEvent(checkpoint: {
  operationId: string;
  operationType: string;
  userId: string;
  overallState: string;
  currentStep: string;
  retryCount?: number;
  maxRetries?: number;
  lastError?: string;
  steps?: Array<{ txHash?: string; stepName?: string; state?: string }>;
  updatedAt?: Date | string;
  createdAt?: Date | string;
}): OperationEventInput {
  const normalizedState = checkpoint.overallState.toUpperCase();
  let status: "success" | "pending" | "failed" = "pending";
  if (normalizedState === "RESOLVED" || normalizedState === "CONFIRMED") {
    status = "success";
  } else if (normalizedState === "FAILED" || normalizedState === "ABANDONED") {
    status = "failed";
  }

  const retryCount = checkpoint.retryCount ?? 0;
  const maxRetries = checkpoint.maxRetries ?? 3;
  const retryable =
    status !== "success" &&
    normalizedState !== "FAILED" &&
    normalizedState !== "ABANDONED" &&
    normalizedState !== "MANUALLY_REVIEWED" &&
    retryCount < maxRetries;

  const onchainStep = checkpoint.steps?.find((s) => Boolean(s.txHash));
  const ts = checkpoint.updatedAt ?? checkpoint.createdAt ?? new Date();
  const timestamp = ts instanceof Date ? ts.toISOString() : String(ts);

  return {
    id: checkpoint.operationId,
    userId: checkpoint.userId,
    eventType: checkpoint.operationType,
    timestamp,
    status,
    summary: `Operation ${checkpoint.operationType} is ${normalizedState.toLowerCase()} at step ${checkpoint.currentStep}`,
    retryable,
    attemptCount: retryCount + 1,
    ...(checkpoint.lastError ? { failureReason: checkpoint.lastError } : {}),
    metadata: {
      currentStep: checkpoint.currentStep,
      recoveryState: normalizedState,
      ...(onchainStep?.txHash ? { txHash: onchainStep.txHash } : {}),
    },
  };
}

/**
 * Bounded exponential-backoff retry helper for external/DB history reads so
 * transient read failures recover cleanly without leaking backend stack traces.
 */
export async function queryOperationHistoryWithRetry<T>(
  loader: () => Promise<T>,
  options: {
    maxAttempts?: number;
    baseDelayMs?: number;
    isRetryable?: (err: unknown) => boolean;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 20);
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const isRetryable =
    options.isRetryable ??
    ((err: unknown) => !(err instanceof OperationHistoryError && err.status < 500));

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await loader();
    } catch (err) {
      lastError = err;
      if (!isRetryable(err) || attempt >= maxAttempts) {
        if (err instanceof OperationHistoryError) throw err;
        throw new OperationHistoryError(
          "TRANSIENT_FAILURE",
          "Operation history is temporarily unavailable. Please retry.",
          503,
        );
      }
      await sleep(baseDelayMs * 2 ** (attempt - 1));
    }
  }
  throw lastError;
}

function assertHistoryAuthorized(
  userId: string,
  callingUserId: string,
  callerScopes?: readonly string[],
): void {
  const normalizedTarget = normalizeUserId(userId);
  const normalizedCaller = normalizeUserId(callingUserId);
  if (!normalizedTarget || !normalizedCaller) {
    throw new OperationHistoryError(
      "UNAUTHORIZED",
      "Unauthorized: Users can only view their own operation history.",
      403,
    );
  }
  const hasAdminReadScope = Boolean(callerScopes?.includes(HISTORY_READ_ADMIN_SCOPE));
  if (normalizedTarget !== normalizedCaller && !hasAdminReadScope) {
    throw new OperationHistoryError(
      "UNAUTHORIZED",
      "Unauthorized: Users can only view their own operation history.",
      403,
    );
  }
}

export class UserOperationHistoryService {
  // O(1) user-indexed buckets instead of O(N) global linear scan.
  private static eventsByUser = new Map<string, OperationEventInput[]>();

  public static seedEvents(events: OperationEventInput[]): void {
    this.eventsByUser.clear();
    for (const event of events) {
      this.addEvent(event);
    }
  }

  public static clearEvents(): void {
    this.eventsByUser.clear();
  }

  public static addEvent(event: OperationEventInput): void {
    const bucketKey = normalizeUserId(event.userId);
    if (!bucketKey) return;
    let bucket = this.eventsByUser.get(bucketKey);
    if (!bucket) {
      bucket = [];
      this.eventsByUser.set(bucketKey, bucket);
    }
    bucket.push(event);
    if (bucket.length > MAX_EVENTS_PER_USER) {
      bucket.splice(0, bucket.length - MAX_EVENTS_PER_USER);
    }
  }

  private static isUserVisible(event: OperationEventInput): boolean {
    if (event.isInternalOnly || INTERNAL_EVENT_TYPES.has(event.eventType)) {
      return false;
    }
    if (event.isDeleted) {
      return false;
    }
    return true;
  }

  public static getUserOperationById(options: {
    userId: string;
    callingUserId: string;
    operationId: string;
    callerScopes?: readonly string[];
  }): UserOperationRecord | null {
    assertHistoryAuthorized(options.userId, options.callingUserId, options.callerScopes);
    const bucket = this.eventsByUser.get(normalizeUserId(options.userId)) ?? [];
    const found = bucket.find(
      (event) => event.id === options.operationId && this.isUserVisible(event),
    );
    return found ? redactOperationRecord(found) : null;
  }

  public static getUserOperationHistory(options: HistoryQueryOptions): PaginatedOperationHistory {
    const {
      userId,
      callingUserId,
      callerScopes,
      page = 1,
      limit = 10,
      eventType,
      status,
    } = options;

    // 1. Authorization check: owner or explicit history:read scope only.
    assertHistoryAuthorized(userId, callingUserId, callerScopes);

    const safeLimit = Math.max(
      1,
      Math.min(Number.isFinite(limit) ? Math.floor(limit) : 10, MAX_PAGE_LIMIT),
    );
    const requestedPage = Number.isFinite(page) ? Math.floor(page) : 1;

    // 2. O(1) user bucket lookup + O(E_u) visibility & criteria filtering.
    const userEvents = this.eventsByUser.get(normalizeUserId(userId)) ?? [];
    const filtered = userEvents.filter((event) => {
      if (!this.isUserVisible(event)) return false;
      if (eventType && event.eventType !== eventType) return false;
      if (status && event.status !== status) return false;
      return true;
    });

    // Deterministic sort: newest first, tie-breaking by id ASC.
    filtered.sort((a, b) => {
      const diff = new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime();
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    });

    // 3. Stable Pagination
    const total = filtered.length;
    const totalPages = Math.ceil(total / safeLimit) || 1;
    const currentPage = Math.max(1, Math.min(requestedPage, totalPages));
    const startIndex = (currentPage - 1) * safeLimit;
    const paginatedEvents = filtered.slice(startIndex, startIndex + safeLimit);

    // 4. Deep bounded redaction on paginated slice only: O(L).
    const operations: UserOperationRecord[] = paginatedEvents.map(redactOperationRecord);

    return {
      operations,
      pagination: {
        total,
        page: currentPage,
        limit: safeLimit,
        totalPages,
      },
    };
  }
}
