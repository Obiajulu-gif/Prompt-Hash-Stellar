/**
 * Contract drift checks across service boundaries (#1414).
 * Compares the response/request shape a consumer expects with what a provider
 * publishes. Removed or retyped fields are breaking drift; added optional
 * fields are compatible. Shapes are plain `{ field: { type, required } }` maps.
 */
export interface FieldSpec {
  type: string;
  required?: boolean;
}
export type ContractShape = Record<string, FieldSpec>;

export interface DriftReport {
  breaking: string[];
  compatible: string[];
  ok: boolean;
}

export function checkContractDrift(expected: ContractShape, actual: ContractShape): DriftReport {
  const breaking: string[] = [];
  const compatible: string[] = [];

  for (const [name, spec] of Object.entries(expected)) {
    const got = actual[name];
    if (!got) {
      breaking.push(`${name}: removed`);
    } else if (got.type !== spec.type) {
      breaking.push(`${name}: type ${spec.type} -> ${got.type}`);
    } else if (!spec.required && got.required) {
      breaking.push(`${name}: optional -> required`);
    }
  }
  for (const [name, spec] of Object.entries(actual)) {
    if (expected[name]) continue;
    (spec.required ? breaking : compatible).push(`${name}: ${spec.required ? "new required field" : "added"}`);
  }
  breaking.sort();
  compatible.sort();
  return { breaking, compatible, ok: breaking.length === 0 };
}
