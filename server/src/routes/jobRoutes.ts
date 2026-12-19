import express from "express";
import {
  DeadLetterRequeueError,
  QueueBackpressureError,
  enqueueJob,
  getDeadLetterJobs,
  getJobById,
  getQueuePressure,
  listJobs,
  maxPendingForType,
  redactJob,
  requeueDeadLetter,
  scanJobInvariants,
} from "../jobs/jobQueue";
import { requireAdminScope, type AdminRequest } from "../middleware/adminAuth";
import type { JobRecordDTO, JobType } from "../jobs/types";

/**
 * Job observability and admin routes.
 *
 * POST /api/jobs/enqueue — enqueue a job (admin)
 * GET  /api/jobs          — list recent jobs
 * GET  /api/jobs/pressure — pending+processing depth per type (#1009)
 * GET  /api/jobs/dead-letter — list DLQ; ?detail=full needs jobs:write (#1331)
 * GET  /api/jobs/invariants — records breaking attempt/lease invariants (#1330)
 * POST /api/jobs/:id/requeue — requeue a dead-letter job; 404 missing, 409 not requeueable
 *
 * Payloads and errors can carry wallet data, so every read route returns the
 * redacted view (redactJob) unless the caller holds jobs:write.
 *
 * Enqueue returns 429 + Retry-After when a type is at its admission ceiling.
 */

export const jobRouter = express.Router();

const canSeeRaw = (req: AdminRequest) => Boolean(req.admin?.scope?.includes("jobs:write"));
const view = (req: AdminRequest, job: JobRecordDTO) => (canSeeRaw(req) ? job : redactJob(job));

const JOB_TYPES: JobType[] = [
  "settlement_poll",
  "entitlement_repair",
  "analytics_aggregate",
  "export_csv",
  "stale_dispute_cleanup",
  "retention_cleanup",
  "stale_cache_repair",
];

// Enqueue — admin-only to prevent abuse (workers are internal). For demo, allow any authenticated.
jobRouter.post("/enqueue", requireAdminScope("jobs:write"), async (req, res) => {
  const { type, payload, options } = req.body;
  if (!type || !payload) return res.status(400).json({ error: "type and payload are required" });
  if (!JOB_TYPES.includes(type)) return res.status(400).json({ error: `Unknown job type: ${type}` });
  try {
    // Set after the spread so the body cannot override the validated request ID.
    const job = await enqueueJob(type, payload, { ...options, correlationId: req.correlationId });
    res.status(201).json(job);
  } catch (err: any) {
    if (err instanceof QueueBackpressureError) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil(err.retryAfterMs / 1000))));
      return res.status(429).json({
        error: err.code,
        message: err.message,
        type: err.type,
        pending: err.pending,
        processing: err.processing,
        limit: err.limit,
        retryAfterMs: err.retryAfterMs,
      });
    }
    res.status(400).json({ error: err.message });
  }
});

jobRouter.get("/pressure", requireAdminScope("jobs:read"), async (_req, res) => {
  const pressure = await Promise.all(
    JOB_TYPES.map((type) => getQueuePressure(type, maxPendingForType(type))),
  );
  res.json(pressure);
});

jobRouter.get("/", requireAdminScope("jobs:read"), async (req: AdminRequest, res) => {
  const { status, type, limit } = req.query;
  const jobs = await listJobs({
    status: status ? String(status) : undefined,
    type: type ? (String(type) as any) : undefined,
    limit: limit ? parseInt(String(limit)) : 50,
  });
  res.json(jobs.map((job) => view(req, job)));
});

jobRouter.get("/dead-letter", requireAdminScope("jobs:read"), async (req: AdminRequest, res) => {
  const full = req.query.detail === "full";
  if (full && !canSeeRaw(req)) {
    return res.status(403).json({ error: "detail=full requires the jobs:write scope" });
  }
  const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? "50"), 10) || 50));
  const jobs = await getDeadLetterJobs(limit);
  res.json(full ? jobs : jobs.map(redactJob));
});

jobRouter.get("/invariants", requireAdminScope("jobs:read"), async (_req, res) => {
  const violations = await scanJobInvariants();
  res.json({ ok: violations.length === 0, violations });
});

jobRouter.get("/:id", requireAdminScope("jobs:read"), async (req: AdminRequest, res) => {
  const job = await getJobById(String(req.params.id));
  if (!job) return res.status(404).json({ error: "Job not found" });
  res.json(view(req, job));
});

jobRouter.post("/:id/requeue", requireAdminScope("jobs:write"), async (req: AdminRequest, res) => {
  const reason = typeof req.body?.reason === "string" ? req.body.reason.slice(0, 200) : undefined;
  try {
    const job = await requeueDeadLetter(String(req.params.id), { requestedBy: req.admin?.sub, reason });
    res.json(job);
  } catch (err: any) {
    const status = err instanceof DeadLetterRequeueError ? err.httpStatus : 400;
    res.status(status).json({ error: err.message });
  }
});
