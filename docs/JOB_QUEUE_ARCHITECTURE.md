# Job queue architecture — Phase 3A

PostgreSQL is the durable application record. Redis/BullMQ dispatches work; losing Redis must not erase accepted application jobs. There is one `media-probe` queue per configured namespace, not separate queues for metadata and download. No Phase 3B/AI/render queue exists.

## Records and transactions

Migration `0004_phase3a_processing.sql` adds jobs, attempts, events, artifacts and a transactional outbox. UUID jobs reference owner, project and immutable uploaded media. A partial unique index admits at most one queued/running/cancelling job per owner across projects. An owner lock serializes create/retry/replay. Owner + idempotency UUID is unique; reuse with changed project/asset returns conflict. HTTP DTOs omit execution queue identity, lease tokens and object keys.

Creation and its outbox entry commit together. The dispatcher repeatedly checks durable queued rows, including previously published rows: acknowledgments in Redis can be lost independently of PostgreSQL. Dispatch generation forms a deterministic BullMQ execution identity. PostgreSQL claim checks status, generation, eligibility and ownership again. Delayed retries use database `available_at`; BullMQ does not independently decide application retry policy.

A fenced attempt token, expiration and database heartbeat protect result commits. Stale attempts cannot overwrite a replacement attempt. Asset metadata, unique `(job_id,kind)` JSON artifact, final job state and completion event commit in one PostgreSQL transaction. Probe output is metadata, not a generated media object; no derivative upload or storage-key extension is needed for this phase.

## Lifecycle

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running: eligible fenced claim
  queued --> cancelled: authorized cancel
  running --> completed: atomic metadata commit
  running --> queued: transient retry / expired lease
  running --> failed: permanent error / exhausted attempts
  running --> cancelling: authorized cancel
  cancelling --> cancelled: process reaped / expired lease
  failed --> queued: explicit eligible retry
```

Completed and cancelled are terminal. Cancel is idempotent and cannot rewrite an already completed result. Cancellation that wins the database row lock prevents a competing success commit. Permanent invalid media is not automatically retried. Transient storage, timeout, worker shutdown and stalled attempts use at most three automatic tries with exponential backoff. Explicit user retry of an eligible failed job grants another bounded batch, retaining cumulative attempts/events rather than erasing history.

## Worker ownership and recovery

A PostgreSQL session advisory lock permits one worker for this development database. Worker concurrency is one; a second worker fails closed rather than creating unmeasured host concurrency. Heartbeats run independently of subprocess CPU work. Losing the lock connection aborts active work. Startup checks sandbox availability, cleans only its own private abandoned `attempt-*` directories while holding the worker lock, recovers expired leases and reconciles dispatch.

The queue carries only `{jobId,generation}`. Worker retrieval resolves authorized object identity from PostgreSQL, never a payload URL/path or browser-supplied key. Redis duplicate deliveries cannot claim a running/completed/cancelled or obsolete-generation job. BullMQ's lock/stalled handling is supplementary; PostgreSQL leases remain authoritative for retries and result fencing.

SIGTERM/SIGINT abort the attempt, terminate/reap subprocesses, remove workspaces and close worker/queue/database resources. A SIGKILL cannot run cleanup; the next exclusive worker cleans abandoned attempt directories and recovers the expired database lease. Do not shorten lease expiration by editing production rows; fault injection is confined to isolated tests.

## Operations

Use unique `PROCESSING_QUEUE_PREFIX` values for tests, browser verification and review. Redis is dedicated, loopback-published only, AOF `everysec`, `noeviction`, 192 MiB maximum with a 256 MiB container cap. Do not use Redis `FLUSHALL`, broad queue obliteration, or customer databases in recovery tests. Inspect durable job status/outbox age/attempt heartbeats, Redis persistence status and worker journal. Backup/rollback and exact executed recovery evidence are in PROCESSING_WORKER and PHASE_3A_REPORT.

## Phase 3C pipeline layer

`pipeline_runs`/`pipeline_stages` are a durable dependency plan over this same queue, not a competing queue. The scheduler runs under the existing worker advisory lock, creates deterministic per-stage processing-job idempotency keys, and dispatches through the same transactional outbox. A queued stage with no job row is reset to ready on the next tick, so a crash between planning and admission cannot stall a run. The existing one-active-job-per-owner partial index remains authoritative; independent pipeline stages are scheduled fairly one at a time under the measured resource policy. See PIPELINE_ORCHESTRATION and PIPELINE_STATE_MACHINE.
