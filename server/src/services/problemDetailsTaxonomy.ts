/**
 * Structured problem-details (RFC 9457) error taxonomy (#1394).
 * Each category fixes the HTTP status, type URI and retryability; unknown
 * categories fall back to `internal`, and 5xx never exposes `detail`.
 */
export type ProblemCategory =
  | "validation"
  | "authentication"
  | "authorization"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "unavailable"
  | "internal";

const TAXONOMY: Record<ProblemCategory, { status: number; title: string; retryable: boolean }> = {
  validation: { status: 400, title: "Invalid request", retryable: false },
  authentication: { status: 401, title: "Authentication required", retryable: false },
  authorization: { status: 403, title: "Not permitted", retryable: false },
  not_found: { status: 404, title: "Resource not found", retryable: false },
  conflict: { status: 409, title: "Conflict", retryable: false },
  rate_limited: { status: 429, title: "Too many requests", retryable: true },
  unavailable: { status: 503, title: "Service unavailable", retryable: true },
  internal: { status: 500, title: "Internal error", retryable: false },
};

export const PROBLEM_TYPE_BASE = "https://prompthash.example/problems/";

export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  retryable: boolean;
  detail?: string;
  instance?: string;
  code?: string;
}

export function problemCategories(): ProblemCategory[] {
  return Object.keys(TAXONOMY) as ProblemCategory[];
}

export function toProblemDetails(
  category: string,
  opts: { detail?: string; instance?: string; code?: string } = {},
): ProblemDetails {
  const key = (Object.hasOwn(TAXONOMY, category) ? category : "internal") as ProblemCategory;
  const entry = TAXONOMY[key];
  const body: ProblemDetails = {
    type: `${PROBLEM_TYPE_BASE}${key.replace(/_/g, "-")}`,
    title: entry.title,
    status: entry.status,
    retryable: entry.retryable,
  };
  if (opts.detail && entry.status < 500) body.detail = opts.detail;
  if (opts.instance) body.instance = opts.instance;
  if (opts.code) body.code = opts.code;
  return body;
}
