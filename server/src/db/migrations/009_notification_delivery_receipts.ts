import type mongoose from "mongoose";

const COLLECTION = "notificationdeliveryreceipts";
const UNIQUE_INDEX = "notificationId_1_channel_1";
const RETRY_INDEX = "status_1_nextRetryAt_1";
const WALLET_INDEX = "recipientWallet_1_createdAt_-1";

/**
 * Delivery receipt indexes (#1344).
 *
 * Enables the `notificationdeliveryreceipts` collection for durable per-channel
 * delivery tracking. The unique `(notificationId, channel)` index is the same
 * insert-first dedupe guard the model declares, made deterministic here so it
 * exists even on deployments where Mongoose `autoIndex` is disabled.
 *
 * Additive only: no existing collection is read or rewritten, and the
 * `unique` build aborts (rather than auto-deletes) if duplicate rows already
 * exist, so a dirty collection is reconciled by an operator, never silently.
 */
export async function up(db: mongoose.mongo.Db): Promise<void> {
  const receipts = db.collection(COLLECTION);
  await receipts.createIndex(
    { notificationId: 1, channel: 1 },
    { unique: true, name: UNIQUE_INDEX },
  );
  await receipts.createIndex(
    { status: 1, nextRetryAt: 1 },
    { name: RETRY_INDEX },
  );
  await receipts.createIndex(
    { recipientWallet: 1, createdAt: -1 },
    { name: WALLET_INDEX },
  );
  console.log(
    `[009] Delivery receipt indexes ready on "${COLLECTION}" (${UNIQUE_INDEX}, ${RETRY_INDEX}, ${WALLET_INDEX}).`,
  );
}

/**
 * Index-only migration, so rollback is fully reversible: drop the three
 * indexes this migration created. Missing indexes are tolerated so a partial
 * or already-reverted database does not abort the rollback.
 */
export async function down(db: mongoose.mongo.Db): Promise<void> {
  const receipts = db.collection(COLLECTION);
  for (const name of [UNIQUE_INDEX, RETRY_INDEX, WALLET_INDEX]) {
    try {
      await receipts.dropIndex(name);
    } catch {
      // Index absent — nothing to roll back.
    }
  }
  console.log(`[009] Rolled back delivery receipt indexes on "${COLLECTION}".`);
}
