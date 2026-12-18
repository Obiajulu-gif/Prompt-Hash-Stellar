import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import type { Request, Response } from "express";
import { Keypair } from "@stellar/stellar-sdk";
import { MongoMemoryServer } from "mongodb-memory-server";
import OwnershipTransferDispute from "../models/OwnershipTransferDispute";
import { AddOwnershipDisputeEvidence } from "../controllers/ownershipDisputeControllers";
import { recordAccessOrOwnershipChange } from "../services/auditTrail";
import { MAX_EVIDENCE_ITEMS, isDuplicateEvidence } from "../services/ownershipTransferDisputes";

/**
 * Ownership dispute evidence workflow (#1403): normal, failure, retry and
 * authorization paths of AddOwnershipDisputeEvidence against a real
 * (in-memory) MongoDB, so the compare-and-swap filter is exercised.
 */

vi.mock("../db/connectDb", () => ({ default: vi.fn() }));
vi.mock("../services/auditTrail", () => ({ recordAccessOrOwnershipChange: vi.fn() }));

const FROM = Keypair.random().publicKey();
const TO = Keypair.random().publicKey();
const STRANGER = Keypair.random().publicKey();

let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await OwnershipTransferDispute.init();
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  vi.mocked(recordAccessOrOwnershipChange).mockClear();
  await OwnershipTransferDispute.deleteMany({});
});

async function openDispute(overrides: Record<string, unknown> = {}) {
  const dispute = await OwnershipTransferDispute.create({
    transferId: new mongoose.Types.ObjectId().toString(),
    promptId: "prompt-1",
    fromWallet: FROM,
    toWallet: TO,
    filerWallet: FROM,
    status: "open",
    reason: "I never agreed to this transfer.",
    ...overrides,
  });
  return String(dispute._id);
}

async function addEvidence(disputeId: string, body: Record<string, unknown>) {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
  await AddOwnershipDisputeEvidence({ params: { disputeId }, body } as unknown as Request, res as unknown as Response);
  return { status: res.status.mock.calls[0][0] as number, body: res.json.mock.calls[0][0] };
}

const stored = async (id: string) => (await OwnershipTransferDispute.findById(id).lean())!.evidence;
const item = { walletAddress: FROM, note: "Signed agreement attached.", evidenceUrl: "https://example.com/agreement.pdf" };

describe("isDuplicateEvidence (#1403)", () => {
  const existing = [{ wallet: "a", note: "n", evidenceUrl: "" }];
  it("matches the same wallet, note and link, treating a missing link as empty", () => {
    expect(isDuplicateEvidence(existing, { wallet: "a", note: "n" })).toBe(true);
  });
  it("does not match another wallet, note or link", () => {
    expect(isDuplicateEvidence(existing, { wallet: "b", note: "n" })).toBe(false);
    expect(isDuplicateEvidence(existing, { wallet: "a", note: "other" })).toBe(false);
    expect(isDuplicateEvidence(existing, { wallet: "a", note: "n", evidenceUrl: "https://x.test/" })).toBe(false);
  });
});

describe("AddOwnershipDisputeEvidence (#1403)", () => {
  it("normal: a party adds evidence once and it is audited", async () => {
    const id = await openDispute();
    const res = await addEvidence(id, item);
    expect(res.status).toBe(201);
    expect(await stored(id)).toHaveLength(1);
    expect(recordAccessOrOwnershipChange).toHaveBeenCalledTimes(1);
  });

  it("retry: re-sending the same item replays it without a second write or audit event", async () => {
    const id = await openDispute();
    await addEvidence(id, item);
    const retry = await addEvidence(id, { ...item, note: `  ${item.note}  ` });
    expect(retry.status).toBe(200);
    expect(retry.body.replayed).toBe(true);
    expect(await stored(id)).toHaveLength(1);
    expect(recordAccessOrOwnershipChange).toHaveBeenCalledTimes(1);
  });

  it("retry: concurrent duplicate submissions store the item once", async () => {
    const id = await openDispute();
    const results = await Promise.all([addEvidence(id, item), addEvidence(id, item), addEvidence(id, item)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    expect(await stored(id)).toHaveLength(1);
  });

  it("retry: a replay still succeeds when the dispute is at its item cap", async () => {
    const id = await openDispute();
    for (let i = 0; i < MAX_EVIDENCE_ITEMS; i += 1) {
      expect((await addEvidence(id, { walletAddress: FROM, note: `item ${i}` })).status).toBe(201);
    }
    expect((await addEvidence(id, { walletAddress: FROM, note: "item 0" })).status).toBe(200);
    expect((await addEvidence(id, { walletAddress: FROM, note: "one more" })).status).toBe(409);
    expect(await stored(id)).toHaveLength(MAX_EVIDENCE_ITEMS);
  });

  it("the other party submitting the same text is a separate item", async () => {
    const id = await openDispute();
    await addEvidence(id, item);
    expect((await addEvidence(id, { ...item, walletAddress: TO })).status).toBe(201);
    expect(await stored(id)).toHaveLength(2);
  });

  it("failure: invalid input and resolved disputes are refused without writing", async () => {
    const id = await openDispute();
    expect((await addEvidence(id, { walletAddress: FROM, note: "" })).status).toBe(400);
    expect((await addEvidence(id, { ...item, evidenceUrl: "http://example.com/x" })).status).toBe(400);
    expect((await addEvidence(new mongoose.Types.ObjectId().toString(), item)).status).toBe(404);

    const closed = await openDispute({ status: "rejected" });
    expect((await addEvidence(closed, item)).status).toBe(409);
    expect(await stored(id)).toHaveLength(0);
  });

  it("only one dispute per transfer can be open, even when created concurrently", async () => {
    const transferId = new mongoose.Types.ObjectId().toString();
    const results = await Promise.allSettled([openDispute({ transferId }), openDispute({ transferId })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("authorization: a wallet that is not a party is refused", async () => {
    const id = await openDispute();
    expect((await addEvidence(id, { ...item, walletAddress: STRANGER })).status).toBe(403);
    expect((await addEvidence(id, { ...item, walletAddress: "not-a-wallet" })).status).toBe(400);
    expect(await stored(id)).toHaveLength(0);
  });
});
