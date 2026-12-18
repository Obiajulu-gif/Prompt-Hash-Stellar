/**
 * Contributor seed fixtures for rare failures (#1402).
 *
 * `server/fixtures/rare-failures/*.json` are committed snapshots of the
 * seeded generators in `rareFailureFixtureGenerator.ts`. A contributor who
 * needs to reproduce a rare failure reads the JSON (state, fault, expected
 * recovery) and loads the live fixture, whose `assertFinalState` checks their
 * recovery code, with `loadRareFailureSeedFixtures`.
 *
 * Every load regenerates each fixture from its seed and compares it with the
 * snapshot, so a generator change that would silently alter a fixture fails
 * instead (drift). `yarn seed:rare-failures --write` refreshes the snapshots
 * after an intended change; `--check` is the CI form.
 */

import fs from "fs";
import path from "path";
import {
  generateBadSequenceRecoveryFixture,
  generateContentIntegrityTamperFixture,
  generateEventJournalGapFixture,
  generatePartialBulkRetireFixture,
  generateSorobanTimeoutFixture,
  type RareFailureFixture,
} from "./rareFailureFixtureGenerator";

type AnyFixture = RareFailureFixture<unknown, unknown, unknown>;

export const SEED_FIXTURE_GENERATORS = {
  soroban_rpc_timeout: generateSorobanTimeoutFixture,
  stellar_bad_sequence: generateBadSequenceRecoveryFixture,
  partial_bulk_finality_collision: generatePartialBulkRetireFixture,
  content_hash_tamper: generateContentIntegrityTamperFixture,
  event_journal_gap: generateEventJournalGapFixture,
} as unknown as Record<string, (seed: number) => AnyFixture>;

/** The seed each committed snapshot is generated from. Change it with --write. */
export const DEFAULT_SEEDS: Record<string, number> = {
  soroban_rpc_timeout: 1402,
  stellar_bad_sequence: 1403,
  partial_bulk_finality_collision: 1404,
  content_hash_tamper: 1405,
  event_journal_gap: 1406,
};

export const DEFAULT_FIXTURE_DIR = path.join(__dirname, "..", "..", "fixtures", "rare-failures");

const BLOCKED_ENVIRONMENTS = new Set(["production", "prod", "mainnet"]);

/**
 * Refuses to run where synthetic failure data must never be written
 * (same environment names as scripts/seedPreview.mjs).
 */
export function assertSeedEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  const name = (env.APP_ENV || env.VERCEL_ENV || env.NODE_ENV || "").toLowerCase();
  if (BLOCKED_ENVIRONMENTS.has(name)) {
    throw new Error(`Refusing to write rare-failure seed fixtures in environment "${name}".`);
  }
}

export interface SeedFixtureSnapshot {
  scenarioType: string;
  seed: number;
  fixture: Omit<AnyFixture, "expectedRecovery"> & {
    expectedRecovery: Omit<AnyFixture["expectedRecovery"], "assertFinalState">;
  };
}

/** The JSON form of a fixture: everything except the assertion function. */
export function toSnapshot(scenarioType: string, seed: number): SeedFixtureSnapshot {
  const generate = SEED_FIXTURE_GENERATORS[scenarioType];
  if (!generate) throw new Error(`Unknown rare-failure scenario "${scenarioType}".`);
  // JSON round trip drops the function and matches what is on disk.
  return JSON.parse(JSON.stringify({ scenarioType, seed, fixture: generate(seed) }));
}

export interface LoadResult {
  fixtures: AnyFixture[];
  errors: string[];
}

/** Loads every snapshot, regenerating each from its seed and reporting drift. */
export function loadRareFailureSeedFixtures(dir: string = DEFAULT_FIXTURE_DIR): LoadResult {
  const fixtures: AnyFixture[] = [];
  const errors: string[] = [];
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort() : [];
  if (files.length === 0) errors.push(`No rare-failure seed fixtures found in ${dir}.`);

  for (const file of files) {
    let snapshot: SeedFixtureSnapshot;
    try {
      snapshot = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    } catch (err) {
      errors.push(`${file}: not valid JSON (${(err as Error).message})`);
      continue;
    }
    const generate = SEED_FIXTURE_GENERATORS[snapshot?.scenarioType];
    if (!generate || !Number.isInteger(snapshot.seed)) {
      errors.push(`${file}: unknown scenarioType or missing integer seed`);
      continue;
    }
    const expected = toSnapshot(snapshot.scenarioType, snapshot.seed);
    if (JSON.stringify(expected) !== JSON.stringify(snapshot)) {
      errors.push(`${file}: drifted from the generator; run \`yarn seed:rare-failures --write\` if the change is intended`);
      continue;
    }
    fixtures.push(generate(snapshot.seed));
  }
  return { fixtures, errors };
}

/** Writes one snapshot per scenario. Re-running with the same seeds is a no-op. */
export function writeRareFailureSeedFixtures(
  dir: string = DEFAULT_FIXTURE_DIR,
  seeds: Record<string, number> = DEFAULT_SEEDS,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  assertSeedEnvironment(env);
  fs.mkdirSync(dir, { recursive: true });
  return Object.entries(seeds).map(([scenarioType, seed]) => {
    const file = path.join(dir, `${scenarioType}.json`);
    // Write to a temp file and rename, so an interrupted run never leaves a
    // half-written snapshot behind.
    fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(toSnapshot(scenarioType, seed), null, 2)}\n`);
    fs.renameSync(`${file}.tmp`, file);
    return file;
  });
}
