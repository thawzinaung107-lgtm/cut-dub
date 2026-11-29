# Pipeline orchestration — Phase 3C

## Purpose

Phase 3C turns the Phase 3B set of independent analysis jobs into one durable, dependency-aware movie-analysis pipeline. PostgreSQL remains the durable application record; Redis/BullMQ only delivers stage work to the fenced non-root worker. No competing processing framework was added: every executing stage is an existing Phase 3A/3B `processing_jobs` row created by the existing `createJob` service, using the existing outbox, reservation, lease, retry and cancellation machinery.

## Components

| Layer | Module | Responsibility |
|---|---|---|
| Contract | `shared/pipeline.ts` | Preset catalogue, dependency declarations, algorithm versions, state-transition guards, version-2 manifest schema, DTO schemas |
| Orchestrator | `server/pipeline/service.ts` | Create/list/get/cancel/retry/resume, durable stage reconciliation, manifest assembly, artifact reuse |
| API | `server/pipeline/routes.ts` | Owner-authenticated HTTP surface |
| Config | `server/pipeline/config.ts` | Admission and polling defaults, derived processing config |
| Worker | `server/processing/worker.ts` | Calls `reconcilePipelines()` on every reconciliation tick, before outbox dispatch |
| UI | `src/components/media/{PipelinePanel,ProcessingCenter}.tsx` | Wizard analysis panel and processing center |

## Reconciliation loop

`reconcilePipelines()` runs inside the single-worker advisory-lock window, so exactly one scheduler exists per database:

1. Load up to `PROCESSING_PIPELINE_MAX_QUEUED` runs in `queued`, `running` or `cancelling`.
2. Per run, take `FOR UPDATE` on the run row; skip terminal runs.
3. Mirror each stage job's persisted status (`completed`/`failed`/`cancelled`/`running`) into the stage row with an explicit transition guard, and record `stage_*` events.
4. Evaluate prerequisites from `pipeline_stage_dependencies`, not array order.
5. Complete internal stages (`manifest_assembly`, `readiness_validation`) in-process; queue job-backed stages through `createJob`.
6. Recompute weighted progress from persisted stage state.
7. Fail the run when a **required** stage fails; complete when nothing is outstanding.
8. Dispatch the processing outbox so freshly created stage jobs reach Redis.

Because scheduling decisions live in PostgreSQL, an API restart, worker restart or Redis interruption cannot lose the intent: the next tick re-derives the same plan from rows.

## Dependency model

Dependencies are data (`pipeline_stage_dependencies`), declared per preset in `PRESETS`. They are validated to be acyclic and to reference declared stages by `tests/processing/pipeline-contract.test.ts`. The scheduler runs a stage only when every dependency is `completed` or `skipped`, so independent stages become eligible in parallel and dependent ones never start early. Concurrency is still bounded by the single-concurrency processing queue, which is the deliberate Phase 3A/3B resource policy.

Cancellation propagates forward: a cancelled dependency cancels its dependents instead of silently omitting them.

## Artifact reuse

`createPipeline` computes a `source_fingerprint` (asset id, final ETag, size, checksum, media type, duration) and a configuration checksum (preset version + sorted request config + every algorithm version). A completed run is reused only when owner, project, asset, fingerprint, preset, configuration checksum, algorithm versions and all stage states match. A reuse creates a **new run row** whose manifest is re-stamped with its own `runId`, whose executing stages are recorded as `completed` with `duration_ms = 0`, and whose `reused_from_run_id` points at the source run. No object is copied, re-downloaded or re-charged.

A changed algorithm version, preset version, configuration or source identity forces real reprocessing.

## Source workspace reuse

`server/processing/workspace.ts` adds a bounded, owner-scoped, checksum-verified source cache. Each stage previously downloaded and MD5-verified the whole source; within a pipeline the same verified copy is now shared. Entries are keyed by owner + object key + ETag + size + checksum, never shared across owners, evicted by byte budget and TTL, purged at worker start and stop, and reference-counted so a cancelled stage cannot delete a copy another stage still holds. Cache hits are still re-verified against `stat` size before use.

Waveform generation reuses the pipeline's own completed `audio` artifact when present: it streams and MD5-verifies that object and computes peaks from the 16 kHz mono PCM payload instead of re-decoding the source. If the artifact is missing, invalid, or fails its checksum, the stage falls back to decoding the source.

## Progress

Stage progress comes from real measurements:

- FFmpeg stages run with `-progress pipe:2` and `out_time_us`, converted to a fraction of the verified duration, throttled to whole-percent writes.
- Frame-based stages report completed-frame fractions.
- Non-measurable stages are marked `indeterminate` rather than inventing a percentage.

Run progress is the weight-weighted mean of stage progress, persisted on each tick. `estimatedRemainingMs` is only reported once at least two measured stages exist, using measured milliseconds per unit of stage weight; otherwise it is `null`.

## Failure classification

`ProbeError`/`ProcessingError` codes are permanent for the run (`PROCESSING_INVALID_MEDIA`, `PROCESSING_AUDIO_REQUIRED`, `MEDIA_QUOTA_EXCEEDED`, …) unless the underlying error is marked retryable (lease loss, storage unavailable, worker shutdown, disk low). Infrastructure failures stay retryable and are surfaced as such on the run so the operator sees the difference between bad media and a transient fault.

## Operational commands

```sh
# Worker (non-root only) — also schedules pipelines and dispatches the outbox
systemctl status capdub-phase3a-worker      # Phase 3A/3B worker, unchanged
node --import tsx server/processing/index.ts

# Health
node scripts/processing-health.mjs          # validates worker PID + heartbeat freshness
curl -s localhost:3006/health/ready         # API + database only, not worker readiness

# Inspection (isolated test database only)
psql "$DATABASE_URL" -c "select id,preset,state,progress,current_stage from pipeline_runs order by created_at desc limit 10"
psql "$DATABASE_URL" -c "select s.stage_key,s.state,s.progress,s.error_code from pipeline_stages s join pipeline_runs r on r.id=s.run_id where r.id='<run>' order by s.ordinal"
```

## Limitations

- One worker per database, one concurrent media job. Independent stages are *scheduled* in parallel but serialized by queue concurrency; do not read this as parallel throughput.
- `process_download_bytes` savings are bounded by cache hit rate; see `PIPELINE_BENCHMARKS.md` for measured values.
- Proxy generation reuses the source file but not the extracted audio; the proxy muxes audio from the source stream directly.
- No external AI provider is integrated. `readiness` describes artifact availability, not AI capability.
