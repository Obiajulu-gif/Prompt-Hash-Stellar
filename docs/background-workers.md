# Background Worker Framework Guide (#805)

Prompt Hash Stellar includes an asynchronous background worker framework to handle long-running operations (such as Stellar blockchain verification and escrow settlement).

## Correlation IDs

A job enqueued through the jobs API stores the request's `X-Correlation-ID`. The worker logs `job.completed` or `job.failed` with that ID, the job ID, type and attempt number.

- Retries and dead-letter requeues keep the original ID.
- A deduplicated enqueue returns the existing job, so it keeps the ID of the first request.
- Jobs created before this change, or without a request, log `correlationId: null`. No migration is needed.
