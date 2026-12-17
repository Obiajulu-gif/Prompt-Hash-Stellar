/**
 * User-visible operation history HTTP routes (Issue #1409).
 *
 * GET /api/operation-history/:userId
 * GET /api/operation-history/:userId/:operationId
 *
 * Authentication & Authorization:
 *   - Accepts either a verified user wallet session token matching `:userId`
 *     OR a verified admin token carrying the `history:read` scope.
 *   - Always returns redacted user-safe records and never exposes internal
 *     events, deleted records, or secrets.
 */

import { Router, type Request, type Response, type NextFunction } from "express";
import { verifyAdminToken, type AdminTokenPayload } from "../services/adminToken";
import { walletSessionSecret, normalizeWallet } from "../middleware/walletSession";
import { verifyChallengeToken } from "../lib/auth/challenge.js";
import { globalSessionRevocationRegistry } from "../services/sessionRevocationService";
import { recordAuditEvent } from "../services/auditTrail";
import {
  HISTORY_READ_ADMIN_SCOPE,
  OperationHistoryError,
  UserOperationHistoryService,
  queryOperationHistoryWithRetry,
} from "../services/userOperationHistoryService";

export const operationHistoryRouter = Router();

interface HistoryAuthRequest extends Request {
  historyAuth?: {
    actor: string;
    isAdmin: boolean;
    scopes: string[];
  };
}

function getActiveAdminSecrets(): string[] {
  return [process.env.ADMIN_TOKEN_SECRET, process.env.ADMIN_TOKEN_SECRET_PREVIOUS].filter(
    (v): v is string => Boolean(v) && v.length >= 16,
  );
}

function authenticateHistoryCaller(
  req: HistoryAuthRequest,
  res: Response,
  next: NextFunction,
): void {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

  if (!token) {
    res.status(401).json({ error: "Unauthorized: bearer token required." });
    return;
  }

  // 1. Try verified admin token first (must carry history:read).
  const adminSecrets = getActiveAdminSecrets();
  if (adminSecrets.length > 0) {
    try {
      const payload: AdminTokenPayload = verifyAdminToken(adminSecrets, token, {
        audience: process.env.ADMIN_TOKEN_AUDIENCE || "prompt-hash-admin",
        requiredScope: HISTORY_READ_ADMIN_SCOPE,
      });
      req.historyAuth = {
        actor: payload.sub,
        isAdmin: true,
        scopes: [...(payload.scope ?? [])],
      };
      next();
      return;
    } catch {
      // Fall through to wallet session verification.
    }
  }

  // 2. Try verified wallet session token bound to the requested userId.
  const sessionSecret = walletSessionSecret();
  const targetWallet = normalizeWallet(req.params.userId);
  if (sessionSecret && targetWallet) {
    try {
      const payload = verifyChallengeToken(
        sessionSecret,
        token,
        targetWallet,
        "wallet-session",
        Date.now(),
        { action: "wallet_session" },
      );
      const revocation = globalSessionRevocationRegistry.isRevoked(
        targetWallet,
        payload.issuedAt,
        payload.nonce,
      );
      if (revocation.revoked) {
        res.status(401).json({
          error: revocation.message,
          code: revocation.code,
        });
        return;
      }
      req.historyAuth = {
        actor: targetWallet,
        isAdmin: false,
        scopes: [],
      };
      next();
      return;
    } catch {
      // Check if token is valid for a DIFFERENT wallet (caller identity header/fallback)
      // to distinguish 403 cross-user access vs 401 invalid token when possible.
      const claimedWallet = normalizeWallet(req.headers["x-wallet-address"]);
      if (claimedWallet && claimedWallet !== targetWallet) {
        try {
          const claimedPayload = verifyChallengeToken(
            sessionSecret,
            token,
            claimedWallet,
            "wallet-session",
            Date.now(),
            { action: "wallet_session" },
          );
          const revocation = globalSessionRevocationRegistry.isRevoked(
            claimedWallet,
            claimedPayload.issuedAt,
            claimedPayload.nonce,
          );
          if (!revocation.revoked) {
            res.status(403).json({
              error: "Unauthorized: Users can only view their own operation history.",
            });
            return;
          }
        } catch {
          // Invalid token altogether.
        }
      }
    }
  }

  res.status(401).json({ error: "Unauthorized: invalid or expired session token." });
}

operationHistoryRouter.get(
  "/:userId",
  authenticateHistoryCaller,
  async (req: HistoryAuthRequest, res: Response) => {
    const userId = String(req.params.userId ?? "");
    const page = req.query.page !== undefined ? Number(req.query.page) : 1;
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : 10;
    const eventType =
      typeof req.query.eventType === "string" && req.query.eventType.trim()
        ? req.query.eventType.trim()
        : undefined;
    const status =
      typeof req.query.status === "string" && req.query.status.trim()
        ? req.query.status.trim()
        : undefined;

    if (!Number.isFinite(page) || page < 1 || !Number.isFinite(limit) || limit < 1) {
      return res.status(400).json({ error: "page and limit must be positive numbers." });
    }

    try {
      const auth = req.historyAuth!;
      const result = await queryOperationHistoryWithRetry(async () =>
        UserOperationHistoryService.getUserOperationHistory({
          userId,
          callingUserId: auth.actor,
          callerScopes: auth.scopes,
          page,
          limit,
          eventType,
          status,
        }),
      );

      if (auth.isAdmin) {
        void recordAuditEvent({
          action: "admin_auth_success",
          result: "success",
          actor: auth.actor,
          target: userId,
          targetType: "user",
          reason: "operation_history_read",
        });
      }

      res.setHeader("Cache-Control", "no-store");
      return res.json({ success: true, ...result });
    } catch (err) {
      if (err instanceof OperationHistoryError) {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      return res.status(500).json({ error: "Failed to retrieve operation history." });
    }
  },
);

operationHistoryRouter.get(
  "/:userId/:operationId",
  authenticateHistoryCaller,
  async (req: HistoryAuthRequest, res: Response) => {
    const userId = String(req.params.userId ?? "");
    const operationId = String(req.params.operationId ?? "");

    try {
      const auth = req.historyAuth!;
      const record = await queryOperationHistoryWithRetry(async () =>
        UserOperationHistoryService.getUserOperationById({
          userId,
          callingUserId: auth.actor,
          callerScopes: auth.scopes,
          operationId,
        }),
      );

      if (!record) {
        return res.status(404).json({ error: "Operation record not found." });
      }

      res.setHeader("Cache-Control", "no-store");
      return res.json({ success: true, operation: record });
    } catch (err) {
      if (err instanceof OperationHistoryError) {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      return res.status(500).json({ error: "Failed to retrieve operation record." });
    }
  },
);
