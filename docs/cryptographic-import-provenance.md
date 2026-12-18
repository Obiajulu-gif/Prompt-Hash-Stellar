# Cryptographic provenance for imported records (Issue #1206)

The secure prompt import pipeline now writes a SHA-256 provenance link for each accepted row.

## Record format

Each stored imported row carries:
- `provenanceHash`: SHA-256 digest binding the import ID, row reference, external ID, create/update action, canonical row-content digest, and predecessor digest.
- `previousProvenanceHash`: digest of the preceding accepted row in the same import.
- Legacy rows without these fields remain readable. Their first subsequent import starts a new chain and does not rewrite historical records.

The import receipt exposes `provenance.algorithm = "sha256-chain-v1"`, the ordered digest entries, and a root hash. `verifyImportReceipt` checks every link and the receipt digest. A changed row digest, predecessor, chain order, root, or receipt invalidates verification.

## Retries, failures, and rollback

- Preview IDs still bind commits to the exact input. A changed input is rejected before writes.
- A retry reuses stored row digests for records already written by the same import, avoiding duplicate writes and preserving the receipt chain.
- Invalid or unsafe rows remain quarantined and are not included in the accepted-row chain.
- Rollback restores the previous record snapshot, including its prior provenance digests. Created rows are removed. Superseded rows are never overwritten.
- A missing legacy digest is tolerated for compatibility; a new accepted record is assigned a digest when imported.

## Authorization and trust boundary

The existing bulk-import controller continues to require an authenticated admin or maintainer. The pure import pipeline does not introduce a second authorization mechanism.

SHA-256 chaining is tamper-evident when the receipt root is retained independently. It is not a digital signature: an actor able to rewrite both the records and the only copy of the root can recompute the chain. Production deployments should anchor the root in an independently controlled audit sink or sign it with a separately managed Ed25519 key. No private key is stored in the application database.

## Verification

Run the focused suite:

```bash
cd server
yarn vitest run src/tests/promptImportPipeline.test.ts
```

Call `verifyImportReceipt(receipt)` on a retrieved receipt before treating it as verified. A false result means the receipt or one of its chain links does not match the recorded digest.
