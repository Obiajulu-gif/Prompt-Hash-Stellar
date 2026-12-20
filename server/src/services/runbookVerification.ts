/**
 * Incident runbook verification (#1415).
 * A runbook is a list of steps. Verification checks the runbook itself is
 * usable before an incident: unique step ids, an owner and a verification
 * command per step, dependencies that exist and contain no cycles, and a
 * review date that is not stale. It never executes the commands.
 */
export interface RunbookStep {
  id: string;
  owner?: string;
  command?: string;
  dependsOn?: string[];
}

export interface Runbook {
  name: string;
  reviewedAt: string;
  steps: RunbookStep[];
}

export function verifyRunbook(book: Runbook, opts: { now?: Date; maxAgeDays?: number } = {}): string[] {
  const problems: string[] = [];
  const now = opts.now ?? new Date();
  const maxAge = (opts.maxAgeDays ?? 90) * 86_400_000;

  const reviewed = Date.parse(book.reviewedAt);
  if (Number.isNaN(reviewed)) problems.push("reviewedAt is not a valid date");
  else if (now.getTime() - reviewed > maxAge) problems.push("runbook review is stale");
  if (book.steps.length === 0) problems.push("runbook has no steps");

  const ids = new Set<string>();
  for (const s of book.steps) {
    if (ids.has(s.id)) problems.push(`${s.id}: duplicate step id`);
    ids.add(s.id);
    if (!s.owner) problems.push(`${s.id}: missing owner`);
    if (!s.command) problems.push(`${s.id}: missing verification command`);
  }
  for (const s of book.steps) {
    for (const dep of s.dependsOn ?? []) if (!ids.has(dep)) problems.push(`${s.id}: unknown dependency ${dep}`);
  }

  // Cycle detection (depth-first with colouring).
  const byId = new Map(book.steps.map((s) => [s.id, s]));
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): boolean => {
    if (state.get(id) === 2) return false;
    if (state.get(id) === 1) return true;
    state.set(id, 1);
    for (const dep of byId.get(id)?.dependsOn ?? []) if (byId.has(dep) && visit(dep)) return true;
    state.set(id, 2);
    return false;
  };
  for (const id of byId.keys()) {
    if (visit(id)) {
      problems.push("dependency cycle detected");
      break;
    }
  }
  return problems;
}
