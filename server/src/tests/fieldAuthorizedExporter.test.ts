import { describe, expect, it, beforeEach, vi } from "vitest";
import {
  FieldAuthorizedExporter,
  createCommonExporter,
  type FieldAuthorization,
  type ExportContext,
  type ExportRecord,
} from "../services/fieldAuthorizedExporter";

const mockContext = (overrides?: Partial<ExportContext>): ExportContext => ({
  userId: "user-123",
  userRoles: ["user"],
  userPermissions: ["basic:read"],
  requestId: "req-123",
  timestamp: Date.now(),
  ...overrides,
});

describe("FieldAuthorizedExporter (#1358)", () => {
  describe("field authorization", () => {
    let exporter: FieldAuthorizedExporter;

    beforeEach(() => {
      const authorizations: FieldAuthorization[] = [
        {
          fieldName: "publicField",
          sensitivity: "public",
        },
        {
          fieldName: "restrictedField",
          sensitivity: "restricted",
          maskPattern: "email",
          requiredRoles: ["admin"],
        },
        {
          fieldName: "encryptedField",
          sensitivity: "encrypted",
          encryptionAlgorithm: "AES-256",
          requiredPermissions: ["secret:read"],
        },
        {
          fieldName: "internalField",
          sensitivity: "internal",
          requiredRoles: ["admin"],
        },
      ];
      exporter = new FieldAuthorizedExporter(authorizations);
    });

    it("allows access to public fields for all users", () => {
      const context = mockContext({ userRoles: ["guest"] });
      const result = exporter.authorizeField(context, "publicField", "value");

      expect(result.authorized).toBe(true);
      expect(result.value).toBe("value");
      expect(result.masked).toBe(false);
    });

    it("masks restricted fields for unauthorized users", () => {
      const context = mockContext({ userRoles: ["user"] });
      const result = exporter.authorizeField(
        context,
        "restrictedField",
        "test@example.com"
      );

      expect(result.authorized).toBe(true);
      expect(result.masked).toBe(true);
      expect(result.value).toContain("***@example.com");
    });

    it("allows restricted field access with proper authorization", () => {
      const context = mockContext({ userRoles: ["admin"] });
      const result = exporter.authorizeField(
        context,
        "restrictedField",
        "test@example.com"
      );

      expect(result.authorized).toBe(true);
      expect(result.masked).toBe(false);
      expect(result.value).toBe("test@example.com");
    });

    it("encrypts encrypted fields", () => {
      const context = mockContext({
        userPermissions: ["secret:read"],
      });
      const result = exporter.authorizeField(
        context,
        "encryptedField",
        "secret-data"
      );

      expect(result.authorized).toBe(true);
      expect(result.encrypted).toBe(true);
      expect(typeof result.value).toBe("string");
      expect((result.value as string).startsWith("encrypted:")).toBe(true);
    });

    it("denies access to internal fields for non-admin users", () => {
      const context = mockContext({ userRoles: ["user"] });
      const result = exporter.authorizeField(context, "internalField", "data");

      expect(result.authorized).toBe(false);
      expect(result.reason).toBeDefined();
    });

    it("allows internal field access with admin role", () => {
      const context = mockContext({ userRoles: ["admin"] });
      const result = exporter.authorizeField(context, "internalField", "data");

      expect(result.authorized).toBe(true);
      expect(result.value).toBe("data");
    });

    it("handles unknown fields with public access by default", () => {
      const context = mockContext();
      const result = exporter.authorizeField(context, "unknownField", "value");

      expect(result.authorized).toBe(true);
      expect(result.value).toBe("value");
    });

    it("checks multiple role requirements", () => {
      const exporter2 = new FieldAuthorizedExporter([
        {
          fieldName: "multiRoleField",
          sensitivity: "restricted",
          requiredRoles: ["admin", "data-admin"],
        },
      ]);

      const contextMissingRole = mockContext({
        userRoles: ["admin"],
      });
      const resultMissing = exporter2.authorizeField(
        contextMissingRole,
        "multiRoleField",
        "data"
      );

      expect(resultMissing.authorized).toBe(false);

      const contextWithRoles = mockContext({
        userRoles: ["admin", "data-admin"],
      });
      const resultWith = exporter2.authorizeField(
        contextWithRoles,
        "multiRoleField",
        "data"
      );

      expect(resultWith.authorized).toBe(true);
    });

    it("checks permission requirements", () => {
      const context = mockContext({
        userPermissions: ["other:read"],
      });
      const result = exporter.authorizeField(
        context,
        "encryptedField",
        "data"
      );

      expect(result.authorized).toBe(false);
    });
  });

  describe("record export", () => {
    let exporter: FieldAuthorizedExporter;

    beforeEach(() => {
      exporter = new FieldAuthorizedExporter([
        { fieldName: "id", sensitivity: "public" },
        { fieldName: "name", sensitivity: "public" },
        {
          fieldName: "email",
          sensitivity: "restricted",
          maskPattern: "email",
          requiredRoles: ["admin"],
        },
        {
          fieldName: "salary",
          sensitivity: "encrypted",
          requiredRoles: ["admin"],
        },
      ]);
    });

    it("exports record with field authorization", async () => {
      const record: ExportRecord = {
        id: "123",
        name: "John Doe",
        email: "john@example.com",
        salary: 100000,
      };

      const result = await exporter.exportRecord(
        record,
        mockContext({ userRoles: ["user"] })
      );

      expect(result.recordId).toBe("123");
      expect(result.success).toBe(false);
      expect(result.deniedFields.length).toBeGreaterThan(0);
      expect(
        result.fields.find((f) => f.fieldName === "name")?.authorized
      ).toBe(true);
    });

    it("allows full export with admin permissions", async () => {
      const record: ExportRecord = {
        id: "123",
        name: "John Doe",
        email: "john@example.com",
        salary: 100000,
      };

      const result = await exporter.exportRecord(
        record,
        mockContext({ userRoles: ["admin"] })
      );

      expect(result.success).toBe(true);
      expect(result.deniedFields).toHaveLength(0);
      expect(result.fields.every((f) => f.authorized)).toBe(true);
    });

    it("creates filtered export with only authorized fields", async () => {
      const record: ExportRecord = {
        id: "123",
        name: "John Doe",
        email: "john@example.com",
        salary: 100000,
      };

      const exportResult = await exporter.exportRecord(
        record,
        mockContext({ userRoles: ["user"] })
      );

      const filtered = exporter.createFilteredExport(exportResult);

      expect(filtered.id).toBe("123");
      expect(filtered.name).toBe("John Doe");
      expect(filtered.email).toBeUndefined();
      expect(filtered.salary).toBeUndefined();
    });

    it("batch exports multiple records", async () => {
      const records: ExportRecord[] = [
        {
          id: "1",
          name: "User 1",
          email: "user1@example.com",
          salary: 50000,
        },
        {
          id: "2",
          name: "User 2",
          email: "user2@example.com",
          salary: 60000,
        },
      ];

      const results = await exporter.exportRecords(
        records,
        mockContext({ userRoles: ["user"] })
      );

      expect(results).toHaveLength(2);
      expect(results.every((r) => r.recordId)).toBe(true);
    });
  });

  describe("field access checking", () => {
    let exporter: FieldAuthorizedExporter;

    beforeEach(() => {
      exporter = new FieldAuthorizedExporter([
        { fieldName: "public", sensitivity: "public" },
        {
          fieldName: "admin_only",
          sensitivity: "internal",
          requiredRoles: ["admin"],
        },
      ]);
    });

    it("checks field access without exporting data", () => {
      const context = mockContext({ userRoles: ["user"] });
      const access = exporter.checkFieldAccess(context, [
        "public",
        "admin_only",
      ]);

      expect(access.get("public")).toBe(true);
      expect(access.get("admin_only")).toBe(false);
    });

    it("returns authorization summary for field", () => {
      const summary = exporter.getFieldAuthorizationSummary("public");

      expect(summary).toBeDefined();
      expect(summary?.fieldName).toBe("public");
      expect(summary?.sensitivity).toBe("public");
    });

    it("lists all field authorizations", () => {
      const auths = exporter.listFieldAuthorizations();

      expect(auths.length).toBe(2);
      expect(auths.map((a) => a.fieldName)).toContain("public");
      expect(auths.map((a) => a.fieldName)).toContain("admin_only");
    });
  });

  describe("field masking patterns", () => {
    let exporter: FieldAuthorizedExporter;

    beforeEach(() => {
      exporter = new FieldAuthorizedExporter([
        {
          fieldName: "emailField",
          sensitivity: "restricted",
          maskPattern: "email",
        },
        {
          fieldName: "phoneField",
          sensitivity: "restricted",
          maskPattern: "phone",
        },
        {
          fieldName: "hashField",
          sensitivity: "restricted",
          maskPattern: "hash",
        },
      ]);
    });

    it("masks email addresses", () => {
      const context = mockContext();
      const result = exporter.authorizeField(
        context,
        "emailField",
        "user@example.com"
      );

      expect(result.masked).toBe(true);
      expect(result.value).toBe("us***@example.com");
    });

    it("masks phone numbers", () => {
      const context = mockContext();
      const result = exporter.authorizeField(
        context,
        "phoneField",
        "1234567890"
      );

      expect(result.masked).toBe(true);
      expect((result.value as string).endsWith("7890")).toBe(true);
    });

    it("masks hash values", () => {
      const context = mockContext();
      const longHash = "abcdefghijklmnopqrstuvwxyz";
      const result = exporter.authorizeField(
        context,
        "hashField",
        longHash
      );

      expect(result.masked).toBe(true);
      expect((result.value as string).startsWith("abcdefgh")).toBe(true);
    });

    it("masks non-string values as generic masked", () => {
      const context = mockContext();
      const result = exporter.authorizeField(
        context,
        "hashField",
        12345
      );

      expect(result.masked).toBe(true);
      expect(result.value).toBe("***MASKED***");
    });
  });

  describe("common exporters", () => {
    it("creates user exporter with email masking", async () => {
      const exporter = createCommonExporter("user");
      const record: ExportRecord = {
        id: "u1",
        email: "user@example.com",
        createdAt: "2024-01-01",
      };

      const result = await exporter.exportRecord(
        record,
        mockContext({ userRoles: ["user"] })
      );

      const emailField = result.fields.find((f) => f.fieldName === "email");
      expect(emailField?.masked).toBe(true);
    });

    it("creates prompt exporter with encrypted content", async () => {
      const exporter = createCommonExporter("prompt");
      const record: ExportRecord = {
        id: "p1",
        title: "My Prompt",
        content: "Secret content",
        createdAt: "2024-01-01",
      };

      const result = await exporter.exportRecord(
        record,
        mockContext({ userPermissions: ["prompt:read"] })
      );

      const contentField = result.fields.find(
        (f) => f.fieldName === "content"
      );
      expect(contentField?.encrypted).toBe(true);
    });

    it("creates transaction exporter with restricted amounts", async () => {
      const exporter = createCommonExporter("transaction");
      const record: ExportRecord = {
        id: "t1",
        amount: 1000,
        createdAt: "2024-01-01",
      };

      const userResult = await exporter.exportRecord(
        record,
        mockContext({ userRoles: ["user"] })
      );

      const amountField = userResult.fields.find((f) => f.fieldName === "amount");
      expect(amountField?.authorized).toBe(false);

      const adminResult = await exporter.exportRecord(
        record,
        mockContext({ userRoles: ["owner"] })
      );

      const adminAmountField = adminResult.fields.find(
        (f) => f.fieldName === "amount"
      );
      expect(adminAmountField?.authorized).toBe(true);
    });
  });

  describe("audit logging", () => {
    it("logs field access for audit trail", () => {
      const exporter = new FieldAuthorizedExporter([
        { fieldName: "auditField", sensitivity: "public" },
      ]);

      const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

      const context = mockContext();
      const result = exporter.authorizeField(
        context,
        "auditField",
        "value"
      );

      exporter.auditFieldAccess(context, "auditField", "value", result);

      expect(infoSpy).toHaveBeenCalled();
      const callArgs = infoSpy.mock.calls[0][1];
      expect(typeof callArgs).toBe("string");
      expect(callArgs).toContain("auditField");

      infoSpy.mockRestore();
    });
  });

  describe("encryption handling", () => {
    it("encrypts field values with specified algorithm", () => {
      const exporter = new FieldAuthorizedExporter([
        {
          fieldName: "secret",
          sensitivity: "encrypted",
          encryptionAlgorithm: "AES-256",
        },
      ]);

      const context = mockContext();
      const result = exporter.authorizeField(context, "secret", "data");

      expect(result.encrypted).toBe(true);
      expect((result.value as string).includes("AES-256")).toBe(true);
    });

    it("uses default encryption when algorithm not specified", () => {
      const exporter = new FieldAuthorizedExporter([
        {
          fieldName: "secret",
          sensitivity: "encrypted",
        },
      ]);

      const context = mockContext();
      const result = exporter.authorizeField(context, "secret", "data");

      expect(result.encrypted).toBe(true);
      expect((result.value as string).includes("AES-256")).toBe(true);
    });
  });

  describe("registration and configuration", () => {
    it("registers new field authorization at runtime", () => {
      const exporter = new FieldAuthorizedExporter();

      exporter.registerFieldAuthorization({
        fieldName: "dynamic",
        sensitivity: "public",
      });

      const summary = exporter.getFieldAuthorizationSummary("dynamic");
      expect(summary?.fieldName).toBe("dynamic");
    });

    it("overwrites existing field authorization", () => {
      const exporter = new FieldAuthorizedExporter([
        {
          fieldName: "field1",
          sensitivity: "public",
        },
      ]);

      exporter.registerFieldAuthorization({
        fieldName: "field1",
        sensitivity: "encrypted",
      });

      const summary = exporter.getFieldAuthorizationSummary("field1");
      expect(summary?.sensitivity).toBe("encrypted");
    });
  });
});
