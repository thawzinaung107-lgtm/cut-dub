# Deployment and Local Development

For the current live HTTPS setup, use [ONLINE_DEPLOYMENT.md](ONLINE_DEPLOYMENT.md) and `ops/production/`. The phase-specific instructions below are historical review records.

Phase 2C checkpoint — 2026-11-27: this is local development and isolated review guidance, not authorization or evidence of a production rollout. Final review origin/API specifics and executed outcomes are maintained by the verification owner in `PHASE_2C_REPORT.md` and `PERFORMANCE_REPORT.md`.


## Local dependencies

- Node.js 22.x and npm.
- PostgreSQL 17. The local configuration uses Docker only if available; database port is bound to loopback at `127.0.0.1:5433`.
- API listens on `127.0.0.1:3001` by default.
- Vite development frontend uses `127.0.0.1:5173` and proxies `/api` and `/health` to the API.
- Existing public preview on port 5180 and its build directory are independent: do not restart it, replace its `dist/`, alter its proxy or reuse its output for Phase 2C verification.
- Development email transport writes JSON messages under `var/mail/`. This directory is ignored and contains test verification/reset links.

## Environment variables

Copy `.env.example` to `.env` without overwriting any existing file. Fill a new random `SESSION_SECRET` using `openssl rand -base64 48`. `.env` is ignored by Git.

| Variable | Required | Description |
|---|---|---|
| `NODE_ENV` | No | `development`, `test`, or `production` |
| `API_HOST` | No | Bind address; default loopback |
| `API_PORT` | No | API port; default 3001 |
| `DATABASE_URL` | Yes | PostgreSQL connection string |
| `SESSION_SECRET` | Yes | At least 32 characters; never commit |
| `FRONTEND_ORIGIN` | No | CORS origin for the web app |
| `PUBLIC_APP_URL` | No | Base URL used to construct email links |
| `SESSION_TTL_HOURS` | No | Session expiry, default 168 |
| `VERIFY_TOKEN_TTL_HOURS` | No | Verification-link expiry, default 24 |
| `RESET_TOKEN_TTL_MINUTES` | No | Password reset expiry, default 30 |
| `COOKIE_SECURE` | Production required | Must be true for HTTPS; false only for local HTTP |
| `MAIL_TRANSPORT` | No | `file` locally or `smtp` in production |
| `MAIL_FROM` | No | Sender address |
| `SMTP_HOST`, `SMTP_PORT` | SMTP required | SMTP transport endpoint |
| `SMTP_USER`, `SMTP_PASSWORD` | Optional | SMTP credentials where required |

Production startup rejects non-secure cookies and file mail transport. Never put secrets in Vite-prefixed client environment variables.

## Commands

```sh
cp .env.example .env  # only when .env does not already exist
npm install
npm run db:migrate
npm run db:seed
npm run dev:api
npm run dev -- --host 127.0.0.1 --port 5173
```

Administrator bootstrap is local and explicit:

```sh
npm run admin:bootstrap -- verified-admin@example.com
```

The command must be run with the intended `DATABASE_URL`; database credentials remain local. No network endpoint promotes roles.

Production deployment examples (future approved rollout only):

```sh
npm run typecheck:server
NODE_ENV=production npx vite build --outDir /tmp/capdub-phase2c-build
NODE_ENV=production COOKIE_SECURE=true MAIL_TRANSPORT=smtp npm run start:api
```

The separate output path is mandatory for Phase 2C review; do not run an unqualified build that writes the preview's `dist/`. A production frontend build does not require running a local review API in production mode: local HTTP review uses explicitly isolated test/development settings and file mail, while a real production API must enforce secure cookies and SMTP. Use an approved supervisor/private network/TLS setup only when deployment is separately authorized. Phase 2C installs no system unit, changes no Caddy rule, publishes no new public API and provisions no infrastructure.

## Readiness and ports

- `GET /health/live` checks process availability.
- `GET /health/ready` executes a database query and returns 503 if unavailable.
- Bind PostgreSQL only to loopback for local development. Never expose 5432/5433 publicly.
- Production requires TLS at the approved existing edge but that edge is outside this change.

## Historical Phase 2A rollback guidance (retained at 2026-11-27 checkpoint)

1. Stop only the Phase 2A API process and frontend dev process started for this branch.
2. Revert application deployment to the prior static frontend release.
3. Keep the additive identity schema and data unless an approved privacy/decommission request requires deletion.
4. Restore from a verified backup before any production schema/data rollback.
5. For the local isolated database only, inspect `docker inspect capdub-phase2a-postgres` and confirm its volume/data ownership before removing that named container/volume. Do not run broad `docker prune` or database reset commands.
6. Preserve the Phase 1 baseline commit `5ee68f6` and documentation commit `bfd5776` as rollback references.

## Historical Phase 2B isolated verification (retained at 2026-11-27 checkpoint)

Phase 2B recorded no production rollout and preserved the 5180 preview and its `dist/`; its build output was `/tmp/capdub-phase2b-verification-build`. Its separate databases were `capdub_phase2b_test` and `capdub_phase2b_e2e_test`, with temporary API/frontend at 3002/5182. These are historical settings, not the current Phase 2C review addresses; current Playwright configuration has separate isolated ports.

Set `DATABASE_URL` to an isolated database ending `_test`, and a test-only `SESSION_SECRET` (≥32 characters), then run:

```sh
npm ci
npx playwright install chromium
bash scripts/test-phase2b.sh
# Set DATABASE_URL to a separate database ending _e2e_test for browser checks:
bash scripts/test-phase2b.sh --e2e
```

The script applies migrations twice to exercise migration-journal replay, seeds roles, checks server/frontend types, runs all API regressions and builds outside preview output. Browser runs start fresh servers per viewport so loopback requests do not exhaust the production 120/minute limiter. Direct `npx playwright test --project=desktop` etc. are also supported with the same environment. Playwright refuses an unscoped non-test database and reusing an existing server. Test mail, HTML reports and traces are ignored.

For local development against a separately selected database, apply `npm run db:migrate` to that URL, seed roles, then start the API and Vite. `CAPDUB_API_TARGET` overrides Vite's backend proxy for isolated development; default remains 3001. `MAIL_DIR` controls local capture path. These are server/dev-only values, not public credentials.

Rollback: stop only Phase 2B-owned development/test processes; run the verified Phase 2A application from `7e6ad53033` in a separate checkout/build target. Leave additive Phase 2B tables and data intact; old auth code ignores them. No destructive down migration is supplied. Back up the selected database before any separately approved schema removal. Do not drop the shared container or databases, reset migrations, prune Docker or change Caddy. Local recovery entries can be explicitly discarded by their owner; they contain no media or credentials.

## Phase 2C isolated verification and safe review — 2026-11-27

Supply an isolated `DATABASE_URL` ending `_test` and a test-only `SESSION_SECRET` of at least 32 characters without changing existing environment files. Create/select the intended test database before running migrations; never point this workflow at customer data.

```sh
bash scripts/test-phase2c.sh
# Browser checks require a separate DATABASE_URL ending _e2e_test:
bash scripts/test-phase2c.sh --e2e
```

The script applies migrations twice, seeds roles, checks server/frontend types and localization, runs API regressions and writes production frontend output only to `/tmp/capdub-phase2c-build`. Optional browser mode exports `CAPDUB_E2E_BUILD=/tmp/capdub-phase2c-build`; Playwright then serves that compiled output with Vite preview and fresh isolated API/frontend processes for six viewport projects. Direct Playwright runs can select another compiled directory through `CAPDUB_E2E_BUILD`; unset uses development Vite. Production review needs a working same-origin API proxy: never serve API requests as SPA fallback HTML or expose file-mail links/database credentials publicly.

The final integrated review at `http://127.0.0.1:5192` serves `/tmp/capdub-phase2c-delivery-build`, proxying the real API at `127.0.0.1:3004`. Includes final contrast, tour focus and phone project-menu corrections. Six-viewport outcomes combine completed production regressions and focused reruns as recorded in PHASE_2C_REPORT; they are not one uninterrupted run. Keep output immutable while serving it. Bind listeners to loopback, align `PUBLIC_APP_URL`/`FRONTEND_ORIGIN` with the review origin and preserve the separate 5180 service. Do not change Caddy.

Use a relative ignored mail directory such as `MAIL_DIR=var/phase2c-mail`. FileMailer joins the configured value to the process working directory; a leading slash does not provide the intended independent `/tmp` destination. The current review mail is actually under project-relative `tmp/capdub-phase2c-review-mail`. Treat captured verification/reset links as sensitive; do not recommend an absolute `MAIL_DIR` or publish its contents.

Ship `public/fonts/` WOFF2 assets and both SIL OFL 1.1 notices, plus the actual original `/brand/david-logo.jpg`; remote font/CDN availability is not required. Preferences use the existing database and authenticated CSRF boundary, not browser-only completion. Apply the additive preference migration only to the deliberately selected database. No storage buckets, upload services, queue/FFmpeg/Remotion workers, providers or billing are part of this checkpoint.

Rollback stops only Phase 2C-owned review/test processes and restores a separately built approved earlier application. Keep additive preferences/project/auth schema and records intact; no destructive down migration or automatic cleanup is authorized. Activity/idempotency retention remains a proposal in ARCHITECTURE, with no purge enabled. Local recovery may contain sensitive script text despite excluding media/credentials; owner-scoped storage is not encryption. Do not delete browser entries or server records as part of deployment review.

## Phase 2D isolated storage and review

Use the existing repository; do not recreate it, overwrite `.env`, replace `dist/`, restart port 5180 or modify Caddy/unrelated services. Select new Phase 2D databases deliberately; the original `capdub` database only has the auth schema. Phase 2D migrations are additive and do not authorize migrating older environments without selecting them explicitly.

Local verification uses private loopback S3-compatible storage with random credentials held in a root-only runtime file outside source. Storage endpoint, region, bucket, access key ID, secret, URL expiry, per-type size/quota and multipart settings are documented in `.env.example` and MEDIA_STORAGE. Never use `VITE_*` for secrets. Bucket setup requires explicit confirmation, a loopback endpoint, test mode and a bucket ending `-test`; production R2 setup is a separate operator procedure in R2_CONFIGURATION.

The planned integrated Phase 2D review is frontend `127.0.0.1:5194` → API `127.0.0.1:3005`, separate `capdub_phase2d_review_test` and a dedicated private review bucket. Actual readiness/process instructions and artifacts are recorded in PHASE_2D_REPORT after execution. Direct browser uploads need an additional storage tunnel, not just the frontend:

```sh
ssh -N -L 5194:127.0.0.1:5194 -L 9000:127.0.0.1:9000 root@169.58.100.91
```

Open `http://127.0.0.1:5194/`. Keep the exact origin aligned with API CORS, storage CORS and verification email links. Relative ignored `var/phase2d-mail` captures local verification/reset links; no real mail is sent, and tokens must not be published. Review is not a production deployment or persistent system service.

Rollback reference: branch `rollback/phase-2c-before-2d` at approved `f5ce95a57935a679275e0832164385f1f94317b1`. Stop only Phase 2D-owned review processes, run a separate Phase 2C checkout/build and retain all additive database/media/storage data. Never drop shared databases, prune Docker, purge buckets, reset the working tree or erase recovery entries. Any physical cleanup or destructive schema removal requires separate approval and a verified backup.


## Phase 3A isolated processing services

Development provisioning and precise start/stop/health/backup/rollback commands are in PROCESSING_WORKER. Redis is dedicated loopback6386 with persisted AOF/noeviction; worker is dedicated non-root capdub-media under a restricted systemd unit. `ops/phase3a/` records Redis container, sandbox AppArmor profile and service limits; installation does not overwrite secrets or start/migrate implicitly. FFmpeg/FFprobe existing binaries are reused; no unrelated service or host-wide user-namespace setting is changed.

New review frontend5196/API3006 must use independent Phase3A database/bucket/queue and separate `/tmp/capdub-phase3a-review-build`; retain 5180/dist and Phase2D5194/API3005 untouched. Tunnel frontend plus storage9000. The authoritative actual running topology and executed migration/preview checks are in PHASE_3A_REPORT. Stop only Phase3A services for application rollback to876ec381; retain all additive tables and data. No production deployment, destructive down migration or automatic customer-media cleanup is authorized.

## Phase 3B isolated review and rollback

Phase 3B extends the worker with FFmpeg-derived analysis and private generated objects, but does **not** imply a production or preview deployment. Preserve public :5180, Phase 2D :5194 and Phase 3A :5196; create any Phase 3B review listener only on a new loopback port with its own API, database, bucket, Redis prefix, worker workspace and out-of-tree build. Test identities are `capdub_phase3b_test`/`capdub_phase3b_e2e_test`, buckets `capdub-phase3b-test`/`capdub-phase3b-e2e-test`, matching prefixes; never share a worker prefix across databases. Review identity/port and readiness remain pending observation. Apply `0005_phase3b_media_intelligence.sql` only to explicitly selected isolated databases after the appropriate backup, not to preserved previews/customer instances. To roll back, stop Phase 3B-owned services only and run the Phase 3A checkpoint `588091dcd7` (`rollback/phase-3a-before-3b`) from an independent checkout/build. Preserve migration data, source/generated objects, Redis volumes and existing previews; no down migration, bucket purge, broad restart or destructive reset. See PROCESSING_WORKER and PHASE_3B_REPORT.

## Phase 3C isolated processing services

Phase 3C adds no production deployment. It adds one durable orchestration layer over the existing worker, so operational provisioning is unchanged: the same non-root `capdub-media` service, the same loopback Redis, the same private storage, the same systemd/cgroup limits and the same sandbox. Only migration `0006_phase3c_pipeline_workflow.sql` and two optional environment variables are new (`PROCESSING_SOURCE_CACHE_BYTES`, `PROCESSING_SOURCE_CACHE_TTL_MS`).

Isolation identities for this phase:

| Purpose | Database | Bucket | Queue prefix | Workspace |
|---|---|---|---|---|
| API/worker tests | `capdub_phase3c_test` | `capdub-phase3c-test` | `capdub-phase3c-test` | `/var/lib/capdub-phase3c/test/work` |
| Browser e2e | `capdub_phase3c_e2e_test` | `capdub-phase3c-e2e-test` | `capdub-phase3c-e2e-test` | `/var/lib/capdub-phase3c/browser/work` |
| Manual review | `capdub_phase3c_review_test` | `capdub-phase3c-review-test` | `capdub-phase3c-review-test` | `/var/lib/capdub-phase3c/review/work` |

Preserved previews that Phase 3C must not disturb: public `:5180`, Phase 2D `:5194`, Phase 3A `:5196`, Phase 3B `:5197`. Phase 3C review uses `127.0.0.1:5198` (frontend) and `127.0.0.1:3008` (API) with its own worker. Tunnel the frontend and the private storage port:

```sh
ssh -N -L 5198:127.0.0.1:5198 -L 9000:127.0.0.1:9000 root@<host>
```

The review bundle is a development artifact built outside `dist/`; it is not a production release and must never replace `dist/` or a preserved preview.

### Apply the migration

```sh
export DATABASE_URL="postgresql://.../capdub_phase3c_test"
npm run db:migrate     # apply
npm run db:migrate     # idempotent replay
```

Apply only to an explicitly selected isolated database after a backup. The migration is additive; do not run it against the Phase 2D review database or any database holding customer data without the approved change window.

### Rollback

Stop only Phase 3C-owned processes (review API `:3008`, review frontend `:5198`, Phase 3C review worker) and restore the approved Phase 3B code from a separate checkout at `8ad75fb07ee00d587a0af0e51c4f04b0bfe89a6a`. Keep migration `0006`, all pipeline runs/stages/events/manifests, all processing jobs, ALL original and generated objects, and every account reservation. Older code that ignores the new tables does not make generated media safe to delete. Never drop pipeline tables, purge buckets, prune Docker volumes or reset the shared working tree as part of an application rollback.

## Phase 4B local review only

Corrected playable frontend `127.0.0.1:5201` proxies API `127.0.0.1:3009`; local mock STT is `127.0.0.1:9010`. Use database `capdub_phase4b_review_test`, private bucket `capdub-phase4b-review-test`, STT prefix `capdub-phase4b-review-test`, media prefix `capdub-phase4b-review-media-test`, non-root release `/opt/capdub-phase4b` and workspace `/var/lib/capdub-phase4b/work`. Final supervised services are `phase4b-playable-web`, `phase4b-playable-api-final`, `phase4b-review-worker-final`. Tunnel 5201 and storage9000 for review; signed media URLs expire. Preserve prior preview processes. Application rollback uses `rollback/phase-4a-before-4b` and retains additive migrations0008/0009 and all data. This is not production deployment.
