# Stale job recovery

A worker that dies mid-job leaves the job in `processing`. It is never claimed
again and keeps counting against the queue's backpressure limit.

The worker process (`server/src/jobs/index.ts`) runs `recoverStaleJobs` at start
and every minute. A job locked for more than 15 minutes goes back to `pending`,
or to `dead_letter` if it has no attempts left.

- A job that really runs longer than 15 minutes would run a second time, so
  handlers must be idempotent.
- The abandoned run counts as an attempt.
- To roll back, remove the call from the entry point. No data migration is needed.
