# Phase 3A — Media Processing Foundation

## Scope, authorization and rollback checkpoint

Approved scope is Phase 3A only, from verified exact HEAD `876ec381dcf32f028ce87eb800a40be52ba30b34` (Phase 2D). Initial working tree was clean on `feat/phase-2d-media-storage`. Created `rollback/phase-2d-before-3a` at that checkpoint and working branch `feat/phase-3a-processing-foundation`. Final implementation/report hashes are returned in delivery rather than attempting a self-referential report hash.

No Phase 3B scene detection, extraction, thumbnail/proxy generation, AI transcription/translation/voice, Remotion/final rendering, billing or production deployment is authorized or implemented. Existing user data, source media, environment files, public preview5180/dist, Phase2D review5194/API3005 and unrelated services are preserved. A mode-0600 preflight pg_dump of the existing Phase2D review database was made outside source; no restore or destructive migration was performed.

## Preflight evidence

| Item | Observed |
|---|---|
| CPU/RAM | 4 vCPUs;7,941 MiB total;5,643 MiB available;no swap |
| Disk | 74 GiB free at initial preflight |
| Existing PostgreSQL | PostgreSQL17.12 container, loopback5433 |
| Existing object store | RustFS1.0.7 private local service, loopback9000;768MiB/1.5CPU cap retained |
| Existing previews | public0.0.0.0:5180; Phase2D loopback5194→3005 retained |
| Baseline API | 39/39 passed before implementation, original API suite |
| Baseline storage | 6/6 passed against new private capdub-phase3a-test bucket |
| Baseline browser | All11 existing desktop scenarios passed on immutable Phase2D source/build:7 established project/localization +4 media scenarios |

Baseline setup failures are retained honestly: initial API run exceeded a too-short combined command timeout; subsequent single-worker full API run passed39. A separate auth diagnostic revealed missing exact `var/test-mail` configuration; corrected test-only mail path. Storage first omitted required STORAGE_CORS_ORIGINS; corrected environment and original6 passed. No production rate limit was weakened. Browser baseline uses an immutable source snapshot, so implementation edits could not change its exercised code.

## Installed/reused software and licensing

| Component | Version/evidence | License considerations |
|---|---|---|
| Node/npm |22.23.4/10.9.9, existing |Node ecosystem notices retained |
| FFmpeg/FFprobe |6.1.1-3ubuntu5, existing distro build |GPL-enabled binary; distribution/linkage/patent review needed; package copyright retained |
| bubblewrap |0.9.0-1ubuntu0.3, newly installed |LGPL-family upstream notices; namespace tool, not malware scanner |
| util-linux/prlimit |2.39.3-9ubuntu6.6, existing |Component-specific package notices |
| Redis |7.4.12, dedicated pinned image |7.4 uses RSALv2 or SSPLv1, **not BSD/open-source-by-default**; review commercial/service use before production |
| BullMQ |6.7.10 |MIT; only ordinary OSS package installed, not commercial BullMQ Pro |
| ioredis |6.1.0 |MIT |
| PostgreSQL |17.12, existing |PostgreSQL license |

Redis image digest: `sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe`. Redis licensing primary source: https://redis.io/legal/licenses/ (7.4 dual-license version table). Fixtures are original generated color/sine media dedicated to CC0; no customer or third-party copyrighted media used.

## Implemented architecture

- PostgreSQL durable jobs, attempts, events, unique JSON probe artifacts and transactional outbox. Owner-scoped replay and partial active-user uniqueness; database lease fencing and atomic output/asset commit.
- Separate non-root TypeScript media worker; real Redis/BullMQ dispatch/reconciliation; bounded retries/backoff, cancellation, total deadline, heartbeat, stalled/crash recovery and graceful shutdown.
- Real FFprobe container/stream metadata, nullable absent values, rotated/VFR/multi-audio handling and provisional120-minute duration policy. No fabricated duration or decoder-safety claim.
- Session/CSRF/owner-protected processing creation/list/status/results/cancel/retry, including no Admin/SuperAdmin private-project bypass.
- Compact English/Myanmar media-library status/controls and verified metadata, bounded authenticated polling, no project/autosave redesign.
- Dedicated systemd identity/cgroup, private workspaces, fixed argument arrays, restricted subprocess filesystem/network namespaces, bounded output/CPU/time/memory/files and safe cancellation propagation to storage streaming.

## Infrastructure changes and security boundaries

Only project Redis, non-login capdub-media identity, private runtime/release directories, project worker unit and narrow custom-launcher AppArmor profile were added. Distro bwrap initially failed non-root network namespace setup under Ubuntu AppArmor. The project-specific root-owned launcher `/usr/local/libexec/capdub-phase3a-bwrap` was given its own userns-allowing profile; no global AppArmor/sysctl restriction was relaxed. Actual non-root FFprobe version execution inside private namespaces succeeded after mounting runtime linker alternatives/cache read-only.

Redis is loopback-published6386 with AOF everysec/noeviction/maxmemory192MiB inside a256MiB/0.5CPU container. Host vm.overcommit_memory remains0; Redis persistence warning is recorded, not suppressed via global changes. Worker systemd aggregate memory budget2GiB/high1.5GiB, CPU150%, no swap, TasksMax64; probe per-process limits supplement it. The filesystem sandbox exposes runtime /usr but not host home/configuration/credentials. No complete decoder sandbox, malware scanner or production IAM certification is claimed.

## Verification evidence

Pre-implementation baseline was39/39 API,6/6 RustFS storage and11/11 existing desktop-browser scenarios. Final API+storage regression run passed54/54. Server TypeScript, frontend TypeScript and the seven-namespace EN/MY parity checker passed; checker reported510 matching English/Myanmar keys,0 errors and one pre-existing non-UI literal warning for `noopener noreferrer`. Production dependency audit found0 vulnerabilities. Production Vite build succeeded into `/tmp/capdub-phase3a-delivery-build`; original `dist/` and :5180 were not modified.
Real Redis/BullMQ + FFprobe worker tests passed17/17 as non-root `capdub-media` against isolated PostgreSQL/RustFS/Redis after correcting release-only working-directory cache references, subprocess process allowance and test fixture contracts. Coverage observed real media metadata, translated status UI by browser, idempotent owner boundaries, active-job uniqueness, duplicate execution fencing, automatic retry/exhaustion/manual retry, running cancellation, OS `SIGKILL` crash/stalled-attempt recovery, actual Redis TCP interruption with intact PostgreSQL outbox/reconnect, queue reconciliation, stream timeout/cancel, truncated/corrupt/unsupported media, duration/disk/quota/output limits, storage authorization/integrity, and temp cleanup.

The real processing browser scenarios passed4/4 on desktop+mobile: actual WAV upload→queue→FFprobe metadata→EN/MY switch, and shallow-signature-accepted corrupt WAV→permanent failed state/no retry. The earlier failure fixture was the valid original WebM, which FFprobe correctly completed; the test now uses an actually corrupt generated WAV. Earlier misconfigured test credentials and inactive/incorrectly shared worker namespaces caused403/queued timeouts; those failed attempts are not passing evidence. Original six-viewport browser regressions are run separately and recorded below.

The current final-build processing browser rerun passed4/4 desktop/mobile cases with a separate output directory and the matching non-root browser worker. Earlier port-3003 contention came from starting the processing UI run while the existing-browser matrix already owned Playwright's web server; the separated rerun passed without relaxing `reuseExistingServer` or sharing test API servers.

The combined66-case existing browser run exposed a source-verification timing gap after reload at1024×768: persisted source was selected, but Continue could be clicked before the asynchronous authenticated asset check finished, showing an incorrect source-required error. Continue is now disabled only during that pending verification window; server ownership/source validation remains authoritative. The focused final-build regression passed2/2 at1024×768 and768×800.

Bounded real-job measurement using generated116,369-byte MP4:915.2ms completed; worker RSS118,980KiB idle/142,632KiB sampled peak (116.2/139.3MiB); workerCPU0.16s and waited childCPU0.01s. Temp0→116,369→0bytes;26 concurrent readiness responses all200, max67.7ms. Redis used2,473,776bytes with peak2,585,712bytes in that snapshot; AOF/write status ok. Later worker cgroup MemoryPeak150,904,832bytes (143.9MiB). These values cover different boundaries/instants; they are not a production benchmark.

Bounded 64MiB/short CPU pressure cgroup script completed with readiness200; response was ~1.9s and the workload made one sample only. It was an intentionally brief CPU/memory sample; no sustained responsiveness or throughput assertion follows. Existing previews :5180/:5194 continued returning HTTP successfully. Measurements JSON remains ignored outside source.

Static verification includes server/frontend types, localization (7 namespaces,510 matching EN/MY keys,0 errors,1 pre-existing non-UI warning), production audit0 vulnerabilities and out-of-dist build. An earlier combined API/storage regression passed54/54. The final separate API suite passed47/47 (39 prior+8processing) and RustFS storage passed7/7. Migrations/seed replay succeeded on all three new isolated databases; original capdub journal1 and Phase2D review journal4 unchanged.

During final isolated API/storage rerun,53/54 passed before the storage CORS case rejected an omitted `STORAGE_CORS_ORIGINS` test setting. After setting the exact configured origin, that case passed1/1. The repeatable Phase3A test script now requires this setting explicitly; this was test configuration, not an application CORS bypass or production rate-limit change. The current non-root processing integration rerun passed17/17.

The final six-viewport existing-browser matrix passed65/66; the one desktop duplicate-response scenario encountered a missing Playwright trace artifact (`ENOENT` during browser-context close), not an assertion failure. Repeating that same scenario alone with an independent output directory passed1/1. The concurrent project API idempotency case returned two lock-timeout503 responses during the combined run (53/54), then passed1/1 in isolation. These are not represented as a clean combined run; under the combined resource load, the 250ms existing project lock timeout can produce `MEDIA_BUSY`. No production rate limit or project transaction semantics were changed to mask it.

Final checks after the last script/report changes: `bash -n` for installer/test harness, server and frontend TypeScript, EN/MY localization, Vite production build and `npm audit --omit=dev --audit-level=moderate` passed. The separate API47/47, storage7/7, non-root processing17/17 and processing browser4/4 checks passed; tablet source-reload2/2 and isolated desktop delayed-response1/1 also passed. The full existing browser matrix remained65/66 due to the trace-file `ENOENT`; no 66/66 claim is made.

An actual `docker stop/start capdub-phase3a-redis` fault drill accepted durable job`c5a58c7f-fcb1-4b57-bc10-a65763b98026` while Redis was stopped (queued), then reconciled/completed it exactly once after restart. Result:1second mpeg4 video,640×360,24fps,930952bps,116369bytes, no audio; absent rotation/sample rate/channels stayed null. Representative earlier measured completed job:fd568175-1e73-4b5e-ad5b-053b402e3c93. JSON metadata artifacts are unique and no new media outputs are generated.

Actual listener topology: preserved public preview5180 and Phase2D loopback5194/API3005; new loopback5196→API3006; existing PostgreSQL5433, RustFS9000; new loopback Redis6386. The independent review worker has no HTTP listener and runs as capdub-media in its limited systemd service. Review DB/bucket/prefix:capdub_phase3a_review_test/capdub-phase3a-review-test/capdub-phase3a-review-test. Browser DB/bucket/prefix use their own e2e-test identities. Review frontend startup must set `CAPDUB_API_TARGET=http://127.0.0.1:3006`; the initial omitted proxy setting failed sign-in honestly and was corrected. Manual real Chromium390×844 review displayed actual completed video metadata and EN/MY controls with338px card width and no document overflow. The separately built review preview at5196 was restarted and its HTTP200/public landing surface inspected after resume, without touching5180/5194.

## Additive migration execution

`npm run db:migrate` ran twice followed by role seeding for each new `capdub_phase3a_test`, `capdub_phase3a_e2e_test` and `capdub_phase3a_review_test`. All succeeded; each journal contains five migrations. Read-only inventory confirmed original `capdub` still has one migration and existing `capdub_phase2d_review_test` still has four. No existing application/customer database was migrated or reset.

## Known operational limits

Single-host, single-worker development configuration is not HA or a production throughput benchmark. Tiny deterministic generated fixtures do not establish2GiB/120-minute/full-decode capacity. No production R2 request, antivirus scan, formal exploit-resistance audit, production TLS/SMTP rollout, customer-data retention/purge or production deployment was performed. Native original browser playback remains codec-dependent. Redis development loopback access is unauthenticated and not a public deployment template; least-privilege provider credentials/ACLs, legal licensing review, backups/restore drills and monitoring need an approved production plan.

## Review and rollback

Operational start/stop/config/health/backup/rollback commands are in PROCESSING_WORKER. Review uses separate loopback5196→3006 and private storage9000; tunnel both frontend and storage. Do not use or replace the preserved5180 or5194 previews. Stop only new Phase3A processes/worker and optionally its Redis without deleting volume; build approved876ec381 in a separate checkout/output. Retain additive schema/jobs/assets and all user data. No destructive down migration, bucket purge, shared-working-tree reset or unrelated-service restart is part of rollback.

Stop after Phase 3A; new approval required for every later phase.
