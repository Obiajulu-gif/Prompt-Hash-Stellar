# Worst-case resource budgets

This document records deterministic ceilings for request and background-worker workloads. Tests assert bounded work rather than wall-clock timings, which are too noisy for shared CI runners.

| Workload | Budget | Enforcement |
| --- | ---: | --- |
| Marketplace search page | 100 rows | `SEARCH_PAGE_SIZE_MAX` clamps caller limits before Mongo pagination. |
| User timeline page | 100 rows (+1 look-ahead) | `TIMELINE_PAGE_SIZE_MAX` clamps requested page size. |
| Ledger export scan | 50,000 rows (+1 truncation probe) | `LEDGER_SCAN_MAX_ENTRIES` caps collection reads; bounded exports report truncation. |
| Background batch page | 500 items | `BATCH_PROCESSOR_MAX_BATCH_SIZE` clamps page requests and rejects a fetcher that violates the page contract. |
| Background item concurrency | 10 workers | `BATCH_PROCESSOR_MAX_CONCURRENCY` clamps concurrent item processing. |
| Batch default | 50 items, 1 worker | Safe fallback for missing or non-finite options. |

## Failure and recovery contract

- Authorization is checked before the first page fetch. A denied actor causes no read or write side effects.
- A page is the checkpoint boundary. A fully processed page advances the cursor; an interrupted or failed page stores its starting cursor so retry does not skip unprocessed items.
- Replaying a partial page can repeat already completed item operations. Batch handlers must therefore be idempotent by stable item identity, or supply a deduplication/compensation strategy.
- The checkpoint's `isComplete` flag is true only after the final page completes. Intermediate page checkpoints remain resumable.
- A page larger than the requested budget, an empty page that claims more data, or a non-advancing cursor fails closed before processing that page. Fix the page provider and resume from the last valid checkpoint.
- Per-item failures can be compensated. Consecutive failures trip the circuit breaker; operators can inspect the checkpoint and retry after the dependency recovers.

## Verification

Run from `server/`:

```sh
npx vitest run src/tests/resourceBudget.test.ts src/tests/boundedBatchProcessor.test.ts
```

The worst-case test processes 1,500 records through three 500-item pages while asserting that active workers never exceed 10, all records are processed once, and only the final checkpoint is complete. It deliberately avoids elapsed-time assertions.
