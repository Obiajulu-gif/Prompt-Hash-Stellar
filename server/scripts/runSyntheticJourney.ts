import { Keypair } from "@stellar/stellar-sdk";
import {
  runSyntheticJourney,
  runSyntheticMonitoringSuite,
  type SyntheticMode,
} from "../src/services/syntheticJourneyMonitor";

const mode = process.env.SYNTHETIC_MODE ?? "authorization-probe";
const secret = process.env.SYNTHETIC_BUYER_SECRET;
const keypair = secret ? Keypair.fromSecret(secret) : undefined;
const buyerAddress = process.env.SYNTHETIC_BUYER_ADDRESS ?? keypair?.publicKey();

if (!process.env.SYNTHETIC_BASE_URL || !process.env.SYNTHETIC_PROMPT_ID || !buyerAddress) {
  console.error("SYNTHETIC_BASE_URL, SYNTHETIC_PROMPT_ID, and a synthetic buyer address are required.");
  process.exit(2);
}
if (!["authorized", "authorization-probe", "both"].includes(mode)) {
  console.error("SYNTHETIC_MODE must be authorized, authorization-probe, or both.");
  process.exit(2);
}
if ((mode === "authorized" || mode === "both") && !keypair) {
  console.error("SYNTHETIC_BUYER_SECRET is required for authorized or both mode.");
  process.exit(2);
}

const signChallenge = keypair
  ? (challenge: string) => Buffer.from(keypair.sign(Buffer.from(challenge, "utf8"))).toString("base64")
  : undefined;

async function main(): Promise<void> {
  const base = {
    baseUrl: process.env.SYNTHETIC_BASE_URL!,
    promptId: process.env.SYNTHETIC_PROMPT_ID!,
    buyerAddress: buyerAddress!,
  };
  if (mode === "both") {
    const result = await runSyntheticMonitoringSuite(
      { ...base, includeAuthorized: true },
      { fetch: globalThis.fetch, signChallenge },
    );
    console.log(JSON.stringify(result));
    process.exitCode = result.success ? 0 : 1;
    return;
  }

  const result = await runSyntheticJourney(
    { ...base, mode: mode as SyntheticMode },
    { fetch: globalThis.fetch, signChallenge },
  );
  console.log(JSON.stringify(result));
  process.exitCode = result.success ? 0 : 1;
}

void main().catch(() => {
  console.error("Synthetic journey runner failed.");
  process.exitCode = 1;
});
