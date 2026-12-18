/**
 * Deterministic event ordering after restarts (#1395).
 * Total order: (ledger, txIndex, opIndex, eventIndex), then id. Duplicates are
 * dropped and events at or before a checkpoint are skipped, so replaying from
 * any restart point in any arrival order yields the same sequence.
 */
export interface SequencedEvent {
  id: string;
  ledger: number;
  txIndex?: number;
  opIndex?: number;
  eventIndex?: number;
}

const FIELDS = ["ledger", "txIndex", "opIndex", "eventIndex"] as const;

export function compareEvents(a: SequencedEvent, b: SequencedEvent): number {
  for (const f of FIELDS) {
    const d = (a[f] ?? 0) - (b[f] ?? 0);
    if (d !== 0) return d;
  }
  return a.id.localeCompare(b.id);
}

export function sequenceEvents<T extends SequencedEvent>(events: T[], checkpoint?: SequencedEvent): T[] {
  const seen = new Set<string>();
  const unique = events.filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)));
  const ordered = unique.sort(compareEvents);
  return checkpoint ? ordered.filter((e) => compareEvents(e, checkpoint) > 0) : ordered;
}
