# Pipeline state machine — Phase 3C

## Enforcement

Transitions are enforced in two places and must agree:

- `shared/pipeline.ts` — `assertRunTransition` / `assertStageTransition`, used by the API and orchestrator before any write.
- PostgreSQL — `CHECK` constraints on `pipeline_runs.state` / `pipeline_stages.state` (allowed value sets), the partial unique index `pipeline_runs_one_active_owner`, and `CHECK (state <> 'completed' OR progress = 100)`.

A rejected transition throws `INVALID_PIPELINE_TRANSITION:<from>-><to>`. Self-transitions are always allowed so idempotent re-derivation does not throw.

## Run states

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running: first stage starts
    queued --> cancelling: cancel while nothing ran
    queued --> cancelled: cancel completes immediately
    queued --> failed: admission/stage create error
    running --> cancelling: cancel requested
    running --> completed: all stages terminal, required satisfied, no warnings
    running --> completed_with_warnings: all terminal, optional skipped/failed
    running --> failed: required stage failed
    cancelling --> cancelled: no active stage job remains
    failed --> running: retry or resume of eligible stages
    cancelled --> running: explicit resume
    completed --> [*]
    completed_with_warnings --> [*]
    failed --> [*]
    cancelled --> [*]
```

| State | Meaning | Terminal |
|---|---|---|
| `queued` | Run persisted; no stage has produced work yet | no |
| `running` | At least one stage queued/running/ready, or stages completed | no |
| `cancelling` | Cancellation requested; an active stage job is still being stopped | no |
| `cancelled` | Every stage is `cancelled`; no manifest is published | yes |
| `completed` | All stages terminal, all required stages satisfied, no skips/failures | yes |
| `completed_with_warnings` | All stages terminal but at least one optional stage was skipped or failed | yes |
| `failed` | A required stage failed; sanitized `failure_code`/`failure_retryable` recorded | yes (re-enterable) |

`cancel_requested_at` is set whenever the state is `cancelling` or `cancelled`, enforced by a table `CHECK`. `completed_at` is set for every terminal state and cleared again on retry/resume.

## Stage states

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> ready: all dependencies terminal-ok and condition satisfied
    pending --> skipped: condition false (no audio stream)
    pending --> cancelled: upstream cancelled / run cancelled
    ready --> queued: job created
    ready --> completed: internal stage (manifest/readiness)
    ready --> skipped: condition false at dispatch
    ready --> cancelled: run cancelled before dispatch
    queued --> running: worker claims the fenced job
    queued --> failed: job creation rejected
    queued --> cancelled: run cancelled
    running --> completed: job completed and artifacts committed
    running --> failed: job failed or lease lost
    running --> cancelled: job cancelled
    failed --> ready: explicit retry reselects only this stage
    completed --> [*]
    skipped --> [*]
    cancelled --> [*]
```

`source_validation` is created already `completed` (the upload's completeness, ownership, linkage and checksum were verified before the run existed). Internal stages `manifest_assembly` and `readiness_validation` have `job_type = NULL` and complete in the scheduler; they are marked `indeterminate` while pending because no subprocess measures them.

## Invariants

1. A stage never leaves `completed`/`skipped`; artifacts behind it are retained.
2. A stage row owns at most one processing job (`UNIQUE(job_id)`), and a job belongs to at most one stage (`UNIQUE(job_id)` on `pipeline_stages`).
3. A run has at most one active row per owner (`pipeline_runs_one_active_owner` partial unique index) so a second concurrent submission returns `PIPELINE_ACTIVE_LIMIT`.
4. `pipeline_stage_dependencies` forbids self-edges (`CHECK (stage_id <> depends_on_stage_id)`) and is validated acyclic at the preset level.
5. `completed` requires `progress = 100`.
6. Only a `failed` run can be retried; only a `cancelled` or `failed` run can be resumed.
7. Cancellation is refused (`PIPELINE_NOT_CANCELLABLE`) for any terminal run, including `cancelled`.
8. A cancelled or failed run never publishes a manifest row.

## Event log

`pipeline_events` records, in order: `created`, `stage_ready`, `stage_queued`, `stage_started`, `stage_completed`, `stage_skipped`, `stage_failed`, `manifest_assembled`, `cancel_requested`, `cancelled`, `retry_requested`, `resumed`, `completed`, `completed_with_warnings`, `failed`, `reconciled`. Events are append-only and exposed read-only through `GET /api/v1/pipelines/:id/history`.

## Recovery matrix

| Failure | Detection | Recovery |
|---|---|---|
| Worker killed mid-stage | Processing lease expiry, stage job `running` | Existing `recoverStalled` requeues the job; stage row follows the job status |
| Redis data loss | Outbox row still unpublished | `dispatchOutbox` re-adds from PostgreSQL |
| Redis unreachable | Dispatch throws | Run stays `queued`/`running`; job intent retained; next successful tick dispatches |
| API restart | none (stateless) | Browser refreshes run detail from PostgreSQL |
| Worker restart | `prepareWorkspace` + `purgeSourceCache` | Abandoned attempt dirs removed; pending artifacts cleaned; runs continue |
| Duplicate delivery | Fenced lease + `dispatch_generation` | Stage job executes once; stale deliveries are no-ops |
| Cancellation race with publication | `finish` re-checks `cancel_requested_at` under the lease | Result not published; reservation released |
| Stale pending artifact | Lease gone or attempt id mismatch | `cleanupPending` deletes the object and row in bounded batches |
