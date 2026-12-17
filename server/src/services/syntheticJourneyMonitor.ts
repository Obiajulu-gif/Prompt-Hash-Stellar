/**
 * Non-mutating synthetic monitor for the critical browse -> challenge -> unlock
 * journey (#1039). The wallet/prompt pair must be a dedicated, pre-entitled
 * fixture; this monitor never submits a purchase or writes marketplace data.
 */
export type SyntheticMode = "authorized" | "authorization-probe";

export interface SyntheticMonitorConfig {
  baseUrl: string;
  promptId: string;
  buyerAddress: string;
  mode: SyntheticMode;
  timeoutMs?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
}

/** Steps exercised by the buyer unlock journey (#1039). */
export type UnlockStepName = "browse" | "challenge" | "unlock";
/** Steps exercised by the reviews journey (#1355). */
export type ReviewsStepName =
  | "browse"
  | "reviews"
  | "review-signature-guard"
  | "review-invalid-signature";
export type SyntheticStepName = UnlockStepName | ReviewsStepName;

export interface SyntheticStep {
  name: SyntheticStepName;
  success: boolean;
  latencyMs: number;
  attempts: number;
  status?: number;
  code?: string;
  error?: string;
}

export interface SyntheticJourneyResult {
  timestamp: string;
  success: boolean;
  mode: SyntheticMode;
  totalDurationMs: number;
  steps: SyntheticStep[];
  failedStep?: SyntheticStep["name"];
  /** Correlation ID for tracing this run across logs and alerting pipelines (#917). */
  correlationId: string;
}

export interface SyntheticMonitorDependencies {
  fetch: typeof fetch;
  /** Signs the exact challenge string. Required only in authorized mode. */
  signChallenge?: (challenge: string) => Promise<string> | string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

type JsonResponse = { status: number; ok: boolean; body: unknown };

class JourneyFailure extends Error {
  public readonly status?: number;
  public readonly code?: string;

  constructor(
    message: string,
    status?: number,
    code?: string,
  ) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function safeCode(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const value = (body as { code?: unknown }).code;
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(value)
    ? value
    : undefined;
}

function isRetryable(status: number | undefined): boolean {
  return (
    status === undefined ||
    status === 408 ||
    status === 425 ||
    status === 429 ||
    status >= 500
  );
}

async function requestJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<JsonResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
    });
    const body = await response.json().catch(() => null);
    return { status: response.status, ok: response.ok, body };
  } finally {
    clearTimeout(timer);
  }
}

async function runStep(
  name: SyntheticStep["name"],
  operation: () => Promise<{ status: number; code?: string }>,
  options: {
    maxAttempts: number;
    retryBaseMs: number;
    sleep: (ms: number) => Promise<void>;
    now: () => number;
  },
): Promise<SyntheticStep> {
  const startedAt = options.now();

  for (let attempt = 1; attempt <= options.maxAttempts; attempt++) {
    try {
      const result = await operation();
      return {
        name,
        success: true,
        latencyMs: options.now() - startedAt,
        attempts: attempt,
        status: result.status,
        ...(result.code ? { code: result.code } : {}),
      };
    } catch (error) {
      const failure =
        error instanceof JourneyFailure
          ? error
          : new JourneyFailure(
              error instanceof Error && error.name === "AbortError"
                ? "request_timeout"
                : "network_error",
            );
      if (attempt === options.maxAttempts || !isRetryable(failure.status)) {
        return {
          name,
          success: false,
          latencyMs: options.now() - startedAt,
          attempts: attempt,
          ...(failure.status ? { status: failure.status } : {}),
          ...(failure.code ? { code: failure.code } : {}),
          error: failure.message,
        };
      }
      await options.sleep(options.retryBaseMs * 2 ** (attempt - 1));
    }
  }
  throw new Error("unreachable");
}

/** Run one journey. Stops after the first failed step to avoid misleading cascades. */
export async function runSyntheticJourney(
  config: SyntheticMonitorConfig,
  dependencies: SyntheticMonitorDependencies = { fetch: globalThis.fetch },
): Promise<SyntheticJourneyResult> {
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? defaultSleep;
  const timeoutMs = Math.max(1, config.timeoutMs ?? 8_000);
  const maxAttempts = Math.max(1, Math.min(5, config.maxAttempts ?? 3));
  const retryBaseMs = Math.max(0, config.retryBaseMs ?? 250);
  const baseUrl = config.baseUrl.replace(/\/$/, "");
  const startedAt = now();
  const correlationId = `synth_${startedAt}_${Math.random().toString(36).slice(2, 10)}`;
  const idempotencyKey = `synthetic:${config.promptId}:${config.mode}:${correlationId}`;
  const steps: SyntheticStep[] = [];
  let challengeBody: { token: string; challenge: string } | undefined;
  const stepOptions = { maxAttempts, retryBaseMs, sleep, now };

  const browse = await runStep(
    "browse",
    async () => {
      const response = await requestJson(
        dependencies.fetch,
        `${baseUrl}/api/prompts/index?onChainId=${encodeURIComponent(config.promptId)}`,
        { method: "GET", headers: { Accept: "application/json" } },
        timeoutMs,
      );
      const found = Array.isArray(response.body) && response.body.length === 1;
      if (!response.ok || !found) {
        throw new JourneyFailure(
          found ? "browse_failed" : "synthetic_prompt_missing",
          response.status,
          safeCode(response.body),
        );
      }
      return { status: response.status };
    },
    stepOptions,
  );
  steps.push(browse);

  if (browse.success) {
    const challenge = await runStep(
      "challenge",
      async () => {
        const response = await requestJson(
          dependencies.fetch,
          `${baseUrl}/api/auth/challenge`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({
              address: config.buyerAddress,
              promptId: config.promptId,
              action: "unlock",
            }),
          },
          timeoutMs,
        );
        const body = response.body as {
          token?: unknown;
          challenge?: unknown;
        } | null;
        if (
          !response.ok ||
          typeof body?.token !== "string" ||
          typeof body.challenge !== "string"
        ) {
          throw new JourneyFailure(
            "challenge_failed",
            response.status,
            safeCode(response.body),
          );
        }
        challengeBody = { token: body.token, challenge: body.challenge };
        return { status: response.status };
      },
      stepOptions,
    );
    steps.push(challenge);
  }

  if (steps.every((step) => step.success) && challengeBody) {
    const unlock = await runStep(
      "unlock",
      async () => {
        if (config.mode === "authorized" && !dependencies.signChallenge) {
          throw new JourneyFailure("authorized_signer_missing", 400);
        }
        const signedMessage =
          config.mode === "authorized"
            ? await dependencies.signChallenge!(challengeBody!.challenge)
            : "invalid-synthetic-signature";
        const response = await requestJson(
          dependencies.fetch,
          `${baseUrl}/api/prompts/unlock`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({
              address: config.buyerAddress,
              promptId: config.promptId,
              token: challengeBody!.token,
              signedMessage,
            idempotencyKey,
            }),
          },
          timeoutMs,
        );
        const code = safeCode(response.body);
        if (config.mode === "authorization-probe") {
          if (response.status !== 401 || code !== "INVALID_SIGNATURE") {
            throw new JourneyFailure(
              "authorization_boundary_failed",
              response.status,
              code,
            );
          }
          return { status: response.status, code };
        }
        if (!response.ok)
          throw new JourneyFailure("unlock_failed", response.status, code);
        return { status: response.status };
      },
      stepOptions,
    );
    steps.push(unlock);
  }

  const failed = steps.find((step) => !step.success);
  return {
    timestamp: new Date().toISOString(),
    success: !failed && steps.length === 3,
    mode: config.mode,
    totalDurationMs: now() - startedAt,
    steps,
    correlationId,
    ...(failed ? { failedStep: failed.name } : {}),
  };
}

export interface SyntheticSuiteConfig extends Omit<SyntheticMonitorConfig, "mode"> {
  /** Run the real, pre-entitled unlock path in addition to the safe auth probe. */
  includeAuthorized?: boolean;
}

export interface SyntheticSuiteResult {
  timestamp: string;
  success: boolean;
  totalDurationMs: number;
  journeys: SyntheticJourneyResult[];
  failedModes: SyntheticMode[];
}

/**
 * Runs the safe authorization-boundary journey and, when explicitly enabled,
 * the pre-entitled successful-unlock journey. A failure in one mode never
 * suppresses the other result, so operators receive a complete diagnostic set.
 */
export async function runSyntheticMonitoringSuite(
  config: SyntheticSuiteConfig,
  dependencies: SyntheticMonitorDependencies = { fetch: globalThis.fetch },
): Promise<SyntheticSuiteResult> {
  const now = dependencies.now ?? Date.now;
  const startedAt = now();
  const modes: SyntheticMode[] = config.includeAuthorized
    ? ["authorization-probe", "authorized"]
    : ["authorization-probe"];
  const journeys: SyntheticJourneyResult[] = [];

  for (const mode of modes) {
    journeys.push(await runSyntheticJourney({ ...config, mode }, dependencies));
  }

  const failedModes = journeys
    .filter((journey) => !journey.success)
    .map((journey) => journey.mode);
  return {
    timestamp: new Date().toISOString(),
    success: failedModes.length === 0,
    totalDurationMs: now() - startedAt,
    journeys,
    failedModes,
  };
}

export type SyntheticJourneyName = "unlock" | "reviews";

export interface ReviewsJourneyConfig {
  baseUrl: string;
  promptId: string;
  /**
   * Any well-formed Stellar address used for the signature-enforcement probes.
   * The monitor NEVER sends a valid review signature, so no review is ever
   * persisted regardless of whether the address is entitled.
   */
  probeAddress: string;
  timeoutMs?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
}

export interface SyntheticReviewsResult {
  timestamp: string;
  success: boolean;
  journey: "reviews";
  totalDurationMs: number;
  steps: SyntheticStep[];
  failedStep?: SyntheticStep["name"];
  /** Correlation ID for tracing this run across logs and alerting pipelines (#917). */
  correlationId: string;
}

/** Deterministic, budget-safe review text used only for rejection probes. */
const REVIEW_PROBE_TEXT = "synthetic monitor probe: signature enforcement check";

/**
 * Reviews journey (#1355): the post-purchase trust path. It verifies that a
 * listed prompt is discoverable, that public reviews are readable, and that the
 * review write path enforces wallet-signature authorization. Both write probes
 * deliberately send an absent or forged signature, so the journey is strictly
 * non-mutating: a rejected request never persists a review.
 */
export async function runReviewsJourney(
  config: ReviewsJourneyConfig,
  dependencies: SyntheticMonitorDependencies = { fetch: globalThis.fetch },
): Promise<SyntheticReviewsResult> {
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? defaultSleep;
  const timeoutMs = Math.max(1, config.timeoutMs ?? 8_000);
  const maxAttempts = Math.max(1, Math.min(5, config.maxAttempts ?? 3));
  const retryBaseMs = Math.max(0, config.retryBaseMs ?? 250);
  const baseUrl = config.baseUrl.replace(/\/$/, "");
  const startedAt = now();
  const correlationId = `synth_reviews_${startedAt}_${Math.random().toString(36).slice(2, 10)}`;
  const steps: SyntheticStep[] = [];
  const stepOptions = { maxAttempts, retryBaseMs, sleep, now };
  const jsonHeaders = { "Content-Type": "application/json", Accept: "application/json" };

  const browse = await runStep(
    "browse",
    async () => {
      const response = await requestJson(
        dependencies.fetch,
        `${baseUrl}/api/prompts/index?onChainId=${encodeURIComponent(config.promptId)}`,
        { method: "GET", headers: { Accept: "application/json" } },
        timeoutMs,
      );
      const found = Array.isArray(response.body) && response.body.length === 1;
      if (!response.ok || !found) {
        throw new JourneyFailure(
          found ? "browse_failed" : "synthetic_prompt_missing",
          response.status,
          safeCode(response.body),
        );
      }
      return { status: response.status };
    },
    stepOptions,
  );
  steps.push(browse);

  if (browse.success) {
    // Normal path: the public review feed must be readable.
    const reviews = await runStep(
      "reviews",
      async () => {
        const response = await requestJson(
          dependencies.fetch,
          `${baseUrl}/api/reviews/list?promptId=${encodeURIComponent(config.promptId)}&limit=1`,
          { method: "GET", headers: { Accept: "application/json" } },
          timeoutMs,
        );
        const body = response.body as { reviews?: unknown } | null;
        if (!response.ok || !Array.isArray(body?.reviews)) {
          throw new JourneyFailure(
            "reviews_failed",
            response.status,
            safeCode(response.body),
          );
        }
        return { status: response.status };
      },
      stepOptions,
    );
    steps.push(reviews);
  }

  if (steps.every((step) => step.success)) {
    // Authorization path: an unsigned review write must be rejected.
    const guard = await runStep(
      "review-signature-guard",
      async () => {
        const response = await requestJson(
          dependencies.fetch,
          `${baseUrl}/api/reviews/submit`,
          {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({
              promptId: config.promptId,
              userAddress: config.probeAddress,
              rating: 5,
              text: REVIEW_PROBE_TEXT,
            }),
          },
          timeoutMs,
        );
        const code = safeCode(response.body);
        if (response.status !== 401 || code !== "SIGNATURE_REQUIRED") {
          throw new JourneyFailure(
            "review_signature_guard_failed",
            response.status,
            code,
          );
        }
        return { status: response.status, code };
      },
      stepOptions,
    );
    steps.push(guard);
  }

  if (steps.every((step) => step.success)) {
    // Authorization path: a forged signature must be rejected before any write.
    const forged = await runStep(
      "review-invalid-signature",
      async () => {
        const response = await requestJson(
          dependencies.fetch,
          `${baseUrl}/api/reviews/submit`,
          {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({
              promptId: config.promptId,
              userAddress: config.probeAddress,
              rating: 5,
              text: REVIEW_PROBE_TEXT,
              signature: "synthetic-invalid-signature",
            }),
          },
          timeoutMs,
        );
        const code = safeCode(response.body);
        if (response.status !== 401 || code !== "INVALID_REVIEW_SIGNATURE") {
          throw new JourneyFailure(
            "review_signature_verification_failed",
            response.status,
            code,
          );
        }
        return { status: response.status, code };
      },
      stepOptions,
    );
    steps.push(forged);
  }

  const failed = steps.find((step) => !step.success);
  return {
    timestamp: new Date().toISOString(),
    success: !failed && steps.length === 4,
    journey: "reviews",
    totalDurationMs: now() - startedAt,
    steps,
    correlationId,
    ...(failed ? { failedStep: failed.name } : {}),
  };
}

export interface CriticalJourneySuiteConfig extends ReviewsJourneyConfig {
  /** Wallet used by the unlock journey. Defaults to the review probe address. */
  buyerAddress?: string;
  /** Unlock-journey mode; defaults to the safe authorization probe. */
  mode?: SyntheticMode;
}

export interface CriticalJourneySuiteResult {
  timestamp: string;
  success: boolean;
  totalDurationMs: number;
  unlock: SyntheticJourneyResult;
  reviews: SyntheticReviewsResult;
  failedJourneys: SyntheticJourneyName[];
}

/**
 * Runs every critical journey and reports each independently so one failing
 * journey never suppresses the diagnostic for the other.
 */
export async function runCriticalJourneySuite(
  config: CriticalJourneySuiteConfig,
  dependencies: SyntheticMonitorDependencies = { fetch: globalThis.fetch },
): Promise<CriticalJourneySuiteResult> {
  const now = dependencies.now ?? Date.now;
  const startedAt = now();
  const shared = {
    baseUrl: config.baseUrl,
    promptId: config.promptId,
    timeoutMs: config.timeoutMs,
    maxAttempts: config.maxAttempts,
    retryBaseMs: config.retryBaseMs,
  };

  const [unlock, reviews] = await Promise.all([
    runSyntheticJourney(
      {
        ...shared,
        buyerAddress: config.buyerAddress ?? config.probeAddress,
        mode: config.mode ?? "authorization-probe",
      },
      dependencies,
    ),
    runReviewsJourney({ ...shared, probeAddress: config.probeAddress }, dependencies),
  ]);

  const failedJourneys: SyntheticJourneyName[] = [];
  if (!unlock.success) failedJourneys.push("unlock");
  if (!reviews.success) failedJourneys.push("reviews");

  return {
    timestamp: new Date().toISOString(),
    success: failedJourneys.length === 0,
    totalDurationMs: now() - startedAt,
    unlock,
    reviews,
    failedJourneys,
  };
}

export function startPeriodicMonitoring(
  config: SyntheticMonitorConfig,
  dependencies?: SyntheticMonitorDependencies,
  intervalMs = 60_000,
): ReturnType<typeof setInterval> {
  let inFlight = false;
  return setInterval(() => {
    // Never allow a slow remote dependency to create overlapping probe waves.
    if (inFlight) {
      console.warn(JSON.stringify({
        event: "synthetic_journey",
        success: false,
        error: "previous_run_still_in_flight",
      }));
      return;
    }
    inFlight = true;
    void runSyntheticJourney(config, dependencies)
      .then((result) => {
        const log = result.success ? console.info : console.error;
        log(JSON.stringify({ event: "synthetic_journey", ...result }));
      })
      .catch(() =>
        console.error(
          JSON.stringify({
            event: "synthetic_journey",
            success: false,
            error: "monitor_crashed",
          }),
        ),
      )
      .finally(() => {
        inFlight = false;
      });
  }, intervalMs);
}

export const journeyMonitor = {
  runSyntheticJourney,
  runSyntheticMonitoringSuite,
  runReviewsJourney,
  runCriticalJourneySuite,
  startPeriodicMonitoring,
};
