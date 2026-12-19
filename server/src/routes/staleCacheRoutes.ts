import express from "express";
import { detectStaleCache, buildPromptSourceVersions } from "../services/staleCacheService";
import {
 feat/bilal-1356-1357-1359-1360
  DEFAULT_MAX_INVALIDATION_KEYS,
  MAX_INVALIDATION_KEYS_CAP,
  invalidateCacheBounded,
} from "../services/cacheService";
import { requireAdminScope } from "../middleware/adminAuth";

  reconcileSourceAndCache,
  CacheReconciliationError,
  CACHE_RECONCILE_WRITE_SCOPE,
  type SourceStateSnapshot,
} from "../services/cacheReconciliationService";
import { requireAdminScope, type AdminRequest } from "../middleware/adminAuth";
 main

export const staleCacheRouter = express.Router();

/**
 * Fixed allow-list of cache key families that the admin detection endpoint may
 * inspect. Any other query key is ignored instead of being used as an object
 * property name.
 */
const ALLOWED_STALE_CACHE_KEY_PREFIXES = [
  "prompts:detail:",
  "prompts:metadata:",
  "prompts:list:",
  "prompts:all:",
  "prompts:categories",
  "prompts:featured:",
  "search:suggestions:",
  "search:signals:",
  "entitlement:",
] as const;

function isAllowedStaleCacheKey(key: string): boolean {
  return ALLOWED_STALE_CACHE_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function isAllowedInvalidationPattern(pattern: string): boolean {
  if (!pattern || pattern === "*") return false;
  return ALLOWED_STALE_CACHE_KEY_PREFIXES.some((prefix) => pattern.startsWith(prefix));
}

/**
 * GET /api/stale-cache/detect
 * Detect stale cache entries for provided source versions.
 * Query format: ?key=prompts:detail:abc&version=123&key=prompts:metadata:abc&version=123
 */
staleCacheRouter.get(
  "/detect",
  requireAdminScope("health:read"),
  async (req, res) => {
    try {
      const keys = req.query.key;
      const versions = req.query.version;

      const keyList = Array.isArray(keys) ? keys : keys ? [String(keys)] : [];
      const versionList = Array.isArray(versions) ? versions : versions ? [String(versions)] : [];

      // Null-prototype map: even an overlooked key cannot reach Object.prototype.
      const sourceVersions = Object.create(null) as Record<string, string | number>;
      for (let i = 0; i < keyList.length; i++) {
        const key = String(keyList[i]);
        if (!isAllowedStaleCacheKey(key)) continue;
        sourceVersions[key] = String(versionList[i] ?? "1");
      }

      const report = await detectStaleCache(sourceVersions);
      res.json({ success: true, report });
    } catch (err: any) {
      res.status(500).json({ error: err.message || "Failed to detect stale cache" });
    }
  }
);

/**
 * GET /api/stale-cache/detect/:promptId
 * Detect stale cache entries for a specific prompt listing.
 */
staleCacheRouter.get(
  "/detect/:promptId",
  requireAdminScope("health:read"),
  async (req, res) => {
    try {
      const { promptId } = req.params;
      const version = req.query.version ?? "1";
      const sourceVersions = buildPromptSourceVersions(String(promptId), String(version));
      const report = await detectStaleCache(sourceVersions);
      res.json({ success: true, promptId, report });
    } catch (err: any) {
      res.status(500).json({ error: err.message || "Failed to detect stale cache" });
    }
  }
);

/**
 feat/bilal-1356-1357-1359-1360
 * POST /api/stale-cache/invalidate
 * Bounded cache invalidation endpoint (#1356).
 * Enforces admin `cache:write` authorization, key-prefix allowlist, and explicit
 * key-count bounds so operators cannot issue unbounded wildcard flushes.
 */
staleCacheRouter.post(
  "/invalidate",
  requireAdminScope("cache:write"),
  async (req, res) => {
    const body = (req.body ?? {}) as {
      keys?: unknown;
      pattern?: unknown;
      maxKeys?: unknown;
      maxRetries?: unknown;
    };

    const rawKeys = Array.isArray(body.keys) ? body.keys.map((k) => String(k)) : undefined;
    const rawPattern = typeof body.pattern === "string" ? body.pattern.trim() : undefined;

    if ((!rawKeys || rawKeys.length === 0) && !rawPattern) {
      return res.status(400).json({
        error: "Either a non-empty keys array or a pattern is required.",
      });
    }

    if (rawKeys && rawKeys.some((key) => !isAllowedStaleCacheKey(key))) {
      return res.status(400).json({
        error: "One or more cache keys are outside the allowed key prefixes.",
      });
    }

    if (rawPattern && !isAllowedInvalidationPattern(rawPattern)) {
      return res.status(400).json({
        error: "Invalidation pattern must start with an allowed cache key prefix.",
      });
    }

    const maxKeys =
      body.maxKeys === undefined ? DEFAULT_MAX_INVALIDATION_KEYS : Number(body.maxKeys);
    if (!Number.isSafeInteger(maxKeys) || maxKeys < 1 || maxKeys > MAX_INVALIDATION_KEYS_CAP) {
      return res.status(400).json({
        error: `maxKeys must be an integer between 1 and ${MAX_INVALIDATION_KEYS_CAP}.`,
      });
    }

    const maxRetries = body.maxRetries === undefined ? 2 : Number(body.maxRetries);
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) {
      return res.status(400).json({
        error: "maxRetries must be an integer between 0 and 5.",
      });
    }

    try {
      const report = await invalidateCacheBounded({
        keys: rawKeys,
        pattern: rawPattern,
        maxKeys,
        maxRetries,
      });

      if (report.status === "failed") {
        res.setHeader("Retry-After", "10");
        return res.status(503).json({
          success: false,
          error: "Bounded cache invalidation failed against remote store; retry is safe.",
          report,
        });
      }

      return res.status(200).json({ success: true, report });
    } catch (err: any) {
      return res.status(400).json({
        error: err.message || "Invalid bounded cache invalidation request.",
      });
    }
  },

 * POST /api/stale-cache/reconcile
 * Reconcile authoritative source snapshots against cached entries (Issue #1118).
 */
staleCacheRouter.post(
  "/reconcile",
  requireAdminScope(CACHE_RECONCILE_WRITE_SCOPE),
  async (req: AdminRequest, res) => {
    try {
      const {
        snapshots,
        dryRun = false,
        hydrateMissing = true,
        maxRetries = 2,
      } = (req.body ?? {}) as {
        snapshots?: SourceStateSnapshot[];
        dryRun?: boolean;
        hydrateMissing?: boolean;
        maxRetries?: number;
      };

      if (!Array.isArray(snapshots)) {
        return res.status(400).json({ error: "snapshots array is required" });
      }

      const actor = {
        actorId: String(req.admin?.sub ?? ""),
        scopes: Array.isArray(req.admin?.scope)
          ? req.admin.scope
          : [CACHE_RECONCILE_WRITE_SCOPE],
      };

      const report = await reconcileSourceAndCache(snapshots, {
        actor,
        dryRun: Boolean(dryRun),
        hydrateMissing: Boolean(hydrateMissing),
        maxRetries: typeof maxRetries === "number" ? maxRetries : 2,
      });

      res.json({ success: true, report });
    } catch (err: unknown) {
      if (err instanceof CacheReconciliationError) {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      res.status(500).json({
        error: err instanceof Error ? err.message : "Failed to reconcile cache",
      });
    }
  }
 main
);
