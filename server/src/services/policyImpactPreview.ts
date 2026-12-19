/**
 * Policy simulation with affected-record previews (#1410).
 * Evaluates a proposed policy against records without applying it, returning
 * the count of affected records and a bounded, deterministic sample so
 * reviewers see real examples. Pure: no writes happen here.
 */
export interface PreviewRecord {
  id: string;
  [key: string]: unknown;
}

export type PolicyPredicate = (record: PreviewRecord) => boolean;

export interface ImpactPreview {
  evaluated: number;
  affected: number;
  sample: string[];
  truncated: boolean;
  isNoop: boolean;
}

export function previewPolicyImpact(
  records: PreviewRecord[],
  predicate: PolicyPredicate,
  { sampleSize = 10 }: { sampleSize?: number } = {},
): ImpactPreview {
  const hit = records.filter((r) => predicate(r)).map((r) => r.id).sort();
  const size = Math.max(0, Math.floor(sampleSize));
  return {
    evaluated: records.length,
    affected: hit.length,
    sample: hit.slice(0, size),
    truncated: hit.length > size,
    isNoop: hit.length === 0,
  };
}
