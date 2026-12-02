/**
 * Admin routes for the Schema Migration Compatibility Matrix & Fixtures.
 *
 * GET  /api/admin/schema-migrations/matrix           schema:read
 * GET  /api/admin/schema-migrations/fixtures         schema:read
 * POST /api/admin/schema-migrations/evaluate         schema:write
 * POST /api/admin/schema-migrations/verify-rollback  schema:write
 */

import express from "express";
import {
  EvaluateSchemaMigrationCompatibility,
  GetSchemaMigrationFixtures,
  GetSchemaMigrationMatrix,
  VerifySchemaMigrationRollback,
} from "../controllers/schemaMigrationControllers";
import { requireAdminScope } from "../middleware/adminAuth";
import { rateLimit } from "../middleware/rateLimiter";

export const schemaMigrationRouter = express.Router();

const schemaMigrationReadLimiter = rateLimit({
  actionName: "schema-migration-read",
  windowMs: 60 * 1000,
  maxRequests: 60,
  message: "Too many schema migration read requests.",
});

const schemaMigrationWriteLimiter = rateLimit({
  actionName: "schema-migration-write",
  windowMs: 60 * 1000,
  maxRequests: 30,
  message: "Too many schema migration evaluation requests.",
});

schemaMigrationRouter.use(schemaMigrationReadLimiter);

schemaMigrationRouter.get(
  "/matrix",
  schemaMigrationReadLimiter,
  requireAdminScope("schema:read"),
  GetSchemaMigrationMatrix,
);

schemaMigrationRouter.get(
  "/fixtures",
  schemaMigrationReadLimiter,
  requireAdminScope("schema:read"),
  GetSchemaMigrationFixtures,
);

schemaMigrationRouter.post(
  "/evaluate",
  schemaMigrationWriteLimiter,
  requireAdminScope("schema:write"),
  EvaluateSchemaMigrationCompatibility,
);

schemaMigrationRouter.post(
  "/verify-rollback",
  schemaMigrationWriteLimiter,
  requireAdminScope("schema:write"),
  VerifySchemaMigrationRollback,
);
