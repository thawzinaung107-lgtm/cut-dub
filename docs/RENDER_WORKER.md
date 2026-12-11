# Phase 5 render worker

## Runtime and startup

Run the API and render worker from the same application release and dependency lockfile. Apply migrations through `0014_phase5_render_integrity.sql` with `npm run db:migrate` before starting the new API. Existing revisions with no recoverable snapshot return `COMPOSITION_RESAVE_REQUIRED`; open and save those compositions again.

The worker needs Node, private PostgreSQL/S3 credentials, a dedicated loopback Redis queue, a writable private local workspace, `/usr/bin/ffprobe`, and the Remotion headless browser with its Linux libraries. Remotion renderer, bundler, Player and core are all exactly 4.0.549. Preinstall the browser during image preparation:

```sh
node --input-type=module -e 'import {ensureBrowser} from "@remotion/renderer"; await ensureBrowser()'
npm run worker:render
```

Start the second command as a dedicated non-root account from the repository/release root. `server/render/index.ts` refuses UID 0. Grant that account access to the configured workspace and dependency/browser files. Do not expose its workspace or ephemeral media server through the frontend web server. Source object-storage credentials remain server-side.

Configuration is in `.env.example`:

| Variable | Meaning |
|---|---|
| `RENDER_REDIS_URL` | Loopback `redis://` or `rediss://` connection; falls back to `PROCESSING_REDIS_URL`, then `redis://127.0.0.1:6386` |
| `RENDER_QUEUE_PREFIX` | Dedicated environment prefix, default `capdub-phase5` |
| `RENDER_WORKSPACE_ROOT` | Private writable directory, default repository-relative `var/render-work` |
| `DATABASE_URL`, `STORAGE_*` | Existing database and private S3-compatible adapter configuration |

The fixed queue name is `video-render`. Use a distinct prefix/database/bucket for tests and staging. Redis is a transport; PostgreSQL is authoritative. Do not start an old API/worker release against newly created composition engine versions it does not support.

## Execution and recovery

A composition save is an optimistic revision write. It pins owner-authorized original video artifacts and one immutable measured voice version. Export is deduplicated by project + composition revision. One active export per owner is admitted under a database advisory lock. Retrying a failed/cancelled job requires fewer than three claimed attempts and no other active export for that owner.

The transactional outbox carries the job's generation. Startup and five-second reconciliation dispatch queued work, repair missing Redis deliveries and recover expired database leases. Global BullMQ concurrency is one across workers using the same queue prefix. Database claims atomically increment attempts and create a unique lease token, attempt record and prospective output key. Heartbeats run every five seconds against a 60-second lease. Progress is sampled from Remotion and persisted on heartbeat.

Publication requires the same unexpired lease, no cancellation, a live unarchived project and an atomic media-quota charge. Stale workers cannot publish. An interrupted attempt is marked interrupted and requeued with a new generation until the third attempt; exhausted jobs fail. Ordinary encoder/storage failures become durable failed jobs and require user retry. Queued cancellation is immediate; active cancellation is observed on heartbeat and aborts rendering. SIGINT/SIGTERM abort active work and close the queue; a hard kill is recovered after lease expiry.

Output keys are `final/renders/{jobId}/{attemptToken}` without an extension. Downloads specify `video/mp4` and attachment disposition. `render_outputs` deliberately has no project/user foreign key, allowing cleanup after parent rows are removed. Every five seconds cleanup considers at most 20 records older than two minutes, preserving valid active leases and completed outputs whose project still exists. It deletes orphan/abandoned objects and releases accounted quota exactly once in the database. Completed outputs in Trash remain retained for project restore. No automatic age-based retention is enabled.

Normal success, failure and cooperative cancellation remove the local attempt directory and close its loopback server. Abrupt process termination may leave `job-*` directories. Operators should stop the worker, confirm no renderer remains, and inspect/remove only abandoned attempt directories beneath the configured render root. There is no automatic local-directory sweeper in this release.

## Limits and monitoring

| Guard | Value |
|---|---|
| Timeline | 30 FPS; 108,000 frames maximum (one hour) |
| Inputs | 3 GiB aggregate pinned inputs per attempt |
| Free disk preflight | Pinned inputs + 2 GiB available |
| Output | 1 GiB maximum, validated before upload |
| Worker deadline | Abort requested after 30 minutes |
| Attempts / concurrency | Three claimed attempts; one render per owner; one renderer per queue |
| Remotion frame/browser operations | 60-second operation timeout; concurrency one |
| Output validation | H.264/AAC, selected dimensions, 30 FPS, exact video frame count, duration within 100 ms |

These are admission/output limits and cooperative deadlines, not an operating-system disk/memory isolation guarantee. Chromium/FFmpeg transient files can consume additional disk before final output validation. Provision a dedicated container/user with explicit host memory/CPU/disk/network budgets before production. A Node abort cannot forcibly bound every bundling/browser-startup operation. Source media decoding is not the processing worker's bubblewrap sandbox. Test evidence does not certify hostile media isolation, maximum-length capacity or load performance.

Monitor oldest queued jobs/outbox rows, lease expiry, job errors, attempt counts, orphan records, quota totals, workspace free space and container process-tree resource usage. The manifest's `peakRssBytes` is the Node process's cumulative maximum RSS, **not** Chromium/FFmpeg process-tree memory. `/health/ready` checks PostgreSQL only; use a synthetic private render to assess the entire render/storage/Redis path.

Private download endpoints are authenticated and owner-scoped, including privileged users. Signed URLs are bearer links valid until the storage expiry; someone who receives a copied valid link can use it until expiration. Permission checks do not revoke already issued links. Require TLS, private buckets, correct CORS and short URL lifetimes in production. The local Moto S3 emulator does not certify real-provider signature expiry or public-access protections.

## Verification and rollback

Use an isolated database ending in `_test`, explicit local test storage and dedicated Redis prefix. With those values supplied privately:

```sh
node --env-file=/tmp/opencode/capdub-phase5.env node_modules/vitest/vitest.mjs run tests/render
npm run typecheck:server
npm run build
node scripts/check-localization.mjs
```

The environment-file path above is a local session fixture, not a shipped credential file. `tests/render/browser.test.ts` starts disposable API/Vite/browser instances, generates a real video fixture and downloads an MP4. Tests leave reviewable ignored artifacts under `var/phase5-evidence/` and remove their database/object-storage fixtures. Consult `PHASE_5F_REPORT.md` for the full executed regression selection and outcomes.

For application rollback, stop the new worker and use the prior application release while retaining the additive schema, composition revisions, render history and object keys. Do not drop tables or manually decrement quota to roll back application code. Reconcile active leases and orphan artifacts with the matching worker version before deleting any recorded outputs.
