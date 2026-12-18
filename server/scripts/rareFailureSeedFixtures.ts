/**
 * Rare-failure seed fixtures CLI (#1402).
 *
 * Usage:
 *   yarn seed:rare-failures --check   verify committed snapshots (exit 1 on drift)
 *   yarn seed:rare-failures --write   regenerate snapshots from DEFAULT_SEEDS
 *
 * --write refuses to run when APP_ENV / VERCEL_ENV / NODE_ENV is production.
 */

import {
  loadRareFailureSeedFixtures,
  writeRareFailureSeedFixtures,
} from "../src/services/rareFailureSeedFixtures";

if (process.argv.includes("--write")) {
  for (const file of writeRareFailureSeedFixtures()) console.log(`wrote ${file}`);
} else {
  const { fixtures, errors } = loadRareFailureSeedFixtures();
  for (const error of errors) console.error(`✗ ${error}`);
  console.log(`${fixtures.length} rare-failure seed fixture(s) match their generators.`);
  process.exit(errors.length === 0 ? 0 : 1);
}
