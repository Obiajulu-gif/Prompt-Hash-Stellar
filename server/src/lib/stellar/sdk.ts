import type * as StellarSdk from "@stellar/stellar-sdk" with { "resolution-mode": "import" };
import type * as StellarRpcSdk from "@stellar/stellar-sdk/rpc" with { "resolution-mode": "import" };

/**
 * The Stellar SDK is published as ESM, while this server is compiled to
 * CommonJS (see server/tsconfig.json). A static `import` would be emitted as
 * `require()` and fail at runtime with ERR_REQUIRE_ESM, so load it lazily via
 * a real dynamic `import()`, which TypeScript preserves in CommonJS output.
 */
let sdkPromise: Promise<typeof StellarSdk> | undefined;
let rpcPromise: Promise<typeof StellarRpcSdk> | undefined;

export function loadStellarSdk(): Promise<typeof StellarSdk> {
  sdkPromise ??= import("@stellar/stellar-sdk");
  return sdkPromise;
}

export function loadStellarRpcSdk(): Promise<typeof StellarRpcSdk> {
  rpcPromise ??= import("@stellar/stellar-sdk/rpc");
  return rpcPromise;
}
