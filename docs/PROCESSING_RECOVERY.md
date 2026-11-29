# Processing recovery — Phase 3C

## Durable truth

`pipeline_runs`, `pipeline_stages`, `pipeline_stage_dependencies`, `pipeline_events`, `pipeline_manifests`, `pipeline_config_versions`, plus the existing `processing_jobs`/`processing_outbox`/`processing_attempts`/`processing_generated_artifacts`/`processing_generation_reservations` tables are the durable record. Redis holds only dispatch state and can be lost without losing work intent.

## Recovery procedure by scenario

### 1. Worker restart (planned or crash)

```sh
systemctl restart capdub-phase3a-worker   # or the Phase 3C review worker
journalctl -u capdub-phase3a-worker -n 50 --no-pager
```

On start the worker takes the advisory lock, runs `prepareWorkspace` (deletes abandoned `attempt-*` directories), purges the source cache, verifies the sandbox, and begins reconciliation. Stages whose jobs are still `queued`/`running` are re-derived from the database on the next tick.

A killed running job is recovered by `recoverStalled()` through the existing lease expiry; the stage row follows the job to `queued` (retry) or `failed`.

### 2. API restart

The API is stateless for pipelines. In-flight browser polling resumes from `GET /api/v1/pipelines/:id`. No action required.

### 3. Redis interruption

Symptoms: `PROCESSING_RECONCILE_FAILED` in worker logs; runs remain `queued`/`running` with unpublished outbox rows.

```sh
docker exec capdub-phase3a-redis redis-cli ping
docker exec capdub-phase3a-redis redis-cli INFO persistence
docker start capdub-phase3a-redis        # never FLUSHALL; keep the volume
```

The next successful reconciliation tick re-publishes unpublished outbox generations and re-adds missing jobs. Verified behaviour: `tests/processing/pipeline.test.ts` points the scheduler at an unroutable Redis, confirms the run stays `queued` with its stage rows intact, then completes after Redis is reachable again.

### 4. Stalled stage with a live worker

```sh
psql "$DATABASE_URL" -c "select id,state,current_stage,progress,failure_code from pipeline_runs where state in ('queued','running','cancelling')"
psql "$DATABASE_URL" -c "select s.stage_key,s.state,s.job_id,j.status,j.lease_expires_at from pipeline_stages s left join processing_jobs j on j.id=s.job_id where s.run_id='<run>' order by s.ordinal"
```

Do not hand-edit stage rows to fabricate progress. If the job lease expired, the existing recovery will requeue it. If Redis was flushed, `dispatchOutbox` re-adds the job from PostgreSQL.

### 5. Retry of a single failed stage

```sh
curl -X POST -b "$COOKIE" -H "X-CSRF-Token: $CSRF" -H 'content-type: application/json' \
  -d '{"stage":"proxy_generation"}' "$API/api/v1/pipelines/<run>/retry"
```

Only `failed` stages matching the selection are reset to `ready`. Completed stages, their artifacts and their reservations are untouched. Omit `stage` to retry every failed stage.

### 6. Resume a cancelled run

```sh
curl -X POST ... "$API/api/v1/pipelines/<run>/resume"
```

Resume reselects `cancelled` stages and re-enters `running`. Completed artifacts are preserved, so resumed runs do not duplicate ready objects.

### 7. Cancellation

```sh
curl -X POST ... "$API/api/v1/pipelines/<run>/cancel"
```

Queued stages are cancelled immediately and the run becomes `cancelled`. A running stage job receives the existing processing cancellation (`processing_jobs.state = cancelling`), the worker kills its process group, and the run becomes `cancelled` once no active stage job remains. Downstream stages are cancelled by the forward-propagation rule and can never start.

## Cleanup guarantees

| Artifact | Success | Failure | Cancellation | Worker restart |
|---|---|---|---|---|
| Attempt directory (`attempt-*`) | removed in `finally` | removed in `finally` | removed in `finally` | removed by `prepareWorkspace` |
| Cached source (`source-cache-*`) | retained until TTL/budget eviction | retained (still valid) | retained (still valid) | purged at start and stop |
| Pending generated artifact | promoted to `ready` | deleted by `cleanupPending` | deleted by `cleanupPending` | deleted when the lease is gone |
| Ready generated artifact | retained | retained | retained | retained |
| Storage reservation | settled to actual | released | released | released after lease loss |
| Workspace quota | returns to zero | returns to zero | returns to zero | returns to zero |

## Reconciliation checklist after an incident

1. `SELECT count(*) FROM pipeline_runs WHERE state IN ('queued','running','cancelling')` — should equal actual work.
2. `SELECT count(*) FROM pipeline_stages WHERE state='running' AND updated_at < now() - interval '5 minutes'` — should be zero with a healthy worker.
3. `SELECT count(*) FROM processing_generated_artifacts WHERE status='pending'` — should trend to zero.
4. `SELECT count(*) FROM media_accounts WHERE reserved_bytes > 0` — inspect owners with stuck reservations.
5. Compare `scripts/processing-health.mjs` heartbeat freshness against `worker-status.json`.
6. Confirm Redis `PING` and AOF persistence.

## Never do

- Delete or truncate pipeline/job rows to "reset" a stuck run.
- `FLUSHALL` Redis or drop the Redis volume.
- Delete ready generated artifacts or object storage contents to free quota.
- Down-migrate `0006` while runs exist.
- Run more than one worker against one database.
