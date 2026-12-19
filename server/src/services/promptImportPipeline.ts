/**
 * Secure import pipeline (#secure-import).
 *
 * A thin, fully testable layer on top of `planPromptImport` that turns the
 * existing dry-run planner into a preview → commit → rollback workflow:
 *
 *   preview  — validates rows, produces a deterministic `previewId` bound to
 *              the exact input, and quarantines unsafe rows with stable
 *              reason codes. Preview never writes to a store and never
 *              echoes raw payload references (only hashed `rowRef`s).
 *   commit   — refuses to run unless the supplied `previewId` matches a fresh
 *              re-plan of the same input, then applies rows through an
 *              `ImportStore`. Every accepted row is traceable (importId +
 *              rowRef), and writes are idempotent per `importId` so a crashed
 *              or retried commit converges to the same receipt.
 *   rollback — reverses the most recent commit: rows created by the import
 *              are deleted, rows updated by it are restored from the snapshot
 *              stored at commit time. Superseded rows (a later import touched
 *              them) are skipped and reported instead of clobbered.
 *
 * The store interface keeps this pure logic free of Mongoose; production
 * callers adapt a Mongo-backed store, tests use `createMemoryImportStore`.
 */

import { createHash } from "node:crypto";
import {
  planPromptImport,
  type ImportExisting,
  type PromptImportRow,
} from "./promptImport";
import { redactSensitiveFields } from "./sensitiveContent";

export type QuarantineReasonCode =
  | "missing_identity"
  | "missing_creator"
  | "invalid_metadata"
  | "duplicate_row"
  | "ownership_mismatch"
  | "unsafe_payload";

export interface QuarantinedRow {
  rowRef: string;
  externalId?: string;
  reasonCodes: QuarantineReasonCode[];
}

export interface PreviewRowRef {
  rowRef: string;
  externalId?: string;
}

export interface ImportPreview {
  previewId: string;
  createdAt: string;
  counts: { create: number; update: number; quarantine: number };
  create: PreviewRowRef[];
  update: PreviewRowRef[];
  quarantined: QuarantinedRow[];
}

export interface StoredImportedPrompt {
  externalId: string;
  creatorWallet: string;
  /** Deterministic import identity; repeated commits reuse it. */
  importId: string;
  rowRef: string;
  origin: "created" | "updated";
  /** Snapshot before this import wrote the row, for rollback. */
  previousRecord: StoredImportedPrompt | null;
  /** SHA-256 link to the preceding accepted record in this import. */
  previousProvenanceHash?: string;
  /** SHA-256 digest binding this imported row to its import and predecessor. */
  provenanceHash?: string;
  row: PromptImportRow;
}

export interface ImportStore {
  listExisting(): Promise<ImportExisting[]>;
  get(externalId: string): Promise<StoredImportedPrompt | undefined>;
  put(record: StoredImportedPrompt): Promise<void>;
  delete(externalId: string): Promise<void>;
}

export interface ImportReceiptRow {
  action: "created" | "updated";
  externalId?: string;
  rowRef: string;
  importId: string;
}

export interface ImportProvenanceEntry {
  rowRef: string;
  externalId: string;
  action: "created" | "updated";
  contentHash: string;
  previousHash: string;
  hash: string;
}

export interface ImportReceipt {
  importId: string;
  previewId: string;
  committedAt: string;
  receiptHash: string;
  /** Ordered, tamper-evident SHA-256 chain for accepted imported rows. */
  provenance: {
    algorithm: "sha256-chain-v1";
    rootHash: string;
    records: ImportProvenanceEntry[];
  };
  rows: ImportReceiptRow[];
  quarantined: QuarantinedRow[];
}

export interface RollbackReport {
  importId: string;
  rolledBackAt: string;
  reverted: number;
  skipped: Array<{
    externalId: string;
    reason: "missing" | "superseded" | "missing_snapshot";
  }>;
}

export class ImportPreviewMismatchError extends Error {
  constructor() {
    super(
      "Import commit refused: the provided previewId does not match the supplied rows (input changed after preview). Re-run preview.",
    );
    this.name = "ImportPreviewMismatchError";
  }
}

/** Map `planPromptImport` error strings to stable, machine-readable codes. */
function toReasonCode(error: string): QuarantineReasonCode {
  if (error.includes("externalId or payloadRef")) return "missing_identity";
  if (error.includes("creatorWallet")) return "missing_creator";
  if (error.includes("invalid prompt metadata")) return "invalid_metadata";
  if (error.includes("duplicate row")) return "duplicate_row";
  if (error.includes("ownership")) return "ownership_mismatch";
  return "invalid_metadata";
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Stable, non-reversible row reference. Derived from identity fields only, so
 * it never carries the raw `payloadRef` and stays stable across preview and
 * commit.
 */
export function computeRowRef(row: PromptImportRow): string {
  return `row_${sha256(
    JSON.stringify({
      externalId: row.externalId ?? null,
      payloadRef: row.payloadRef ?? null,
      creatorWallet: row.creatorWallet ?? null,
    }),
  ).slice(0, 32)}`;
}

/**
 * True when a row carries deny-listed content (secrets, keys, plaintext,
 * ciphertext) or oversized fields. Such rows never reach the store; they are
 * quarantined with `unsafe_payload`.
 */
export function containsUnsafeContent(row: PromptImportRow): boolean {
  return JSON.stringify(redactSensitiveFields(row)) !== JSON.stringify(row);
}

/**
 * Validate and plan an import without any mutation. The returned
 * `previewId` is a deterministic hash of the input rows — commit refuses to
 * run unless it matches — while the create/update/quarantine split reflects
 * the `existing` records supplied at preview time.
 */
export function previewPromptImport(
  rows: PromptImportRow[],
  existing: ImportExisting[] = [],
  now: Date = new Date(),
): ImportPreview {
  const report = planPromptImport(rows, existing);

  const quarantineFromInvalid: QuarantinedRow[] = report.invalid.map(
    (entry) => ({
      rowRef: computeRowRef(entry.row),
      externalId: entry.row.externalId,
      reasonCodes: Array.from(new Set(entry.errors.map(toReasonCode))),
    }),
  );

  const createdRefs: PreviewRowRef[] = [];
  const updatedRefs: PreviewRowRef[] = [];
  const unsafe: QuarantinedRow[] = [];

  for (const planned of planRowsInInputOrder(rows, report)) {
    const ref = computeRowRef(planned.row);
    if (containsUnsafeContent(planned.row)) {
      unsafe.push({
        rowRef: ref,
        externalId: planned.row.externalId,
        reasonCodes: ["unsafe_payload"],
      });
      continue;
    }
    const target = planned.action === "create" ? createdRefs : updatedRefs;
    target.push({ rowRef: ref, externalId: planned.row.externalId });
  }

  const quarantined = [...quarantineFromInvalid, ...unsafe];

  // The preview id binds to the exact *input rows* only. Store state is
  // deliberately excluded: it is re-validated at commit time (ownership,
  // duplicates), and excluding it keeps `previewId` stable across retries so
  // commit stays idempotent after a partial or repeated run.
  const previewId = `prev_${sha256(JSON.stringify({ rows })).slice(0, 40)}`;

  return {
    previewId,
    createdAt: now.toISOString(),
    counts: {
      create: createdRefs.length,
      update: updatedRefs.length,
      quarantine: quarantined.length,
    },
    create: createdRefs,
    update: updatedRefs,
    quarantined,
  };
}

function canonicalReceipt(input: {
  importId: string;
  previewId: string;
  rows: ImportReceiptRow[];
  quarantined: QuarantinedRow[];
  provenanceRootHash?: string;
}): string {
  return JSON.stringify({
    importId: input.importId,
    previewId: input.previewId,
    rows: input.rows,
    quarantined: input.quarantined,
    ...(input.provenanceRootHash
      ? { provenanceRootHash: input.provenanceRootHash }
      : {}),
  });
}

const PROVENANCE_GENESIS = "0".repeat(64);

function provenanceEntryHash(
  input: Omit<ImportProvenanceEntry, "hash"> & { importId: string },
): string {
  return sha256(JSON.stringify({
    version: 1,
    importId: input.importId,
    rowRef: input.rowRef,
    externalId: input.externalId,
    action: input.action,
    contentHash: input.contentHash,
    previousHash: input.previousHash,
  }));
}

/**
 * Verify the receipt digest and every link in its ordered provenance chain.
 * This detects content, ordering, predecessor, and receipt tampering. For
 * authenticity across a hostile database rewrite, retain the root hash in an
 * independently controlled audit log or sign it with an externally managed key.
 */
export function verifyImportReceipt(receipt: ImportReceipt): boolean {
  if (
    receipt.provenance?.algorithm !== "sha256-chain-v1" ||
    !Array.isArray(receipt.provenance.records) ||
    !/^[a-f0-9]{64}$/.test(receipt.provenance.rootHash)
  ) return false;

  let previousHash = PROVENANCE_GENESIS;
  for (const entry of receipt.provenance.records) {
    if (
      !/^[a-f0-9]{64}$/.test(entry.contentHash) ||
      entry.previousHash !== previousHash ||
      !/^[a-f0-9]{64}$/.test(entry.hash)
    ) return false;
    const expected = provenanceEntryHash({ ...entry, importId: receipt.importId });
    if (expected !== entry.hash) return false;
    previousHash = entry.hash;
  }

  if (receipt.provenance.rootHash !== previousHash) return false;
  return receipt.receiptHash === sha256(canonicalReceipt({
    importId: receipt.importId,
    previewId: receipt.previewId,
    rows: receipt.rows,
    quarantined: receipt.quarantined,
    provenanceRootHash: receipt.provenance.rootHash,
  }));
}

interface PlannedRow {
  row: PromptImportRow;
  action: "create" | "update";
}

/**
 * Classify accepted rows in payload order (not in "all creates, then all
 * updates" order) so previews and receipts read like the input, and duplicate
 * identities only surface once (later duplicates are quarantined by the
 * planner and never accepted).
 */
function planRowsInInputOrder(
  rows: PromptImportRow[],
  report: ReturnType<typeof planPromptImport>,
): PlannedRow[] {
  const byRef = new Map<string, PlannedRow>();
  for (const row of report.created)
    byRef.set(computeRowRef(row), { row, action: "create" });
  for (const row of report.updated)
    byRef.set(computeRowRef(row), { row, action: "update" });

  const ordered: PlannedRow[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const ref = computeRowRef(row);
    const planned = byRef.get(ref);
    if (!planned || seen.has(ref)) continue;
    seen.add(ref);
    ordered.push(planned);
  }
  return ordered;
}

/**
 * Apply a previewed import through `store`. Idempotent per `previewId`:
 * calling it again (after a crash, timeout, or operator retry) re-verifies the
 * preview, finds rows already stamped with this `importId`, and returns the
 * same receipt without duplicating writes.
 */
export async function commitPromptImport(
  store: ImportStore,
  rows: PromptImportRow[],
  context: { previewId: string; now?: Date },
): Promise<ImportReceipt> {
  const existing = await store.listExisting();
  const preview = previewPromptImport(
    rows,
    existing,
    context.now ?? new Date(),
  );
  if (preview.previewId !== context.previewId) {
    throw new ImportPreviewMismatchError();
  }

  const report = planPromptImport(rows, existing);
  const accepted = planRowsInInputOrder(rows, report).filter(
    (planned) => !containsUnsafeContent(planned.row),
  );

  const importId = preview.previewId;
  const receiptRows: ImportReceiptRow[] = [];
  const provenanceRecords: ImportProvenanceEntry[] = [];
  let previousHash = PROVENANCE_GENESIS;

  for (const planned of accepted) {
    const row = planned.row;
    const externalId = row.externalId!;
    const rowRef = computeRowRef(row);
    const current = await store.get(externalId);

    if (current && current.importId === importId) {
      // Already written by a previous attempt of this same import — reuse its
      // immutable digest so a retry reproduces the same chain and receipt.
      const contentHash = sha256(JSON.stringify(current.row));
      const entry: ImportProvenanceEntry = {
        rowRef: current.rowRef,
        externalId,
        action: current.origin,
        contentHash,
        previousHash: current.previousProvenanceHash ?? previousHash,
        hash: current.provenanceHash ?? "",
      };
      if (!entry.hash) {
        entry.hash = provenanceEntryHash({ ...entry, importId });
      }
      provenanceRecords.push(entry);
      previousHash = entry.hash;
      receiptRows.push({
        action: current.origin,
        externalId,
        rowRef: current.rowRef,
        importId,
      });
      continue;
    }

    const origin: "created" | "updated" = current ? "updated" : "created";
    const contentHash = sha256(JSON.stringify(row));
    const entryBase = {
      rowRef,
      externalId,
      action: origin,
      contentHash,
      previousHash,
    };
    const entry: ImportProvenanceEntry = {
      ...entryBase,
      hash: provenanceEntryHash({ ...entryBase, importId }),
    };
    const record: StoredImportedPrompt = {
      externalId,
      creatorWallet: row.creatorWallet!,
      importId,
      rowRef,
      origin,
      previousRecord: current ?? null,
      previousProvenanceHash: previousHash,
      provenanceHash: entry.hash,
      row: { ...row },
    };
    await store.put(record);
    provenanceRecords.push(entry);
    previousHash = entry.hash;
    receiptRows.push({ action: origin, externalId, rowRef, importId });
  }

  const receiptBase = {
    importId,
    previewId: preview.previewId,
    committedAt: (context.now ?? new Date()).toISOString(),
    rows: receiptRows,
    quarantined: preview.quarantined,
  };

  const provenance = {
    algorithm: "sha256-chain-v1" as const,
    rootHash: previousHash,
    records: provenanceRecords,
  };
  return {
    ...receiptBase,
    provenance,
    receiptHash: sha256(canonicalReceipt({
      ...receiptBase,
      provenanceRootHash: provenance.rootHash,
    })),
  };
}

/**
 * Reverse a commit. Safe to retry: rows already restored/removed are skipped
 * on the second run. Rows touched by a later import (`importId` mismatch) are
 * never clobbered — they are reported under `skipped` for manual recovery.
 */
export async function rollbackPromptImport(
  store: ImportStore,
  receipt: Pick<ImportReceipt, "importId" | "rows">,
  now: Date = new Date(),
): Promise<RollbackReport> {
  const report: RollbackReport = {
    importId: receipt.importId,
    rolledBackAt: now.toISOString(),
    reverted: 0,
    skipped: [],
  };

  for (const row of receipt.rows) {
    const externalId = row.externalId;
    if (!externalId) {
      report.skipped.push({ externalId: row.rowRef, reason: "missing" });
      continue;
    }

    const current = await store.get(externalId);
    if (!current) {
      // Already rolled back (created row removed) or manually deleted.
      report.skipped.push({ externalId, reason: "missing" });
      continue;
    }

    if (current.importId !== receipt.importId) {
      report.skipped.push({ externalId, reason: "superseded" });
      continue;
    }

    if (row.action === "created") {
      await store.delete(externalId);
      report.reverted += 1;
      continue;
    }

    if (!current.previousRecord) {
      report.skipped.push({ externalId, reason: "missing_snapshot" });
      continue;
    }
    await store.put(current.previousRecord);
    report.reverted += 1;
  }

  return report;
}

/** Reference in-memory store for tests, dry-run tooling, and local CLI runs. */
export function createMemoryImportStore(
  initial: StoredImportedPrompt[] = [],
): ImportStore & { dump(): StoredImportedPrompt[] } {
  const byExternalId = new Map<string, StoredImportedPrompt>(
    initial.map((record) => [record.externalId, record]),
  );

  return {
    async listExisting() {
      return [...byExternalId.values()].map((record) => ({
        externalId: record.externalId,
        creatorWallet: record.creatorWallet,
      }));
    },
    async get(externalId: string) {
      return byExternalId.get(externalId);
    },
    async put(record: StoredImportedPrompt) {
      byExternalId.set(record.externalId, record);
    },
    async delete(externalId: string) {
      byExternalId.delete(externalId);
    },
    dump() {
      return [...byExternalId.values()];
    },
  };
}
