# Soroban Deployment & Upgrade Scripts

This directory contains scripts to automate the deployment, initialization, and upgrade of the `PromptHash` contract.

## Prerequisites

- [Stellar CLI](https://developers.stellar.org/docs/build/smart-contracts/getting-started/setup#install-the-stellar-cli) installed.
- Rust and Soroban target installed (`rustup target add wasm32-unknown-unknown`).

## Scripts

### 1. `deploy.sh`
Deploys and initializes the contract to a specified network. It also automatically updates your `.env` and `.env.local` files.

**Usage:**
```bash
# Deploy to testnet (default)
./scripts/deploy.sh

# Deploy to local network
./scripts/deploy.sh local
```

**Environment Variables:**
- `NETWORK`: Target network (`testnet`, `local`). Defaults to `testnet`.
- `ADMIN_ALIAS`: Alias for the admin identity. Defaults to `admin`.
- `FEE_WALLET_ALIAS`: Alias for the fee wallet identity. Defaults to `fee_wallet`.

### 2. `upgrade.sh`
Upgrades an existing contract instance with a new Wasm version.

**Usage:**
```bash
# Upgrade on testnet
./scripts/upgrade.sh

# Upgrade on local
./scripts/upgrade.sh local
```

**Note:** Ensure `CONTRACT_ID` is set in your `.env` file or passed as an environment variable.

### 3. `verify.sh`
Performs a comprehensive check of the deployed contract's configuration (owner, fee settings, XLM SAC, etc.).

**Usage:**
```bash
./scripts/verify.sh local
```

### 4. `preflight_upgrade.py`
Blocks network-affecting upgrades on unacknowledged breaking interface changes. See `docs/operations/contract-upgrades.md` and `contracts/prompt-hash/MIGRATION.md`.

### 5. `dry-run-migration.py` (#712)
Previews the storage-migration effect of an upgrade **without writing state**:
classifies the pending diff as `no-op`/`additive`/`incompatible` and reports
affected key families, expected writes, TTL implications, and rollback notes.

```bash
python3 scripts/dry-run-migration.py report          # human-readable
python3 scripts/dry-run-migration.py report --json   # machine-readable
python3 scripts/dry-run-migration.py self-test       # classifier coverage
```

### 6. `deployment-rollback.mjs` (#1351)
Verifies that a deployment can be safely rolled back to a previously installed
Wasm hash (readiness + optional execution + post-rollback confirmation). Covers
normal, failure, retry, and authorization paths. See
`docs/operations/deployment-rollback-verification.md`.

```bash
# Offline readiness check against a rollback record
node scripts/deployment-rollback.mjs verify --rollback-record rollback.json \
  --actor ops-admin --role admin

# Offline coverage of normal/failure/retry/authorization paths
node scripts/deployment-rollback.mjs self-check

# Automated tests
node --test scripts/deployment-rollback.test.mjs
```


### 7. `ownership-transfer-verify.mjs` (#1350)
Verifies the OpenZeppelin two-step ownership handoff exposed by
`PromptHashContract` (`impl Ownable for PromptHashContract {}`): planning a
bounded acceptance window, checking whether a pending transfer can still be
accepted or has expired, enforcing owner/pending-owner authorization, and
emitting the exact `stellar contract invoke` command. Mirrors the pinned
`stellar-access` error codes (2200–2203) and the inclusive deadline.
See `docs/operations/ownership-transfer-verification.md`.

```bash
# Verify a pending-transfer record (exit 0 acceptable, 1 blocked, 2 bad input)
node scripts/ownership-transfer-verify.mjs verify --record transfer.json \
  --actor G<PROPOSED_OWNER>

# Plan a propose call with a bounded window and print the invoke command
node scripts/ownership-transfer-verify.mjs plan-transfer \
  --owner G<CURRENT_OWNER> --new-owner G<PROPOSED_OWNER> \
  --contract-id C... --current-ledger 123000 --window-hours 24

# Offline coverage of normal/failure/retry/authorization paths
node scripts/ownership-transfer-verify.mjs self-check

# Automated tests
node --test scripts/ownership-transfer-verify.test.mjs
```


### Manual entitlement repair (#927)

Run from `server/` with `MONGODB_URI` configured. A purchase ID is required;
the command previews the entitlement change by default and performs no writes.
Pass `--apply` to update only that purchase's entitlement and append a
hash-chained audit record. Already-consistent records are a no-op.

```bash
npm run repair:entitlement -- --purchase-id <mongo-purchase-id>
npm run repair:entitlement -- --purchase-id <mongo-purchase-id> --apply
```

Set `REPAIR_ACTOR` to identify the operator in the audit trail; otherwise the
current OS username (or `manual-cli`) is recorded.

## Environment Consistency

The `deploy.sh` script synchronizes the following variables across `.env` and `.env.local`:
- `PUBLIC_STELLAR_NETWORK`
- `PUBLIC_STELLAR_NETWORK_PASSPHRASE`
- `PUBLIC_STELLAR_RPC_URL`
- `PUBLIC_PROMPT_HASH_CONTRACT_ID`
- `PUBLIC_STELLAR_NATIVE_ASSET_CONTRACT_ID`

This ensures that the frontend and backend are always pointing to the correct contract instance.

## Upgrade Flow Assumptions

- The `upgrade` function can only be called by the current contract owner.
- The new Wasm hash must be installed on the network first (handled by the script).
- Contract state is preserved during the upgrade.
