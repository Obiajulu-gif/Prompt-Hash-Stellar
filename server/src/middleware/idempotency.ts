import type { NextFunction, Request, Response } from "express";
import {
  beginIdempotentRequest,
  completeIdempotentRequest,
  hashIdempotentRequest,
  replayStatus,
  validateIdempotencyKey,
} from "../services/idempotencyService";
import { logger } from "../services/structuredLogger";

function errorResponse(res: Response, status: number, code: string, error: string) {
  return res.status(status).json({ code, error });
}

/**
 * Protects a high-risk mutation with a durable request/outcome gate.
 * The route keeps its original response shape; only replay metadata is added.
 */
export function requireIdempotency(
  req: Request,
  res: Response,
  next: NextFunction,
  actor?: string,
): void {
  const key = req.get("Idempotency-Key");
  const keyError = validateIdempotencyKey(key);
  if (keyError) {
    logger.info("idempotency.key_invalid", {
      method: req.method,
      path: `${req.baseUrl}${req.path}`,
      reason: keyError,
    });
    errorResponse(res, 400, "IDEMPOTENCY_KEY_REQUIRED", keyError);
    return;
  }

  const scope = `${req.baseUrl}${req.path}`;
  const requestHash = hashIdempotentRequest({ method: req.method, scope, body: req.body });

  const storeScope = actor
    ? hashIdempotentRequest({ method: req.method, scope, body: { actor } })
    : scope;
  void beginIdempotentRequest({ scope: storeScope, key: key as string, requestHash })
    .then((decision) => {
      if (decision.kind === "conflict") {
        logger.warn("idempotency.conflict", {
          method: req.method,
          path: scope,
          requestHash,
        });
        errorResponse(res, 409, "IDEMPOTENCY_KEY_CONFLICT", decision.message);
        return;
      }
      if (decision.kind === "expired") {
        logger.warn("idempotency.expired", {
          method: req.method,
          path: scope,
          requestHash,
        });
        errorResponse(res, 409, "IDEMPOTENCY_KEY_EXPIRED", decision.message);
        return;
      }
      if (decision.kind === "in_progress") {
        logger.info("idempotency.in_progress", {
          method: req.method,
          path: scope,
          requestHash,
        });
        errorResponse(res, 409, "IDEMPOTENCY_REQUEST_IN_PROGRESS", decision.message);
        return;
      }
      if (decision.kind === "replay") {
        logger.info("idempotency.replay", {
          method: req.method,
          path: scope,
          requestHash,
          statusCode: replayStatus(decision.record),
        });
        res.setHeader("Idempotent-Replayed", "true");
        res.status(replayStatus(decision.record)).json(decision.record.responseBody);
        return;
      }

      let responseBody: unknown = null;
      let capturedJson = false;
      let completed = false;
      const completeOnce = (statusCode: number): Promise<void> => {
        if (completed) return Promise.resolve();
        completed = true;
        return completeIdempotentRequest({
          recordId: (decision.record as { _id?: unknown })._id,
          statusCode,
          responseBody,
        }).catch((error: unknown) => {
          logger.error("idempotency.complete_failed", {
            method: req.method,
            path: scope,
            requestHash,
            error: String(error),
          });
        });
      };
      const originalJson = res.json.bind(res);
      const originalSend = res.send.bind(res);
      res.json = ((body: unknown) => {
        responseBody = body;
        capturedJson = true;
        const statusCode = res.statusCode;
        return completeOnce(statusCode).then(() => originalJson(body));
      }) as unknown as Response["json"];
      res.send = ((body?: unknown) => {
        // `res.json()` delegates to `res.send()` with the ALEADY-STRINGIFIED
        // payload. Without this guard the send wrapper overwrites the object
        // captured by json, and every replay double-encodes the stored body —
        // the client then receives a JSON string instead of the original
        // response object (#1041).
        if (!capturedJson) {
          responseBody = body ?? null;
        }
        const statusCode = res.statusCode;
        return completeOnce(statusCode).then(() => originalSend(body));
      }) as unknown as Response["send"];
      res.once("finish", () => {
        logger.info("idempotency.completed", {
          method: req.method,
          path: scope,
          requestHash,
          statusCode: res.statusCode,
        });
      });
      next();
    })
    .catch(next);
}

/**
 * Middleware factory for actor-scoped idempotency (#1357).
 * Isolates concurrent duplicate submissions by authenticated actor identity so
 * two distinct principals reusing the same Idempotency-Key never collide or
 * observe each other's cached response.
 */
export function createIdempotencyMiddleware(options?: {
  getActor?: (req: Request) => string | undefined;
}) {
  return function scopedIdempotencyMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): void {
    const actor = options?.getActor?.(req);
    requireIdempotency(req, res, next, actor);
  };
}
