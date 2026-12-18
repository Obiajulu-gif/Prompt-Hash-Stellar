/**
 * Rate-limit telemetry and abuse thresholds (#1398).
 * Counts allowed/limited requests per subject in a sliding window and flags
 * subjects that exceed the abuse threshold. Telemetry only: it never blocks.
 * Subjects are hashed-or-opaque ids; do not pass raw IPs or emails.
 */
export interface TelemetryOptions {
  windowMs: number;
  /** Fraction of limited requests (0-1) at/above which a subject is abusive. */
  abuseRatio: number;
  /** Minimum requests before the ratio is trusted. */
  minRequests: number;
  now?: () => number;
}

interface Hit {
  at: number;
  limited: boolean;
}

export function createRateLimitTelemetry(opts: TelemetryOptions) {
  const now = opts.now ?? Date.now;
  const hits = new Map<string, Hit[]>();

  const prune = (subject: string): Hit[] => {
    const cutoff = now() - opts.windowMs;
    const recent = (hits.get(subject) ?? []).filter((h) => h.at > cutoff);
    if (recent.length) hits.set(subject, recent);
    else hits.delete(subject);
    return recent;
  };

  return {
    record(subject: string, limited: boolean): void {
      const list = prune(subject);
      list.push({ at: now(), limited });
      hits.set(subject, list);
    },
    stats(subject: string) {
      const recent = prune(subject);
      const limited = recent.filter((h) => h.limited).length;
      const total = recent.length;
      const ratio = total === 0 ? 0 : limited / total;
      return { total, limited, ratio, abusive: total >= opts.minRequests && ratio >= opts.abuseRatio };
    },
    abusiveSubjects(): string[] {
      return [...hits.keys()].filter((s) => this.stats(s).abusive).sort();
    },
  };
}
