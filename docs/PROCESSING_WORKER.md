# Processing worker operations — Phase 3A foundation and Phase 3B extensions

## Separation and prerequisites

Fastify accepts owner-authorized control messages; `server/processing/index.ts` is an independent TypeScript process. Neither FFprobe nor Phase 3B FFmpeg decoding runs in API request handlers. Use Node 22, PostgreSQL 17, private S3-compatible storage, FFmpeg/FFprobe, bubblewrap, util-linux `prlimit`, Redis and BullMQ. Phase 3A installed versions and observations are in PHASE_3A_REPORT; Phase 3B measurements remain pending in PROCESSING_BENCHMARKS.

**Historical Phase 3A rollback baseline:** `876ec381dcf32f028ce87eb800a40be52ba30b34`, branch `rollback/phase-2d-before-3a`, feature branch `feat/phase-3a-processing-foundation`. Current Phase 3B rollback is instead `588091dcd7` (`rollback/phase-3a-before-3b`), described below. Existing public :5180, Phase 2D :5194/API3005 and Phase 3A :5196 must not be overwritten or restarted by Phase 3B work.

## Install the isolated development worker

Review `ops/phase3a/` before provisioning. This is a local development service, not production deployment. FFmpeg/FFprobe already existed on this host; bubblewrap was added. Only the project-specific launcher AppArmor profile changes user-namespace permission; do not disable the host's global restriction.

```sh
# Root provisioning, never root media execution:
bash scripts/install-phase3a-worker.sh
# The installer does not start the service, migrate data or overwrite EnvironmentFile.
# Supply /etc/capdub-phase3a/worker.env deliberately, root:capdub-media mode 0640.
systemctl start capdub-phase3a-worker
systemctl status capdub-phase3a-worker --no-pager
journalctl -u capdub-phase3a-worker -n 30 --no-pager
systemctl stop capdub-phase3a-worker
```

Source/dependencies under `/opt/capdub-phase3a` are root-owned read-only to the worker. Workspaces are under `/var/lib/capdub-phase3a/work`, owned by dedicated non-login `capdub-media` with mode 0700. Service memory cap is 2 GiB, high watermark 1.5 GiB, CPU quota 150%, no swap, 64 tasks, 256 open files. Systemd allows loopback infrastructure traffic only. Probe has its own network namespace and restricted filesystem view.

Never update a running release in place. Stop only the new worker, copy the deliberate release, then start it. The worker refuses root and fails closed if sandbox preflight fails. `npm run start:worker` exists for explicitly non-root development shells; production operation requires separately reviewed supervision/permissions.

## Redis

The dedicated instance is named `capdub-phase3a-redis`, published at `127.0.0.1:6386` only. A named volume persists AOF/RDB. Container memory 256 MiB, CPU 0.5, tasks 64; Redis memory 192 MiB, noeviction, AOF everysec. Host-local unauthenticated configuration is **not** a public/production Redis template.

```sh
docker volume create capdub-phase3a-redis-data
docker compose -p capdub-phase3a -f ops/phase3a/compose.yaml up -d
docker exec capdub-phase3a-redis redis-cli ping
docker exec capdub-phase3a-redis redis-cli CONFIG GET appendonly appendfsync maxmemory maxmemory-policy
docker exec capdub-phase3a-redis redis-cli INFO persistence
docker exec capdub-phase3a-redis redis-cli INFO memory
# Stop only this project's queue, without deleting its volume:
docker stop capdub-phase3a-redis
docker start capdub-phase3a-redis
```

The initial instance was created with equivalent `docker run` settings. Do not use `compose up` to adopt or replace an already running same-named container; inspect the existing instance first. No broad Docker prune or Redis FLUSHALL is permitted.

## Configuration

Use an isolated database URL and private test bucket; never copy secrets into docs, queue payloads, logs or `VITE_*` variables. Worker needs existing DATABASE_URL, SESSION_SECRET (shared configuration parser), STORAGE_ENDPOINT/REGION/BUCKET/ACCESS_KEY_ID/SECRET_ACCESS_KEY plus NODE_ENV and processing configuration. See RESOURCE_LIMITS for all execution defaults. Separate queue prefixes isolate API integration, browser and review. The default Redis URL is loopback-only; remote Redis is intentionally not configured by this phase.

The API can durably accept a job while Redis is unavailable. The outbox dispatcher belongs to the worker, so queued jobs wait until a healthy worker reconciles them. API health/live and health/ready establish process/database health, **not worker/queue readiness**. Confirm `PROCESSING_WORKER_READY`, systemd active state, recent worker heartbeat, Redis PONG/persistence and progressing database attempts. Sanitize journal output before sharing it.


Verified test/review prefixes must differ: `capdub-phase3a-test`, `capdub-phase3a-e2e-test` and `capdub-phase3a-review-test`. Each worker must use the database, bucket and workspace for its own prefix; sharing a prefix across databases can let the wrong worker consume-and-reject dispatches. Test workspaces are `/var/lib/capdub-phase3a/test/work`, browser `/var/lib/capdub-phase3a/browser/work`, review `/var/lib/capdub-phase3a/work`. Non-root Vitest must run with cwd `/opt/capdub-phase3a`, local config and no copied transform cache paths back to `/root`; use `--configLoader runner --fsModuleCachePath=/var/lib/capdub-phase3a/vitest-cache`. Copy the committed tests into that release only for verification; service source stays root-owned.
## Phase 3B isolation and operating boundary

Use isolated `capdub_phase3b_test`, `capdub_phase3b_e2e_test` and `capdub_phase3b_review_test` databases; private matching `-test` buckets and distinct queue prefixes. Give each worker its own private workspace and matching DB/bucket/prefix; never attach it to Phase 3A's queue/database. The measured review setup runs a non-root worker from `/opt/capdub-phase3b`, a separate loopback API `127.0.0.1:3007` and frontend `127.0.0.1:5197` serving `/tmp/capdub-phase3b-build` with `CAPDUB_API_TARGET=http://127.0.0.1:3007`; tunnel 5197 and private storage 9000 for external review. The review preview is a development fixture, not production. Migration `0005_phase3b_media_intelligence.sql` is additive; back up and select a database deliberately. Admission checks probe duration/type/config and quota; execution re-probes checksum-pinned input, budgets source+reserved output and runs fixed non-root sandboxed FFmpeg arrays. Fenced completion publishes manifests and ready artifacts. Reconciliation removes **only stale pending attempt** objects, not ready derivatives. Source/project unlink revokes results/artifact-link access without purging ready storage or decrementing used bytes. Explicit retry re-reserves released quota. Ready derivatives have no TTL; retention requires explicit review. Inspect heartbeat, DB attempts/outbox, Redis health, quota totals and artifact inventory before readiness.

Phase 3B rollback target is `rollback/phase-3a-before-3b` at `588091dcd7`. Preserve public :5180, Phase 2D :5194 and Phase 3A :5196 previews, all existing databases, storage and volume; stop **only** Phase 3B's review worker and review API/frontend at :3007/:5197. Restore Phase 3A code from a separate checkout/build while retaining migration 0005 and all objects/job/manifests. Do not destroy generated media or clear account reservations blindly. The following Phase 3A installer, namespaces and preview instructions are historical for Phase 3A, not instructions to reuse its isolation for Phase 3B.

## Migrations and backups

Select the intended isolated `_test` database explicitly, then run `npm run db:migrate` twice and `npm run db:seed`. New SQL is additive; do not migrate existing customer or Phase 2D review databases implicitly. Back up the selected database using `pg_dump -Fc` and capture checksums/restore evidence before any production change. A preflight Phase 2D review backup was made outside the repository with mode 0600; no restore or customer-data mutation is implied.

PostgreSQL jobs/outbox are durable application truth; Redis AOF is supplementary execution persistence. Back up database and private object storage according to approved policies. Preserve Redis named volume on service stop. A queue-only restore may duplicate delivery; fenced database claims/artifacts reject duplicate result writes. A database restore requires coordinated application/storage recovery and a reviewed change window.

## Verification

`tests/api/processing.test.ts` covers HTTP ownership, CSRF, idempotency and input constraints. `tests/processing/` runs real queue and probe tests as the dedicated non-root identity in a root-owned release copy. Tests refuse unscoped databases/storage/namespaces. Supply `STORAGE_CORS_ORIGINS` matching the provisioned private test bucket before `scripts/test-phase3a.sh`; the storage regression checks that origin and rejects an untrusted one. Worker integration is deliberately not silently executed as root. Browser tests need a distinct `_e2e_test` database and queue, with a worker attached to that same database.

## Safe preview and rollback

Use new loopback frontend 5196/API3006 with an independent review database/private bucket and queue. Tunnel both frontend and private storage from the workstation:

```sh
ssh -N -L 5196:127.0.0.1:5196 -L 9000:127.0.0.1:9000 root@169.58.100.91
```

Open `http://127.0.0.1:5196/`. Local file mail is ignored and sensitive; read only the test account's verification link, never publish captures or tokens. Actual listener readiness and database/bucket names are recorded in PHASE_3A_REPORT; a documented address alone is not proof it is running.

Run `node scripts/processing-health.mjs` as the service identity (with its PROCESSING_WORKSPACE_ROOT) to validate the safe private `worker-status.json` PID and heartbeat freshness. It contains no credentials; stale/missing heartbeat fails closed. The status-file timestamp updates only after successful reconciliation, so Redis/database outages must not look healthy. This supplements, rather than replaces, service/queue/database inspection.

Rollback stops **only** Phase 3A worker and new review API/frontend, optionally this project's Redis container without deleting its volume. Run the approved Phase 2D commit from a separate checkout/build output. Retain additive processing tables and all existing assets/job records; older code ignores the added tables/metadata. Never reset the shared working tree, drop databases, down-migrate, purge storage, remove unrelated containers/services, change Caddy or replace `dist/`. Do not uninstall shared FFmpeg. Removing the new launcher/profile requires stopping its worker first and explicit operator action.

## Phase 3C pipeline scheduling

The same worker process now owns pipeline scheduling. `server/pipeline/service.ts#reconcilePipelines()` runs inside the advisory-lock window on every reconciliation tick, before outbox dispatch, so one scheduler exists per database and it cannot race itself. Redis remains delivery-only; if the tick throws (for example Redis unreachable), run and stage rows are untouched and the next successful tick resumes.

Operational consequences:

- Stage jobs are created with a deterministic idempotency key derived from `run + stage + job_generation`, so a crashed or repeated admission replays the same `processing_jobs` row instead of creating a duplicate. `processing_jobs` retains its one-active-job-per-owner invariant, so independent stages are marked `ready` and admitted one at a time; parallelism is a scheduling property, not added concurrency.
- A stage left `queued` without a job row (crash between admission attempts) is reset to `ready` on the next tick rather than stalling forever.
- `PROCESSING_SOURCE_CACHE_BYTES` (default 2 GiB) and `PROCESSING_SOURCE_CACHE_TTL_MS` (default 120 s) bound the shared verified source cache under `PROCESSING_WORKSPACE_ROOT`. The cache is purged on worker start and stop and swept on each reconciliation tick. Every reuse re-checks the private object first, so a cached copy can never outlive a deleted or replaced source: a missing object is retryable `STORAGE_UNAVAILABLE`, a mismatched size/ETag is permanent `STORAGE_INTEGRITY_FAILED`.
- Worker memory/CPU/task ceilings, sandbox arguments, thread limits and the subprocess `prlimit` values are unchanged from Phase 3A/3B. No GPU is assumed or used.

Phase 3C review services (development only, new ports, never the preserved previews):

| Purpose | Listener | Database / bucket / prefix | Workspace |
|---|---|---|---|
| Review frontend | `127.0.0.1:5198` | — | — |
| Review API | `127.0.0.1:3008` | `capdub_phase3c_review_test` / `capdub-phase3c-review-test` / `capdub-phase3c-review-test` | `/var/lib/capdub-phase3c/review/work` |
| Review worker | no listener | same as review API | same as review API |

Tunnel both the frontend and private storage for external review. Health: `node scripts/processing-health.mjs` with the matching `PROCESSING_WORKSPACE_ROOT`; it validates PID plus heartbeat freshness and fails closed on a stale or missing status file.

## Phase 4B isolated consumer

The non-root media process also starts a separate `transcription-audio` BullMQ consumer. `TRANSCRIPTION_QUEUE_PREFIX` must match its database, never another preview's prefix. `TRANSCRIPTION_CONCURRENCY` defaults to 1 (range 1–8), with a queue-global cap independent of FFmpeg's media slot. PostgreSQL leases renew at `TRANSCRIPTION_HEARTBEAT_MS`; only pre-send/rejected-safe failures retry automatically. Graceful close aborts external I/O conservatively and records unknown outcomes when billing cannot be ruled out.

Verified release `/opt/capdub-phase4b`, uid `capdub-media`, workspace `/var/lib/capdub-phase4b/work`, DB `capdub_phase4b_review_test`, private bucket `capdub-phase4b-review-test`. Prefixes: `capdub-phase4b-review-test` (STT), `capdub-phase4b-review-media-test` (media). `PROCESSING_WORKER_READY` and a fresh `/var/lib/capdub-phase4b/worker-status.json` were observed; a newly queued STT run completed with one usage record. Full Phase 3 processing suites were not rerun for this repair.
