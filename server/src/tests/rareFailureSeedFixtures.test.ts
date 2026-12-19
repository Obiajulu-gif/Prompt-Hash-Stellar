import { afterEach, describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  DEFAULT_SEEDS,
  SEED_FIXTURE_GENERATORS,
  assertSeedEnvironment,
  loadRareFailureSeedFixtures,
  writeRareFailureSeedFixtures,
} from "../services/rareFailureSeedFixtures";

/**
 * Contributor seed fixtures for rare failures (#1402): the committed
 * snapshots load, stay in step with their generators, and cover the normal,
 * failure, retry and authorization paths of the seeding tool.
 */

const DEV = { NODE_ENV: "development" } as NodeJS.ProcessEnv;
const tmpDirs: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rare-failure-seeds-"));
  tmpDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("committed rare-failure seed fixtures (#1402)", () => {
  it("normal: every scenario has a snapshot that matches its generator", () => {
    const { fixtures, errors } = loadRareFailureSeedFixtures();
    expect(errors).toEqual([]);
    expect(fixtures.map((f) => f.scenarioType).sort()).toEqual(Object.keys(SEED_FIXTURE_GENERATORS).sort());
  });

  it("loaded fixtures carry a working recovery assertion", () => {
    for (const fixture of loadRareFailureSeedFixtures().fixtures) {
      expect(fixture.expectedRecovery.assertFinalState(fixture.expectedRecovery.expectedState)).toBe(true);
      // The pre-recovery state is never an acceptable end state.
      expect(fixture.expectedRecovery.assertFinalState(fixture.initialState as never)).toBe(false);
    }
  });
});

describe("seeding tool (#1402)", () => {
  it("retry: re-running --write with the same seeds produces identical files", () => {
    const dir = tmp();
    const first = writeRareFailureSeedFixtures(dir, DEFAULT_SEEDS, DEV).map((f) => fs.readFileSync(f, "utf8"));
    const second = writeRareFailureSeedFixtures(dir, DEFAULT_SEEDS, DEV).map((f) => fs.readFileSync(f, "utf8"));
    expect(second).toEqual(first);
    expect(fs.readdirSync(dir).some((f) => f.endsWith(".tmp"))).toBe(false);
  });

  it("failure: a hand-edited snapshot is reported as drift and not loaded", () => {
    const dir = tmp();
    const [file] = writeRareFailureSeedFixtures(dir, { soroban_rpc_timeout: 7 }, DEV);
    const snapshot = JSON.parse(fs.readFileSync(file, "utf8"));
    snapshot.fixture.expectedRecovery.action = "ROLLBACK";
    fs.writeFileSync(file, JSON.stringify(snapshot));

    const { fixtures, errors } = loadRareFailureSeedFixtures(dir);
    expect(fixtures).toEqual([]);
    expect(errors[0]).toMatch(/drifted from the generator/);
  });

  it("failure: malformed, unknown and empty fixture sets are reported", () => {
    const dir = tmp();
    expect(loadRareFailureSeedFixtures(dir).errors[0]).toMatch(/No rare-failure seed fixtures/);
    fs.writeFileSync(path.join(dir, "broken.json"), "{");
    fs.writeFileSync(path.join(dir, "unknown.json"), JSON.stringify({ scenarioType: "nope", seed: 1 }));
    const { errors } = loadRareFailureSeedFixtures(dir);
    expect(errors).toEqual([
      expect.stringMatching(/^broken\.json: not valid JSON/),
      expect.stringMatching(/^unknown\.json: unknown scenarioType/),
    ]);
  });

  it("authorization: refuses to write in production-like environments", () => {
    for (const env of [{ NODE_ENV: "production" }, { APP_ENV: "mainnet" }, { VERCEL_ENV: "prod" }]) {
      expect(() => assertSeedEnvironment(env as NodeJS.ProcessEnv)).toThrow(/Refusing/);
      expect(() => writeRareFailureSeedFixtures(tmp(), DEFAULT_SEEDS, env as NodeJS.ProcessEnv)).toThrow(/Refusing/);
    }
    expect(() => assertSeedEnvironment(DEV)).not.toThrow();
  });
});
