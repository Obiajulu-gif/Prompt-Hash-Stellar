/**
 * Rare Failure Fixture Generator (#1229)
 *
 * Generates reproducible fixtures for testing rare failure scenarios including:
 * - Network timeouts and intermittent failures
 * - Concurrent operation conflicts
 * - Resource exhaustion scenarios
 * - Authorization edge cases
 * - Cryptographic failures and recovery
 */

export interface RareFailureScenario {
  name: string;
  description: string;
  triggerCondition: (attempt: number) => boolean;
  expectedError: string;
  recoveryPath?: string;
}

export interface RetryScenario {
  maxAttempts: number;
  backoffMs: number;
  jitterMs?: number;
  failAttempts: number[];
}

export class RareFailureFixtureGenerator {
  /**
   * Network Timeout Scenarios
   */
  static networkTimeouts(): RareFailureScenario[] {
    return [
      {
        name: "slow_network_timeout",
        description: "Request exceeds timeout threshold",
        triggerCondition: (attempt) => attempt <= 2,
        expectedError: "ETIMEDOUT",
        recoveryPath: "exponential_backoff",
      },
      {
        name: "intermittent_connectivity",
        description: "Connection drops between requests",
        triggerCondition: (attempt) => attempt % 2 === 0,
        expectedError: "ECONNRESET",
        recoveryPath: "retry_with_backoff",
      },
      {
        name: "dns_resolution_failure",
        description: "DNS lookup fails temporarily",
        triggerCondition: (attempt) => attempt === 1,
        expectedError: "ENOTFOUND",
        recoveryPath: "switch_to_backup_dns",
      },
      {
        name: "ssl_handshake_timeout",
        description: "TLS handshake takes too long",
        triggerCondition: (attempt) => attempt <= 1,
        expectedError: "ETIMEOUT",
        recoveryPath: "clear_session_cache",
      },
    ];
  }

  /**
   * Concurrency and Resource Exhaustion
   */
  static concurrencyFailures(): RareFailureScenario[] {
    return [
      {
        name: "race_condition_conflict",
        description: "Concurrent writes cause version conflict",
        triggerCondition: (attempt) => true,
        expectedError: "CONFLICT_VERSION_MISMATCH",
        recoveryPath: "merge_or_retry",
      },
      {
        name: "deadlock_on_lock_acquisition",
        description: "Circular lock dependency detected",
        triggerCondition: (attempt) => attempt === 1,
        expectedError: "DEADLOCK_DETECTED",
        recoveryPath: "acquire_in_sorted_order",
      },
      {
        name: "resource_pool_exhaustion",
        description: "Database connection pool exhausted",
        triggerCondition: (attempt) => attempt <= 3,
        expectedError: "ECONNREFUSED",
        recoveryPath: "queue_and_retry",
      },
      {
        name: "memory_pressure",
        description: "Operation fails under memory pressure",
        triggerCondition: (attempt) => attempt === 1,
        expectedError: "ENOMEM",
        recoveryPath: "gc_and_retry",
      },
    ];
  }

  /**
   * Authorization and Cryptographic Failures
   */
  static authorizationFailures(): RareFailureScenario[] {
    return [
      {
        name: "signature_verification_fails",
        description: "ECDSA signature does not verify",
        triggerCondition: (attempt) => attempt === 1,
        expectedError: "INVALID_SIGNATURE",
        recoveryPath: "request_new_challenge",
      },
      {
        name: "nonce_replay_detected",
        description: "Nonce has been used before",
        triggerCondition: (attempt) => true,
        expectedError: "NONCE_ALREADY_USED",
        recoveryPath: "generate_new_nonce",
      },
      {
        name: "permission_revoked_mid_operation",
        description: "Permission revoked between auth and execution",
        triggerCondition: (attempt) => attempt === 2,
        expectedError: "PERMISSION_DENIED",
        recoveryPath: "re_authenticate",
      },
      {
        name: "token_expiration",
        description: "Authorization token expires during operation",
        triggerCondition: (attempt) => attempt >= 2,
        expectedError: "TOKEN_EXPIRED",
        recoveryPath: "refresh_token",
      },
      {
        name: "domain_mismatch",
        description: "Domain separation check fails",
        triggerCondition: (attempt) => true,
        expectedError: "DOMAIN_MISMATCH",
        recoveryPath: "none",
      },
    ];
  }

  /**
   * Data Consistency Failures
   */
  static consistencyFailures(): RareFailureScenario[] {
    return [
      {
        name: "partial_write_rollback",
        description: "Multi-part write partially succeeds",
        triggerCondition: (attempt) => attempt === 1,
        expectedError: "INCOMPLETE_WRITE",
        recoveryPath: "read_and_reconcile",
      },
      {
        name: "index_corruption_detected",
        description: "Consistency check detects index corruption",
        triggerCondition: (attempt) => attempt === 1,
        expectedError: "INDEX_CORRUPTION",
        recoveryPath: "rebuild_index",
      },
      {
        name: "foreign_key_violation",
        description: "Referenced record no longer exists",
        triggerCondition: (attempt) => attempt === 1,
        expectedError: "FOREIGN_KEY_VIOLATION",
        recoveryPath: "cascade_delete",
      },
      {
        name: "serialization_format_mismatch",
        description: "Cannot deserialize previously stored data",
        triggerCondition: (attempt) => attempt === 1,
        expectedError: "DESERIALIZATION_ERROR",
        recoveryPath: "migration_fallback",
      },
    ];
  }

  /**
   * Retry Scenarios with Different Backoff Strategies
   */
  static retryScenarios(): Map<string, RetryScenario> {
    return new Map([
      [
        "exponential_backoff_3_attempts",
        {
          maxAttempts: 3,
          backoffMs: 100,
          jitterMs: 50,
          failAttempts: [1, 2],
        },
      ],
      [
        "linear_backoff_5_attempts",
        {
          maxAttempts: 5,
          backoffMs: 100,
          jitterMs: 0,
          failAttempts: [1, 2, 3],
        },
      ],
      [
        "single_retry",
        {
          maxAttempts: 2,
          backoffMs: 500,
          jitterMs: 100,
          failAttempts: [1],
        },
      ],
      [
        "aggressive_retry_10_attempts",
        {
          maxAttempts: 10,
          backoffMs: 50,
          jitterMs: 25,
          failAttempts: [1, 2, 3, 4],
        },
      ],
    ]);
  }

  /**
   * Calculate delay for exponential backoff with jitter
   */
  static calculateBackoffDelay(
    attempt: number,
    baseMs: number,
    jitterMs?: number
  ): number {
    const exponentialDelay = baseMs * Math.pow(2, attempt - 1);
    const jitter = jitterMs ? Math.random() * jitterMs : 0;
    return exponentialDelay + jitter;
  }

  /**
   * Generate a reproducible scenario sequence
   */
  static generateScenarioSequence(
    seed: number,
    count: number
  ): RareFailureScenario[] {
    const scenarios = [
      ...this.networkTimeouts(),
      ...this.concurrencyFailures(),
      ...this.authorizationFailures(),
      ...this.consistencyFailures(),
    ];

    // Simple pseudo-random based on seed
    const result: RareFailureScenario[] = [];
    for (let i = 0; i < count; i++) {
      const index = (seed + i) % scenarios.length;
      result.push(scenarios[index]);
    }
    return result;
  }

  /**
   * Check if an operation should fail based on scenario
   */
  static shouldFail(
    scenario: RareFailureScenario,
    attemptNumber: number
  ): boolean {
    return scenario.triggerCondition(attemptNumber);
  }

  /**
   * Create a mock async operation that fails according to scenario
   */
  static createFailingOperation(
    scenario: RareFailureScenario,
    successValue: unknown = { success: true }
  ) {
    let attemptCount = 0;
    return async () => {
      attemptCount++;
      if (this.shouldFail(scenario, attemptCount)) {
        const error = new Error(scenario.expectedError);
        (error as any).code = scenario.expectedError;
        throw error;
      }
      return successValue;
    };
  }

  /**
   * Simulate rare failure with recovery attempt
   */
  static async executeWithRecovery(
    operation: () => Promise<unknown>,
    scenario: RareFailureScenario,
    maxAttempts: number = 5
  ): Promise<{ success: boolean; attempts: number; result?: unknown }> {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const result = await operation();
        return { success: true, attempts: attempt, result };
      } catch (error) {
        const isLastAttempt = attempt === maxAttempts;
        const shouldRetry =
          !isLastAttempt &&
          scenario.recoveryPath &&
          scenario.recoveryPath !== "none";

        if (!shouldRetry) {
          return { success: false, attempts: attempt };
        }

        // Exponential backoff between attempts
        const delay = this.calculateBackoffDelay(attempt, 100, 50);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    return { success: false, attempts: maxAttempts };
  }

  /**
   * Generate fixture with specific failure patterns
   */
  static createFixture(pattern: "timeout" | "concurrent" | "auth" | "consistency") {
    const generators = {
      timeout: () => this.networkTimeouts(),
      concurrent: () => this.concurrencyFailures(),
      auth: () => this.authorizationFailures(),
      consistency: () => this.consistencyFailures(),
    };

    return generators[pattern]();
  }
}

/**
 * Pre-configured test fixtures for common rare failure scenarios
 */
export const rareFailureFixtures = {
  timeoutAfter2Attempts: {
    name: "timeout_after_2_attempts",
    failAttempts: [1, 2],
    maxRetries: 3,
    backoffMs: 100,
  },
  authFailureOnce: {
    name: "auth_failure_once",
    failAttempts: [1],
    maxRetries: 2,
    backoffMs: 500,
  },
  concurrencyConflict: {
    name: "concurrency_conflict",
    failAttempts: [1, 2],
    maxRetries: 4,
    backoffMs: 200,
  },
  dataInconsistency: {
    name: "data_inconsistency",
    failAttempts: [1],
    maxRetries: 3,
    backoffMs: 150,
  },
};
