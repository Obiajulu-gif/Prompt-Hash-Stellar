/**
 * Reconciliation report for derived projections (#1397).
 * Compares source-of-truth records with a derived projection and reports what
 * is missing, orphaned or divergent. Read-only: the report never repairs.
 */
export interface ReconciliationReport {
  checked: number;
  missing: string[];
  orphaned: string[];
  divergent: Array<{ id: string; fields: string[] }>;
  consistent: boolean;
}

export function reconcileProjection(
  source: Array<Record<string, unknown> & { id: string }>,
  projection: Array<Record<string, unknown> & { id: string }>,
  fields: string[],
): ReconciliationReport {
  const projected = new Map(projection.map((p) => [p.id, p]));
  const sourceIds = new Set(source.map((s) => s.id));
  const missing: string[] = [];
  const divergent: ReconciliationReport["divergent"] = [];

  for (const record of source) {
    const copy = projected.get(record.id);
    if (!copy) {
      missing.push(record.id);
      continue;
    }
    const differing = fields.filter((f) => JSON.stringify(record[f]) !== JSON.stringify(copy[f]));
    if (differing.length) divergent.push({ id: record.id, fields: differing });
  }
  const orphaned = projection.filter((p) => !sourceIds.has(p.id)).map((p) => p.id);

  missing.sort();
  orphaned.sort();
  divergent.sort((a, b) => a.id.localeCompare(b.id));
  return {
    checked: source.length,
    missing,
    orphaned,
    divergent,
    consistent: !missing.length && !orphaned.length && !divergent.length,
  };
}
