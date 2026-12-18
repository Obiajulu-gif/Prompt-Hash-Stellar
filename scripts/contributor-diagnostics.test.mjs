import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  MAX_RETRIES,
  applySafeFixes,
  checkAuthorization,
  checkNetwork,
  formatReport,
  parseCliArgs,
  runDiagnostics,
  summarize,
} from "./contributor-diagnostics.mjs";

test("the CLI explains usage and rejects mistyped options before running checks", () => {
  const cli = new URL("./contributor-diagnostics.mjs", import.meta.url);
  const run = (flag) => spawnSync(process.execPath, [fileURLToPath(cli), flag], { encoding: "utf8" });
  assert.match(run("--help").stdout, /Usage.*--offline/);
  assert.match(run("--help").stdout, /--retries/);
  const typo = run("--offine");
  assert.equal(typo.status, 2);
  assert.match(typo.stderr, /Unknown option/);
});

test("safe fix does not overwrite a file created concurrently and can be retried", () => {
  const exists = (path) => path.endsWith(".env.example");
  const deniedCopy = (_from, _to, flags) => {
    assert.equal(flags, constants.COPYFILE_EXCL);
    throw Object.assign(new Error("already exists"), { code: "EEXIST" });
  };
  assert.deepEqual(applySafeFixes(".", { exists, copy: deniedCopy }), []);
  assert.equal(applySafeFixes(".", { exists, copy() {} }).length, 1);
});

test("normal path: formatReport formats passed and skipped results without em dashes", () => {
  const checks = [
    { id: "tool.node", group: "tooling", status: "pass", label: "node 22.0.0" },
    { id: "seed.fixtures", group: "seed", status: "pass", label: "fixtures present" },
    { id: "net.rpc", group: "network", status: "skip", label: "Soroban RPC (offline)" },
  ];
  const summary = summarize(checks);
  assert.equal(summary.ok, true);
  const report = formatReport({ checks, summary }, { verbose: true });
  assert.match(report, /Diagnostics OK\./);
  assert.equal(report.includes("\u2014"), false);
});

test("failure path: strict mode treats warnings as failures", () => {
  const checks = [
    { id: "tool.node", group: "tooling", status: "pass", label: "node 22.0.0" },
    { id: "net.horizon", group: "network", status: "warn", label: "Horizon unreachable", fix: "Check URL" },
  ];
  const relaxed = summarize(checks, { strict: false });
  assert.equal(relaxed.ok, true);
  const strict = summarize(checks, { strict: true });
  assert.equal(strict.ok, false);
});

test("authorization path: detects private key leakage in public environment variables", () => {
  const cleanEnv = {
    PUBLIC_STELLAR_NETWORK: "TESTNET",
    UNLOCK_PRIVATE_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  };
  const cleanChecks = checkAuthorization(cleanEnv);
  assert.equal(cleanChecks.some((c) => c.id === "auth.private_key_leak" && c.status === "pass"), true);

  const leakedEnv = {
    PUBLIC_UNLOCK_PRIVATE_KEY: "secret_leak_123",
  };
  const leakedChecks = checkAuthorization(leakedEnv);
  assert.equal(leakedChecks.some((c) => c.id === "auth.private_key_leak" && c.status === "fail"), true);
});

test("authorization path: validates key encoding format and operator privilege boundaries", () => {
  const invalidKeyEnv = {
    UNLOCK_PRIVATE_KEY: "too_short",
  };
  const badKeyChecks = checkAuthorization(invalidKeyEnv);
  assert.equal(badKeyChecks.some((c) => c.id.startsWith("auth.secret_format") && c.status === "fail"), true);

  const validKeyEnv = {
    UNLOCK_PRIVATE_KEY: Buffer.alloc(32, 7).toString("base64"),
  };
  const goodKeyChecks = checkAuthorization(validKeyEnv);
  assert.equal(goodKeyChecks.some((c) => c.id.startsWith("auth.secret_format") && c.status === "pass"), true);
});

test("retry path: retries transient network probe failures up to configured count", async () => {
  let attempts = 0;
  const mockFetch = async () => {
    attempts++;
    if (attempts < 2) {
      throw new Error("Temporary network timeout");
    }
    return {
      ok: true,
      json: async () => ({ result: { status: "healthy" } }),
    };
  };

  const env = {
    PUBLIC_STELLAR_NETWORK: "TESTNET",
    PUBLIC_STELLAR_RPC_URL: "https://soroban-testnet.stellar.org",
  };

  const results = await checkNetwork(env, {
    fetchImpl: mockFetch,
    offline: false,
    retries: 2,
    retryDelayMs: 0,
  });

  assert.equal(attempts >= 2, true);
  const rpcCheck = results.find((r) => r.id === "net.rpc");
  assert.equal(rpcCheck.status, "pass");
  assert.match(rpcCheck.detail, /recovered after 1 retry/);
});

test("authorization path: rejects non-retryable 401/403 network responses without retrying", async () => {
  let attempts = 0;
  const mockFetch = async () => {
    attempts++;
    return {
      ok: false,
      status: 401,
      json: async () => ({ error: "unauthorized" }),
    };
  };

  const env = {
    PUBLIC_STELLAR_NETWORK: "TESTNET",
    PUBLIC_STELLAR_RPC_URL: "https://soroban-testnet.stellar.org",
  };

  const results = await checkNetwork(env, {
    fetchImpl: mockFetch,
    offline: false,
    retries: 3,
    retryDelayMs: 0,
  });

  assert.equal(attempts, 1);
  const authCheck = results.find((r) => r.id === "net.auth:rpc");
  assert.equal(authCheck?.status, "fail");
  assert.match(authCheck?.detail ?? "", /HTTP 401/);
  assert.ok(authCheck?.fix);
});

test("authorization path: detects keypair collision and leaked admin/API tokens", () => {
  const sameKey = Buffer.alloc(32, 9).toString("base64");
  const checks = checkAuthorization({
    UNLOCK_PUBLIC_KEY: sameKey,
    UNLOCK_PRIVATE_KEY: sameKey,
    VITE_ADMIN_TOKEN: "tok_123",
  });
  assert.equal(checks.some((c) => c.id === "auth.key_pair_distinct:UNLOCK_PRIVATE_KEY" && c.status === "fail"), true);
  assert.equal(checks.some((c) => c.id === "auth.private_key_leak" && c.status === "fail"), true);
});

test("CLI arg parsing validates --retries bounds, --only groups, and --dry-run", () => {
  const ok = parseCliArgs(["--offline", "--retries=3", "--only=env,authorization", "--fix", "--dry-run"]);
  assert.equal(ok.error, undefined);
  assert.equal(ok.retries, 3);
  assert.deepEqual(ok.only, ["env", "authorization"]);
  assert.equal(ok.dryRun, true);

  assert.match(parseCliArgs([`--retries=${MAX_RETRIES + 1}`]).error, /Invalid --retries/);
  assert.match(parseCliArgs(["--retries=-1"]).error, /Invalid --retries/);
  assert.match(parseCliArgs(["--retries=abc"]).error, /Invalid --retries/);
  assert.match(parseCliArgs(["--only=bogus"]).error, /Unknown group/);
});

test("safe fix dry-run previews actions without writing to disk", () => {
  let copied = false;
  const exists = (p) => p.endsWith(".env.example");
  const copy = () => {
    copied = true;
  };
  const actions = applySafeFixes(".", { exists, copy, dryRun: true });
  assert.equal(copied, false);
  assert.equal(actions.length, 1);
  assert.match(actions[0], /dry-run/);
});

test("runDiagnostics supports --only group filtering", async () => {
  const report = await runDiagnostics({
    root: ".",
    processEnv: {
      PUBLIC_STELLAR_NETWORK: "TESTNET",
      UNLOCK_PRIVATE_KEY: Buffer.alloc(32, 5).toString("base64"),
      UNLOCK_PUBLIC_KEY: Buffer.alloc(32, 6).toString("base64"),
    },
    only: ["authorization"],
    offline: true,
  });
  assert.equal(report.checks.every((c) => c.group === "authorization"), true);
  assert.equal(report.summary.ok, true);
});
