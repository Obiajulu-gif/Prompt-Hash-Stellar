/**
 * Privacy-Safe Field-Authorized Exports (#1358)
 *
 * Provides controlled, fine-grained access to record exports based on:
 * - Field-level authorization rules
 * - User permissions and roles
 * - Data sensitivity classifications
 * - Encryption and masking policies
 */

export type FieldSensitivity = "public" | "internal" | "restricted" | "encrypted";

export interface FieldAuthorization {
  fieldName: string;
  sensitivity: FieldSensitivity;
  requiredRoles?: string[];
  requiredPermissions?: string[];
  maskPattern?: string;
  encryptionAlgorithm?: string;
}

export interface ExportRecord {
  id: string;
  [key: string]: unknown;
}

export interface ExportContext {
  userId: string;
  userRoles: string[];
  userPermissions: string[];
  requestId: string;
  timestamp: number;
}

export interface FieldAuthorizationResult {
  fieldName: string;
  authorized: boolean;
  value?: unknown;
  masked?: boolean;
  encrypted?: boolean;
  reason?: string;
}

export interface ExportResult {
  recordId: string;
  timestamp: number;
  requestId: string;
  fields: FieldAuthorizationResult[];
  success: boolean;
  deniedFields: string[];
}

export class FieldAuthorizedExporter {
  private fieldAuthorizationMap: Map<string, FieldAuthorization>;

  constructor(fieldAuthorizations: FieldAuthorization[] = []) {
    this.fieldAuthorizationMap = new Map(
      fieldAuthorizations.map((auth) => [auth.fieldName, auth])
    );
  }

  /**
   * Register field authorization rules
   */
  registerFieldAuthorization(authorization: FieldAuthorization): void {
    this.fieldAuthorizationMap.set(authorization.fieldName, authorization);
  }

  /**
   * Check if user has required roles
   */
  private hasRequiredRoles(context: ExportContext, roles?: string[]): boolean {
    if (!roles || roles.length === 0) return true;
    return roles.every((role) => context.userRoles.includes(role));
  }

  /**
   * Check if user has required permissions
   */
  private hasRequiredPermissions(
    context: ExportContext,
    permissions?: string[]
  ): boolean {
    if (!permissions || permissions.length === 0) return true;
    return permissions.every((perm) => context.userPermissions.includes(perm));
  }

  /**
   * Determine if a field can be accessed
   */
  private canAccessField(
    context: ExportContext,
    fieldAuth: FieldAuthorization
  ): boolean {
    const hasRoles = this.hasRequiredRoles(context, fieldAuth.requiredRoles);
    const hasPermissions = this.hasRequiredPermissions(
      context,
      fieldAuth.requiredPermissions
    );
    return hasRoles && hasPermissions;
  }

  /**
   * Mask sensitive field value
   */
  private maskValue(value: unknown, pattern?: string): unknown {
    if (!pattern) {
      return "***MASKED***";
    }

    if (typeof value === "string") {
      if (pattern === "email") {
        const [local, domain] = value.split("@");
        return `${local.substring(0, 2)}***@${domain}`;
      }
      if (pattern === "phone") {
        return `***${value.substring(value.length - 4)}`;
      }
      if (pattern === "hash") {
        return value.substring(0, 8) + "...";
      }
    }

    return "***MASKED***";
  }

  /**
   * Simulate encryption of field value
   */
  private encryptValue(value: unknown, algorithm?: string): string {
    const valueStr = JSON.stringify(value);
    const encrypted = Buffer.from(valueStr).toString("base64");
    return `encrypted:${algorithm || "AES-256"}:${encrypted}`;
  }

  /**
   * Authorize and process a single field for export
   */
  authorizeField(
    context: ExportContext,
    fieldName: string,
    value: unknown
  ): FieldAuthorizationResult {
    const fieldAuth = this.fieldAuthorizationMap.get(fieldName);

    if (!fieldAuth) {
      return {
        fieldName,
        authorized: true,
        value,
        masked: false,
        encrypted: false,
      };
    }

    const authorized = this.canAccessField(context, fieldAuth);

    if (!authorized) {
      return {
        fieldName,
        authorized: false,
        reason: `Insufficient permissions for field: ${fieldName}`,
      };
    }

    if (fieldAuth.sensitivity === "public") {
      return {
        fieldName,
        authorized: true,
        value,
        masked: false,
        encrypted: false,
      };
    }

    if (fieldAuth.sensitivity === "encrypted") {
      return {
        fieldName,
        authorized: true,
        value: this.encryptValue(value, fieldAuth.encryptionAlgorithm),
        masked: false,
        encrypted: true,
      };
    }

    if (fieldAuth.sensitivity === "restricted") {
      return {
        fieldName,
        authorized: true,
        value: this.maskValue(value, fieldAuth.maskPattern),
        masked: true,
        encrypted: false,
      };
    }

    return {
      fieldName,
      authorized: true,
      value: this.maskValue(value, fieldAuth.maskPattern),
      masked: true,
      encrypted: false,
    };
  }

  /**
   * Export a record with field-level authorization
   */
  async exportRecord(
    record: ExportRecord,
    context: ExportContext
  ): Promise<ExportResult> {
    const fields: FieldAuthorizationResult[] = [];
    const deniedFields: string[] = [];

    for (const [fieldName, value] of Object.entries(record)) {
      const result = this.authorizeField(context, fieldName, value);
      fields.push(result);

      if (!result.authorized) {
        deniedFields.push(fieldName);
      }
    }

    return {
      recordId: record.id,
      timestamp: context.timestamp,
      requestId: context.requestId,
      fields,
      success: deniedFields.length === 0,
      deniedFields,
    };
  }

  /**
   * Batch export multiple records
   */
  async exportRecords(
    records: ExportRecord[],
    context: ExportContext
  ): Promise<ExportResult[]> {
    return Promise.all(
      records.map((record) => this.exportRecord(record, context))
    );
  }

  /**
   * Create filtered export with only authorized fields
   */
  createFilteredExport(exportResult: ExportResult): Record<string, unknown> {
    const filtered: Record<string, unknown> = {
      recordId: exportResult.recordId,
      timestamp: exportResult.timestamp,
    };

    for (const field of exportResult.fields) {
      if (field.authorized && field.value !== undefined) {
        filtered[field.fieldName] = field.value;
      }
    }

    return filtered;
  }

  /**
   * Check authorization without exporting data
   */
  checkFieldAccess(
    context: ExportContext,
    fieldNames: string[]
  ): Map<string, boolean> {
    const access = new Map<string, boolean>();

    for (const fieldName of fieldNames) {
      const fieldAuth = this.fieldAuthorizationMap.get(fieldName);
      if (!fieldAuth) {
        access.set(fieldName, true);
      } else {
        access.set(fieldName, this.canAccessField(context, fieldAuth));
      }
    }

    return access;
  }

  /**
   * Audit field access attempts
   */
  auditFieldAccess(
    context: ExportContext,
    fieldName: string,
    value: unknown,
    result: FieldAuthorizationResult
  ): void {
    const audit = {
      timestamp: new Date().toISOString(),
      userId: context.userId,
      requestId: context.requestId,
      fieldName,
      authorized: result.authorized,
      sensitivity: this.fieldAuthorizationMap.get(fieldName)?.sensitivity,
      masked: result.masked,
      encrypted: result.encrypted,
    };

    console.info("[AUDIT] Field access:", JSON.stringify(audit));
  }

  /**
   * Get authorization summary for a field
   */
  getFieldAuthorizationSummary(fieldName: string): FieldAuthorization | undefined {
    return this.fieldAuthorizationMap.get(fieldName);
  }

  /**
   * List all registered field authorizations
   */
  listFieldAuthorizations(): FieldAuthorization[] {
    return Array.from(this.fieldAuthorizationMap.values());
  }
}

/**
 * Pre-configured exporters for common data types
 */
export const createCommonExporter = (type: "user" | "prompt" | "transaction") => {
  const baseAuthorizations: FieldAuthorization[] = [
    {
      fieldName: "id",
      sensitivity: "public",
    },
    {
      fieldName: "createdAt",
      sensitivity: "public",
    },
    {
      fieldName: "updatedAt",
      sensitivity: "public",
    },
  ];

  const userAuthorizations: FieldAuthorization[] = [
    ...baseAuthorizations,
    {
      fieldName: "email",
      sensitivity: "restricted",
      maskPattern: "email",
      requiredPermissions: ["user:read:email"],
    },
    {
      fieldName: "walletAddress",
      sensitivity: "internal",
      requiredRoles: ["admin", "support"],
    },
    {
      fieldName: "lastLoginAt",
      sensitivity: "internal",
      requiredRoles: ["admin"],
    },
  ];

  const promptAuthorizations: FieldAuthorization[] = [
    ...baseAuthorizations,
    {
      fieldName: "title",
      sensitivity: "public",
    },
    {
      fieldName: "content",
      sensitivity: "encrypted",
      encryptionAlgorithm: "AES-256",
      requiredPermissions: ["prompt:read"],
    },
    {
      fieldName: "creatorWallet",
      sensitivity: "restricted",
      maskPattern: "hash",
      requiredPermissions: ["prompt:read:creator"],
    },
  ];

  const transactionAuthorizations: FieldAuthorization[] = [
    ...baseAuthorizations,
    {
      fieldName: "amount",
      sensitivity: "restricted",
      requiredRoles: ["owner", "admin"],
    },
    {
      fieldName: "recipientWallet",
      sensitivity: "restricted",
      maskPattern: "hash",
      requiredPermissions: ["transaction:read:recipients"],
    },
    {
      fieldName: "metadata",
      sensitivity: "encrypted",
      encryptionAlgorithm: "AES-256",
    },
  ];

  const configs = {
    user: userAuthorizations,
    prompt: promptAuthorizations,
    transaction: transactionAuthorizations,
  };

  return new FieldAuthorizedExporter(configs[type]);
};
