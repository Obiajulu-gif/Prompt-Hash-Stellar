# Background Worker Framework Guide (#805)

Prompt Hash Stellar includes an asynchronous background worker framework to handle long-running operations (such as Stellar blockchain verification and escrow settlement).

## Worker concurrency

`WORKER_CONCURRENCY` sets how many jobs one worker process runs at once. It defaults to `1` and is capped at `32`; invalid values fall back to `1`.

- A slot claims its next job only after the current one settles. Waiting jobs stay `pending` in MongoDB, so enqueue backpressure still counts them.
- A failed job frees its slot and follows the usual retry, backoff and dead-letter rules.
- On shutdown the worker stops claiming but does not wait for running jobs. Those jobs stay `processing` and are not reclaimed automatically, so up to `WORKER_CONCURRENCY` jobs may need to be reset by hand.
- To roll back, set the variable to `1` or remove it.
