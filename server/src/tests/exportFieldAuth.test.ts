import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EXPORT_FIELD_SCOPES,
  ExportFieldAuthError,
  authorizeExportFields,
  buildPromptMongooseSelect,
  projectAuthorizedExportRecord,
  verifyDownloadFieldAuthorization,
} from "../services/exportFieldAuth";

const mocks = vi.hoisted(() => ({
  findById: vi.fn(),
  promptFind: vi.fn(),
  findOneAndUpdate: vi.fn(),
  findByIdAndUpdate: vi.fn(),
  updateOne: vi.fn(),
  beginTransfer: vi.fn(),
}));

vi.mock("../db/connectDb", () => ({ default: vi.fn().mockResolvedValue(true) }));
vi.mock("../models/ExportRecord", () => ({
  ExportRecord: {
    findById: () => ({ lean: mocks.findById }),
    findOneAndUpdate: mocks.findOneAndUpdate,
    findByIdAndUpdate: mocks.findByIdAndUpdate,
    updateOne: mocks.updateOne,
  },
}));
vi.mock("../models/Prompt", () => ({
  default: {
    find: mocks.promptFind,
  },
}));
vi.mock("../services/auditTrail", () => ({
  hashWalletAddress: (addr: string) => `hash_${addr.toLowerCase()}`,
}));
vi.mock("../services/transferExecution", () => ({
  beginTransfer: mocks.beginTransfer,
  TransferCancelledError: class extends Error {},
  TransferError: class extends Error {
    status = 409;
  },
  responseAbortSignal: () => undefined,
}));
vi.mock("../middleware/adminAuth", () => ({
  requireAdminScope: () => (req: any, res: any, next: () => void) => {
    const requester = req.get("x-test-actor");
    if (!requester) return res.sendStatus(401);
    const scopesHeader = req.get("x-test-scopes");
    req.admin = {
      sub: requester,
      scope: scopesHeader ? scopesHeader.split(",").map((s: string) => s.trim()) : undefined,
    };
    next();
  },
}));
vi.mock("../middleware/idempotency", () => ({
  requireIdempotency: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../middleware/rateLimiter", () => ({
  authLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import { collectExportRecords, mayDownloadExport, verifyExportChecksum } from "../services/exportService";
import { exportRouter } from "../routes/exportRoutes";
import { jsonCall, startHttpServer, type HttpTestServer } from "./helpers/httpApp";

let server: HttpTestServer;

beforeAll(async () => {
  server = await startHttpServer((app) => app.use("/exports", exportRouter));
});

afterAll(async () => server?.close());

beforeEach(() => {
  vi.resetAllMocks();
});

describe("Field-Level Export Authorization (Issue #1406)", () => {
  describe("policy unit behavior (normal, failure, authorization)", () => {
    it("allows owners to export integrity fields and restricts cross-user admins without scope", () => {
      const ownerFields = authorizeExportFields("prompt", { isSelfExport: true, role: "owner" });
      expect(ownerFields).toContain("contentHash");
      expect(ownerFields).toContain("price");

      const standardAdminFields = authorizeExportFields("prompt", {
        isSelfExport: false,
        role: "admin",
        scopes: ["exports:read"],
      });
      expect(standardAdminFields).not.toContain("contentHash");

      const integrityAdminFields = authorizeExportFields("prompt", {
        isSelfExport: false,
        role: "admin",
        scopes: ["exports:read", EXPORT_FIELD_SCOPES.INTEGRITY],
      });
      expect(integrityAdminFields).toContain("contentHash");
    });

    it("denies restricted roles financial/audit fields unless explicitly scoped", () => {
      const auditorFields = authorizeExportFields("prompt", {
        isSelfExport: false,
        role: "auditor",
        scopes: ["exports:read"],
      });
      expect(auditorFields).not.toContain("price");
      expect(auditorFields).not.toContain("ownerWalletHash");

      expect(() =>
        authorizeExportFields(
          "prompt",
          { isSelfExport: false, role: "auditor", scopes: ["exports:read"] },
          ["title", "price"],
        ),
      ).toThrow(ExportFieldAuthError);

      const scopedAuditorFields = authorizeExportFields(
        "prompt",
        {
          isSelfExport: false,
          role: "auditor",
          scopes: ["exports:read", EXPORT_FIELD_SCOPES.FINANCIAL],
        },
        ["title", "price"],
      );
      expect(scopedAuditorFields).toEqual(["title", "price"]);
    });

    it("unconditionally rejects forbidden sensitive fields even for owners", () => {
      try {
        authorizeExportFields(
          "prompt",
          { isSelfExport: true, role: "owner", scopes: [EXPORT_FIELD_SCOPES.INTEGRITY] },
          ["title", "encryptedPrompt", "wrappedKey", "owner"],
        );
        expect.unreachable("should have thrown ExportFieldAuthError");
      } catch (err) {
        expect(err).toBeInstanceOf(ExportFieldAuthError);
        const e = err as ExportFieldAuthError;
        expect(e.code).toBe("FORBIDDEN_FIELD_REQUESTED");
        expect(e.status).toBe(403);
        expect(e.deniedFields).toEqual(["encryptedPrompt", "wrappedKey", "owner"]);
      }
    });

    it("rejects unknown fields and empty field arrays with HTTP 400", () => {
      expect(() =>
        authorizeExportFields("prompt", { isSelfExport: true }, ["title", "nonExistentCol"]),
      ).toThrowError(ExportFieldAuthError);

      expect(() =>
        authorizeExportFields("prompt", { isSelfExport: true }, []),
      ).toThrowError(ExportFieldAuthError);
    });

    it("projects minimal MongoDB select fields and strictly allow-listed records", () => {
      const selectStr = buildPromptMongooseSelect(["title", "ownerWalletHash"], false);
      expect(selectStr).toBe("title owner");
      expect(selectStr).not.toContain("contentHash");
      expect(selectStr).not.toContain("encryptedPrompt");

      const projected = projectAuthorizedExportRecord(
        { title: "Safe", ownerWalletHash: "hash_1", encryptedPrompt: "SECRET" },
        ["title", "ownerWalletHash"],
      );
      expect(projected).toEqual({ title: "Safe", ownerWalletHash: "hash_1" });
      expect(projected).not.toHaveProperty("encryptedPrompt");
    });

    it("fails closed on download when caller loses field scope after export creation", () => {
      const record = {
        userId: "owner_1",
        auditTrail: { performedBy: "admin_1" },
        metadata: { authorizedFields: ["_id", "title", "contentHash"] },
      };

      expect(
        mayDownloadExport(record, "admin_1", {
          scopes: ["exports:read", EXPORT_FIELD_SCOPES.INTEGRITY],
        }),
      ).toBe(true);

      // Admin's exports:fields:integrity scope was revoked before download.
      expect(
        mayDownloadExport(record, "admin_1", {
          scopes: ["exports:read"],
        }),
      ).toBe(false);

      expect(
        verifyDownloadFieldAuthorization(["title", "encryptedPrompt"], {
          isSelfExport: true,
        }),
      ).toBe(false);
    });
  });

  describe("service + HTTP route integration (normal, failure, retry, auth)", () => {
    it("streams only authorized fields from MongoDB and denies unauthorized field selection on POST /exports", async () => {
      const promptDoc = {
        _id: "p_1",
        onChainId: 1,
        title: "Alpha Prompt",
        category: "coding",
        isActive: true,
        price: 10,
        owner: "GOWNER_RAW_ADDRESS",
        contentHash: "sha256_integrity_digest",
        encryptedPrompt: "CIPHERTEXT_NEVER_EXPORT",
        lifecycleState: "active",
      };
      const selectSpy = vi.fn(() => ({
        sort: () => ({
          lean: () => ({
            cursor: () => ({
              async *[Symbol.asyncIterator]() {
                yield promptDoc;
              },
              close: vi.fn(),
            }),
          }),
        }),
      }));
      mocks.promptFind.mockReturnValue({ select: selectSpy });

      // Explicit field subset for scoped admin
      const projected = await collectExportRecords("owner_1", "prompt", false, undefined, {
        requestedFields: ["title", "contentHash"],
        scopes: ["exports:read", EXPORT_FIELD_SCOPES.INTEGRITY],
      });
      expect(selectSpy).toHaveBeenCalledWith("title contentHash");
      expect(projected).toEqual([
        { title: "Alpha Prompt", contentHash: "sha256_integrity_digest" },
      ]);

      // HTTP POST with forbidden/unauthorized field fails closed with 403 before starting transfer
      const denied = await jsonCall(server.baseUrl, "/exports", {
        method: "POST",
        headers: {
          "x-test-actor": "admin_1",
          "x-test-scopes": "exports:write",
        },
        body: JSON.stringify({
          userId: "owner_1",
          scope: "prompt",
          fields: ["title", "contentHash"],
        }),
      });
      expect(denied.status).toBe(403);
      expect(denied.body).toMatchObject({
        code: "FIELD_AUTHORIZATION_DENIED",
        deniedFields: ["contentHash"],
      });
      expect(mocks.beginTransfer).not.toHaveBeenCalled();

      // Retry path: caller narrows request to authorized fields and succeeds
      const createdRecord = {
        _id: "exp_retry_1",
        userId: "owner_1",
        scope: "prompt",
        status: "completed",
        generatedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        metadata: {
          schemaVersion: "1.0.0",
          recordCount: 1,
          authorizedFields: ["title", "category"],
        },
      };
      mocks.beginTransfer.mockResolvedValue({
        id: "exp_retry_1",
        step: async (_name: string, _ref: string, fn: () => Promise<unknown>) => fn(),
        check: async () => undefined,
        finish: async () => undefined,
      });
      mocks.findOneAndUpdate.mockResolvedValue({
        ...createdRecord,
        status: "pending",
      });
      mocks.findByIdAndUpdate.mockResolvedValue(createdRecord);

      const retried = await jsonCall(server.baseUrl, "/exports", {
        method: "POST",
        headers: {
          "x-test-actor": "admin_1",
          "x-test-scopes": "exports:write",
        },
        body: JSON.stringify({
          userId: "owner_1",
          scope: "prompt",
          fields: ["title", "category"],
        }),
      });
      expect(retried.status).toBe(202);
      expect(retried.body).toMatchObject({
        success: true,
        exportId: "exp_retry_1",
      });
    });

    it("enforces field-scope re-check on GET /exports/:id/download and blocks downgraded scopes", async () => {
      const promptDoc = {
        _id: "p_2",
        title: "Beta Prompt",
        contentHash: "digest_beta",
      };
      mocks.promptFind.mockReturnValue({
        select: () => ({
          sort: () => ({
            lean: () => ({
              cursor: () => ({
                async *[Symbol.asyncIterator]() {
                  yield promptDoc;
                },
                close: vi.fn(),
              }),
            }),
          }),
        }),
      });

      const expectedRecords = [{ title: "Beta Prompt", contentHash: "digest_beta" }];
      // Compute matching checksum via exportService behavior
      const { createHash } = await import("node:crypto");
      const hash = createHash("sha256");
      for (const r of expectedRecords) {
        hash.update(JSON.stringify(r, Object.keys(r).sort()));
        hash.update("\n");
      }
      const checksum = hash.digest("hex");
      expect(verifyExportChecksum(expectedRecords, checksum)).toBe(true);

      mocks.findById.mockResolvedValue({
        _id: "exp_2",
        userId: "owner_1",
        scope: "prompt",
        status: "completed",
        expiresAt: new Date(Date.now() + 60_000),
        integrityChecksum: checksum,
        metadata: { authorizedFields: ["title", "contentHash"] },
        auditTrail: { performedBy: "admin_1" },
      });

      // Downgraded admin (lost exports:fields:integrity) -> 403
      const blocked = await jsonCall(server.baseUrl, "/exports/exp_2/download", {
        headers: {
          "x-test-actor": "admin_1",
          "x-test-scopes": "exports:read",
        },
      });
      expect(blocked.status).toBe(403);

      // Authorized admin with exports:fields:integrity -> 200
      const allowed = await jsonCall(server.baseUrl, "/exports/exp_2/download", {
        headers: {
          "x-test-actor": "admin_1",
          "x-test-scopes": `exports:read,${EXPORT_FIELD_SCOPES.INTEGRITY}`,
        },
      });
      expect(allowed.status).toBe(200);
      expect(allowed.body).toEqual({
        records: expectedRecords,
        integrityChecksum: checksum,
      });
    });
  });
});
