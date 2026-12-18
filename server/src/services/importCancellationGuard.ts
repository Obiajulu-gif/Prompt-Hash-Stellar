/**
 * Safe cancellation for background imports (#1393).
 *
 * Imports run in batches. Cancellation is cooperative and only observed
 * between batches, so a batch is applied completely or not at all. On cancel
 * or failure every applied batch is rolled back newest-first. Rollback errors
 * are reported (not thrown) so one failed undo cannot strand the rest.
 */
export type ImportOutcome = "completed" | "cancelled" | "failed";

export interface ImportResult {
  outcome: ImportOutcome;
  appliedBatches: number;
  error?: string;
  rollbackErrors: Array<{ batch: unknown; error: string }>;
}

export interface ImportActor {
  id: string;
  role: "admin" | "user";
}

export function canCancelImport(job: { requestedBy: string }, actor: ImportActor | null): boolean {
  return actor !== null && (actor.role === "admin" || actor.id === job.requestedBy);
}

export async function runCancellableImport<T>(opts: {
  batches: T[];
  apply: (batch: T) => Promise<void>;
  rollback: (batch: T) => Promise<void>;
  signal?: AbortSignal;
}): Promise<ImportResult> {
  const applied: T[] = [];

  const undo = async () => {
    const rollbackErrors: ImportResult["rollbackErrors"] = [];
    for (const batch of [...applied].reverse()) {
      try {
        await opts.rollback(batch);
      } catch (err) {
        rollbackErrors.push({ batch, error: (err as Error).message });
      }
    }
    return rollbackErrors;
  };

  for (const batch of opts.batches) {
    if (opts.signal?.aborted) {
      return { outcome: "cancelled", appliedBatches: 0, rollbackErrors: await undo() };
    }
    try {
      await opts.apply(batch);
      applied.push(batch);
    } catch (err) {
      return {
        outcome: "failed",
        appliedBatches: 0,
        error: (err as Error).message,
        rollbackErrors: await undo(),
      };
    }
  }
  return { outcome: "completed", appliedBatches: applied.length, rollbackErrors: [] };
}
