import { describe, it, expect, vi } from "vitest";
import {
  EXPORT_SCOPES_PERMISSION,
  PermissionAwareExportError,
  PermissionAwareExportService,
  REDACTED_MARKER,
  deterministicPseudonym,
  verifyPermissionAwareExport,
  type ExportCallerPrincipal,
} from "../services/permissionAwareExport";

const SAMPLE_RECORDS = [
  {
    promptId: "prompt-101",
    title: "Stellar Smart Contract Audit Template",
    category: "security",
    ownerWallet: "GOWNER_WALLET_ABC123",
    buyerWallet: "GBUYER_WALLET_XYZ789",
    email: "creator@prompthash.dev",
    clientIp: "198.51.100.42",
    payoutAmountStroops: 25_000_000,
    platformFeeStroops: 1_250_000,
    contentHash: "sha256_integrity_digest_101",
    internalNotes: "Flagged for featured carousel",
    encryptedPrompt: "SUPER_SECRET_CIPHERTEXT_DO_NOT_LEAK",
    apiSecret: "sk_live_secret_999",
    nested: {
      privateKey: "S_SECRET_STELLAR_KEY",
      buyerWallet: "GBUYER_WALLET_XYZ789",
    },
  },
];

const ownerCaller: ExportCallerPrincipal = {
  actorId: "GOWNER_WALLET_ABC123",
  role: "owner",
  scopes: [EXPORT_SCOPES_PERMISSION.READ, EXPORT_SCOPES_PERMISSION.WRITE],
};

const supportCaller: ExportCallerPrincipal = {
  actorId: "support-agent-1",
  role: "support_readonly",
  scopes: [EXPORT_SCOPES_PERMISSION.READ],
};

const complianceCaller: ExportCallerPrincipal = {
  actorId: "auditor-1",
  role: "compliance_auditor",
  scopes: [EXPORT_SCOPES_PERMISSION.READ, EXPORT_SCOPES_PERMISSION.FINANCIAL],
};

const adminFullCaller: ExportCallerPrincipal = {
  actorId: "admin-root-1",
  role: "admin",
  scopes: [
    EXPORT_SCOPES_PERMISSION.READ,
    EXPORT_SCOPES_PERMISSION.WRITE,
    EXPORT_SCOPES_PERMISSION.PII,
    EXPORT_SCOPES_PERMISSION.FINANCIAL,
    EXPORT_SCOPES_PERMISSION.FULL,
  ],
};

const externalCaller: ExportCallerPrincipal = {
  actorId: "partner-analytics-1",
  role: "external_partner",
  scopes: [EXPORT_SCOPES_PERMISSION.READ],
};

describe("Permission-Aware Export with Field Redaction (Issue #1117)", () => {
  describe("normal paths & field redaction profiles", () => {
    it("exports owner_full with owner fields intact while stripping all defense-in-depth secrets", async () => {
      const svc = new PermissionAwareExportService();
      const { artifact, replayed } = await svc.executeExport({
        idempotencyKey: "exp-owner-1",
        targetUserId: "GOWNER_WALLET_ABC123",
        caller: ownerCaller,
        profile: "owner_full",
        records: SAMPLE_RECORDS,
      });

      expect(replayed).toBe(false);
      expect(verifyPermissionAwareExport(artifact)).toBe(true);
      expect(artifact.records[0].ownerWallet).toBe("GOWNER_WALLET_ABC123");
      expect(artifact.records[0].payoutAmountStroops).toBe(25_000_000);
      expect(artifact.records[0].contentHash).toBe("sha256_integrity_digest_101");

      // Secrets are NEVER exported, even for owner_full
      expect(artifact.records[0]).not.toHaveProperty("encryptedPrompt");
      expect(artifact.records[0]).not.toHaveProperty("apiSecret");
      expect(
        (artifact.records[0].nested as Record<string, unknown>),
      ).not.toHaveProperty("privateKey");
      expect(artifact.manifest.droppedSecretFields).toEqual([
        "apiSecret",
        "encryptedPrompt",
        "privateKey",
      ]);
    });

    it("pseudonymizes PII deterministically and redacts financial + integrity fields for support_readonly", async () => {
      const svc = new PermissionAwareExportService();
      const { artifact } = await svc.executeExport({
        idempotencyKey: "exp-support-1",
        targetUserId: "GOWNER_WALLET_ABC123",
        caller: supportCaller,
        profile: "support_redacted",
        records: SAMPLE_RECORDS,
      });

      const rec = artifact.records[0];
      const expectedBuyerPseudo = deterministicPseudonym(
        "buyerWallet",
        "GBUYER_WALLET_XYZ789",
      );
      expect(rec.buyerWallet).toBe(expectedBuyerPseudo);
      expect((rec.nested as Record<string, unknown>).buyerWallet).toBe(
        expectedBuyerPseudo,
      );
      expect(rec.email).toBe(
        deterministicPseudonym("email", "creator@prompthash.dev"),
      );
      expect(rec.payoutAmountStroops).toBe(REDACTED_MARKER);
      expect(rec.contentHash).toBe(REDACTED_MARKER);
      expect(JSON.stringify(artifact.records)).not.toMatch(
        /GOWNER_WALLET_ABC123|GBUYER_WALLET_XYZ789|creator@prompthash\.dev|SUPER_SECRET_CIPHERTEXT/,
      );
    });

    it("preserves financial fields while pseudonymizing PII for compliance_auditor", async () => {
      const svc = new PermissionAwareExportService();
      const { artifact } = await svc.executeExport({
        idempotencyKey: "exp-compliance-1",
        targetUserId: "GOWNER_WALLET_ABC123",
        caller: complianceCaller,
        profile: "compliance_pseudonymized",
        records: SAMPLE_RECORDS,
      });

      const rec = artifact.records[0];
      expect(rec.payoutAmountStroops).toBe(25_000_000);
      expect(rec.platformFeeStroops).toBe(1_250_000);
      expect(rec.ownerWallet).toMatch(/^pseud_[0-9a-f]{16}$/);
      expect(rec.contentHash).toBe(REDACTED_MARKER);
      expect(verifyPermissionAwareExport(artifact)).toBe(true);
    });

    it("redacts PII, financial, and integrity fields for external_partner minimal exports", async () => {
      const svc = new PermissionAwareExportService();
      const { artifact } = await svc.executeExport({
        idempotencyKey: "exp-external-1",
        targetUserId: "GOWNER_WALLET_ABC123",
        caller: externalCaller,
        profile: "external_minimal",
        records: SAMPLE_RECORDS,
      });

      const rec = artifact.records[0];
      expect(rec.title).toBe("Stellar Smart Contract Audit Template");
      expect(rec.ownerWallet).toBe(REDACTED_MARKER);
      expect(rec.buyerWallet).toBe(REDACTED_MARKER);
      expect(rec.payoutAmountStroops).toBe(REDACTED_MARKER);
      expect(rec.contentHash).toBe(REDACTED_MARKER);
    });

    it("detects tampering via verifyPermissionAwareExport", async () => {
      const svc = new PermissionAwareExportService();
      const { artifact } = await svc.executeExport({
        idempotencyKey: "exp-tamper-1",
        targetUserId: "GOWNER_WALLET_ABC123",
        caller: adminFullCaller,
        profile: "admin_full",
        records: SAMPLE_RECORDS,
      });

      expect(verifyPermissionAwareExport(artifact)).toBe(true);
      artifact.records[0].title = "Tampered Title";
      expect(verifyPermissionAwareExport(artifact)).toBe(false);
    });
  });

  describe("authorization paths (never silently downgrades)", () => {
    it("denies owner attempting to export another user's records", async () => {
      const svc = new PermissionAwareExportService();
      await expect(
        svc.executeExport({
          idempotencyKey: "exp-cross-owner",
          targetUserId: "GOTHER_USER_999",
          caller: ownerCaller,
          profile: "owner_full",
          records: SAMPLE_RECORDS,
        }),
      ).rejects.toMatchObject({
        code: "EXPORT_UNAUTHORIZED",
        status: 403,
      });
    });

    it("refuses external_partner requesting support_redacted instead of silently downgrading", async () => {
      const svc = new PermissionAwareExportService();
      await expect(
        svc.executeExport({
          idempotencyKey: "exp-ext-escalate",
          targetUserId: "GOWNER_WALLET_ABC123",
          caller: externalCaller,
          profile: "support_redacted",
          records: SAMPLE_RECORDS,
        }),
      ).rejects.toMatchObject({
        code: "EXPORT_PROFILE_FORBIDDEN",
        status: 403,
      });
    });

    it("refuses admin requesting admin_full without exports:pii and exports:financial scopes", async () => {
      const svc = new PermissionAwareExportService();
      const limitedAdmin: ExportCallerPrincipal = {
        actorId: "admin-limited",
        role: "admin",
        scopes: [EXPORT_SCOPES_PERMISSION.READ, EXPORT_SCOPES_PERMISSION.FULL],
      };

      await expect(
        svc.executeExport({
          idempotencyKey: "exp-admin-missing-scopes",
          targetUserId: "GOWNER_WALLET_ABC123",
          caller: limitedAdmin,
          profile: "admin_full",
          records: SAMPLE_RECORDS,
        }),
      ).rejects.toMatchObject({
        code: "EXPORT_PROFILE_FORBIDDEN",
        status: 403,
      });
    });

    it("refuses compliance_auditor without exports:financial scope", async () => {
      const svc = new PermissionAwareExportService();
      const noFinAuditor: ExportCallerPrincipal = {
        actorId: "auditor-readonly",
        role: "compliance_auditor",
        scopes: [EXPORT_SCOPES_PERMISSION.READ],
      };

      await expect(
        svc.executeExport({
          idempotencyKey: "exp-auditor-no-fin",
          targetUserId: "GOWNER_WALLET_ABC123",
          caller: noFinAuditor,
          profile: "compliance_pseudonymized",
          records: SAMPLE_RECORDS,
        }),
      ).rejects.toThrowError(PermissionAwareExportError);
    });
  });

  describe("failure, rollback, and idempotent retry paths", () => {
    it("rolls back partial artifact on persistence failure and succeeds cleanly on retry", async () => {
      const svc = new PermissionAwareExportService();
      const rollbackArtifact = vi.fn();
      const persistArtifact = vi
        .fn()
        .mockRejectedValueOnce(new Error("Object store write timeout"))
        .mockResolvedValueOnce(undefined);

      await expect(
        svc.executeExport({
          idempotencyKey: "exp-retry-1",
          targetUserId: "GOWNER_WALLET_ABC123",
          caller: supportCaller,
          profile: "support_redacted",
          records: SAMPLE_RECORDS,
          persistArtifact,
          rollbackArtifact,
        }),
      ).rejects.toMatchObject({
        code: "EXPORT_PERSISTENCE_FAILED",
        status: 503,
      });

      expect(rollbackArtifact).toHaveBeenCalledTimes(1);
      expect(
        svc.hasFailedAttempt(
          supportCaller.actorId,
          "GOWNER_WALLET_ABC123",
          "support_redacted",
          "exp-retry-1",
        ),
      ).toBe(true);

      // Retry with same idempotencyKey succeeds
      const firstSuccess = await svc.executeExport({
        idempotencyKey: "exp-retry-1",
        targetUserId: "GOWNER_WALLET_ABC123",
        caller: supportCaller,
        profile: "support_redacted",
        records: SAMPLE_RECORDS,
        persistArtifact,
        rollbackArtifact,
      });
      expect(firstSuccess.replayed).toBe(false);
      expect(verifyPermissionAwareExport(firstSuccess.artifact)).toBe(true);

      // Subsequent retry replays completed artifact without calling persistArtifact again
      const replay = await svc.executeExport({
        idempotencyKey: "exp-retry-1",
        targetUserId: "GOWNER_WALLET_ABC123",
        caller: supportCaller,
        profile: "support_redacted",
        records: SAMPLE_RECORDS,
        persistArtifact,
        rollbackArtifact,
      });
      expect(replay.replayed).toBe(true);
      expect(replay.artifact.integrityChecksum).toBe(
        firstSuccess.artifact.integrityChecksum,
      );
      expect(persistArtifact).toHaveBeenCalledTimes(2);
    });
  });
});
