# Cap & Dub Testing Plan

## Current state

Phase 2C checkpoint: 2026-11-27. Frontend/server typechecks and localization passed (six namespaces, 355 EN keys matching MY, zero errors/warnings). All 21 API integration tests passed. All 42 unique Playwright scenario/viewport combinations have passing production-artifact executions across the six required sizes, combining completed runs and targeted reruns after fixes, not one uninterrupted run. The final tour Help-focus assertion passed at all six sizes; both phone lifecycle suites passed after the bottom-menu correction. Exact provenance, earlier failures, screenshot inspection and limits are recorded in PHASE_2C_REPORT and PERFORMANCE_REPORT.

## Historical Phase 2A executed checks (record retained at 2026-11-27 checkpoint)

- Strict backend TypeScript check: passed.
- Production frontend build: passed.
- PostgreSQL 17 initial migration and role seed: passed on isolated database `capdub` bound only to `127.0.0.1:5433`.
- Auth API integration suite: 5 tests passed against the isolated PostgreSQL database and file mail capture. Covered duplicate normalized email, verification, login/logout, generic invalid credentials, session persistence, expiration/revocation, password reset, CSRF, rate limits, and User/Admin/Super Admin route boundaries.
- Browser smoke: desktop registration, mail-link verification, login, reload-preserved session, profile update, and logout passed. Mobile profile view at 390x844 had no horizontal document overflow.
- The browser reported cancelled Padauk font fetches during navigation; no application JavaScript errors were observed. Repeat visual verification with network-idle font loading before release.

At the Phase 2A checkpoint its browser scenario was interactive, not committed automation. Phase 2B subsequently added committed Playwright coverage.

## Historical Phase 2B verification (record retained at 2026-11-27 checkpoint)

`tests/api/auth.test.ts` and `tests/api/projects.test.ts` run serially under `vitest.config.ts` against isolated `_test` databases only. Phase 2B recorded ten project tests plus five auth tests passing, including migration replay/constraints, literal substring filters, sorting/pagination, persisted state, revision restore/latest-30 retention, concurrent idempotent create/duplicate and competing expected revisions. These are historical counts, not the current total. No database mock is used.

Phase 2B committed `tests/e2e/projects.spec.ts` for real API/PostgreSQL lifecycle, wizard/editor reload, save failure/retry, offline recovery, concurrent-tab conflicts and delayed response races. It originally targeted five viewports; current Phase 2C configuration adds 1024×768 for six. Historical executed outcomes remain in `PHASE_2B_REPORT.md`, not an assertion that current browser regressions have all passed.

The script requires externally supplied DATABASE_URL and test-only SESSION_SECRET; it applies migrations twice, seeds roles, checks types, runs integration tests and builds outside preview `dist/`. No customer database is used. Fault-injected save requests intentionally abort or delay HTTP traffic; successful cases still use real API/PostgreSQL writes. See PHASE_2B_REPORT for final executed counts and limitations.

## Phase 2C repeatable verification — 2026-11-27

Set an isolated `DATABASE_URL` ending `_test` and test-only `SESSION_SECRET`; run `bash scripts/test-phase2c.sh`. The script applies migrations twice, seeds roles, runs server/frontend typechecks, the localization AST/parity checker, API integration tests and a production Vite build to `/tmp/capdub-phase2c-build`. Never use default `dist/` for this review or overwrite/restart the public 5180 preview.

For browser runs use a separate database ending `_e2e_test` and `bash scripts/test-phase2c.sh --e2e`. The script exports `CAPDUB_E2E_BUILD=/tmp/capdub-phase2c-build`, so Playwright serves the compiled production output with Vite preview. Direct Playwright runs accept an optional `CAPDUB_E2E_BUILD` output directory; leaving it unset retains development Vite mode. Scenario groups use fresh servers at six projects: 1440×900, 1280×720, 1024×768, 768×800, 390×844 and 360×740. `playwright.config.ts` owns isolated loopback test processes and refuses existing-server reuse; these are distinct from the stable review service. Reports, mail and traces are test artifacts, not customer data.

Review targets: both locales across public/auth/dashboard/wizard/editor; local signed-out preference, database authenticated preference and reload; locale switch preserving dirty script/route/step; tour next/back/skip/finish/replay, focus/keyboard/reduced motion and persisted completion; preferences authentication/CSRF and concurrent locale/tour updates; real auth lifecycle, owner privacy, project mutations, autosave retry/recovery/conflicts and navigation guards. Check local font requests/licenses and original-logo rendering without remote font dependencies.

Static localization checks validate six namespace/key and interpolation parity and reject specified raw JSX/accessibility literals. Warning review and visual linguistic review remain necessary; static success does not prove every dynamic state is translated. Lazy-route bundle sizes, network/runtime observations and screenshots require actual measurement, not estimates. The verification owner records precise review origin/API/database setup and final results in the reports.

Final review is loopback 5192 → API 3004, serving `/tmp/capdub-phase2c-delivery-build` with contrast/focus/mobile-menu corrections. Desktop/laptop/tablet-landscape production scenarios completed on the preceding immutable build; final tour assertions were rerun on the focus-corrected artifact. Portrait tablet completed its seven scenarios; phone scenarios run on the final menu-corrected artifact. Exact outcomes belong in PHASE_2C_REPORT. Never rebuild active output or change the separate 5180 preview during verification.


## Phase 2D execution contract

Use new isolated `_test`/`_e2e_test` databases and an explicitly selected private local S3-compatible bucket ending `-test`. `scripts/setup-storage.ts` is guarded for test/loopback bucket administration; it must never configure production. `scripts/create-media-fixtures.mjs` creates the ignored 65 MiB multipart fixture from the committed original VP8/WebM fixture. No customer media or FFmpeg/FFprobe is needed.

`bash scripts/test-phase2d.sh` applies additive migrations twice, seeds isolated roles, checks server/frontend types and localization, runs real API/storage tests and builds outside preview `dist/`. Optional `--e2e` requires a separate `_e2e_test` database and runs the existing six-viewport regressions plus media scenarios on desktop/tablet/mobile. Individual Vitest/Playwright files/scenarios remain the cheapest focused rerun after a correction. Build artifacts stay immutable while browsers run.

Coverage must distinguish real single/multipart transfers and checksum/range/expiry checks from injected network failures. Assert actual source persistence, native decode/play/seek, explicit cancellation, failed-part recovery and reselection, quota races, cross-user denial, duplicate completion and shared reference protection. Record upload throughput, API memory/CPU and logical versus physical storage usage. Test configuration alone is not a 2 GiB or 120-minute upload test. Exact commands/results, preliminary failures and provider identity belong in PHASE_2D_REPORT. Local RustFS compatibility does not certify R2.

## Phase 3A execution contract

Use dedicated `_test` and `_e2e_test` PostgreSQL databases, private `-test` storage buckets and isolated Redis prefixes. Baseline pre-edit evidence:39 API/6 storage and11 existing desktop browser scenarios. Final regression and new test results are recorded separately in PHASE_3A_REPORT. `tests/processing` requires actual non-root identity and sandbox; it must never skip root refusal or replace FFprobe/BullMQ with fake success. API HTTP security tests live in tests/api/processing.test.ts; real localized/mobile worker UI tests in tests/e2e/processing.spec.ts.

Browser registration isolation is test-only socket-source separation, preserving real form registration, session cookies, CSRF and unchanged production rate limits. Shared fixture routes browser API requests to a fixed loopback API using unique test source addresses; no trusted-XFF or production bypass is added. Small generated fixtures cover queue execution, real probe metadata, corrupt/unsupported media, duration/resource/time limits, retry/cancel/stall/crash/reconciliation and cleanup. Fault injections and actual Redis outages must be distinguished in reports.

Run scripts/test-phase3a.sh with explicit isolated environment; non-root worker tests execute in a root-owned restricted release copy. Build outputs stay outside dist/ and are immutable while browsers use them. Measure only bounded fixtures/pressure with scripts/measure-processing.mjs and cgroup/Redis observations. No customer media, full production load or host-exhausting pressure is permitted. New docs include operational backup/rollback and known isolation limits.



## Phase 3B execution contract and observed results

Use dedicated `capdub_phase3b_test`/`capdub_phase3b_e2e_test`/`capdub_phase3b_review_test` databases, matching private `-test` buckets, distinct queue prefixes and non-root workspaces. Preserve :5180/:5194/:5196 previews; the measured separate review is :5197→API :3007 with its own worker. Execute migration replay, API owner/CSRF/idempotency/foreign artifact/link-expiry/type-specific config contracts, and non-root FFmpeg scene/fallback/scene-aware frame/audio/waveform/proxy generation. Include multiple audio streams with explicit FFprobe global index (valid/invalid), nullable start offset, VFR/rotation and silent-video proxy; never claim exact offset compensation. Check quota, retry/cancel/crash/stale-pending cleanup and ready-artifact retention when source/project unlinked, with API access revoked but no physical auto-purge. Exercise EN/MY browser inspection/seek/original-vs-proxy without assuming native decode. Reconcile manifest→object and account used/reserved vs physical bytes. Isolate each Playwright artifact directory and supply the installed Chromium path; do not change production rate limits. Measure bounded fixture wall/child CPU, cgroup memory, temp peak/cleanup, bytes and concurrent API latency.

Observed at this checkpoint: existing API/storage regression 54/54 after integration; Phase 3B non-root processing suite 28/28 (scene cuts/fallback, VFR/rotated frames, thumbnails, audio/multistream, waveform, H.264/AAC proxy plus silent proxy, quota, retries, cancellation, SIGKILL recovery, stale pending cleanup, owner-private artifact URLs); six-viewport existing-browser matrix 66/66 on the Phase 3A baseline; and a final uninterrupted desktop+mobile browser run of Phase 3A processing plus new media-inspection specs with 7 passed and 1 intentional skip. A separate 78-case matrix including the new specs was started but not observed to completion, so it is not claimed. TypeScript, 548-key EN/MY parity, production build outside `dist/`, and `npm audit --omit=dev` (0 vulnerabilities) passed. Benchmarks are bounded generated-fixture observations in PROCESSING_BENCHMARKS, not capacity claims. Any failed attempt is listed in PHASE_3B_REPORT rather than hidden.

## Broader future test layers (requirements, not all implemented in Phase 2C)

### Static and contract checks

- TypeScript strict build for web, API, workers, and shared packages.
- ESLint and formatting checks with CI enforcement.
- Localization key parity and hardcoded-string scan.
- OpenAPI/schema compatibility checks.
- Dependency audit, license policy, and SBOM generation.

### Unit tests

Cover pure domain behavior: project transitions, upload constraints, caption cue validation, frame/time conversion, composition schema validation, credit reservations, idempotency keys, locale formatting, and error-code mapping. Tests must target consumer-visible behavior or business invariants.

### Component tests

Use React Testing Library or an equivalent DOM-focused tool for:

- Wizard navigation, validation, file selection state, dirty draft preservation, and localized copy.
- Editor controls, timeline seek/zoom, caption editing, job states, and keyboard interactions.
- Tour spotlight anchoring, next/back/skip/finish/replay, route changes, mobile fallback, and reduced motion.
- Loading, empty, error, offline, and completed states.

Do not test implementation details such as a particular React state hook or static source text.

### API integration tests

Against an isolated test database and object-storage emulator or dedicated test bucket:

- Authenticated workspace boundaries and role permissions.
- Project CRUD and optimistic autosave conflicts.
- Multipart upload initiation/completion and signed URL expiry.
- Job creation, idempotency, retries, cancellation, and stable error envelopes.
- Credit reservation, consumption, release, refunds, and payment webhook replay.

### Worker and media tests

Use small deterministic media fixtures checked into a controlled fixture store or generated during test setup. Validate FFprobe metadata, normalization, caption timing, audio properties, output probe, and cleanup. Mock provider adapters at the worker boundary and include contract fixtures for real provider response shapes without exposing credentials.

### End-to-end browser tests

Use Playwright or an equivalent browser runner against a staging-like stack. Cover:

1. Sign in, select workspace, create project, upload valid media.
2. Reject unsupported/oversized media with localized error.
3. Autosave and restore a project after reload.
4. Switch English/Burmese without losing route or draft.
5. Complete and replay the welcome tour with keyboard only.
6. Transcribe, edit captions, translate, generate voice, and observe job progress.
7. Preview composition, render, download an authorized output.
8. Verify another workspace cannot access the project or output.

### Visual and responsive checks

For Phase 2C capture dashboard, wizard, editor, tour and error states at 1440×900, 1280×720, 1024×768, 768×800, 390×844 and 360×740 in both locales. Include reduced-motion and focus-state review. Future real job/media states require their own approved implementation and tests. Compare against approved baselines after Figma access is restored; do not invent visual-match evidence.

## Target CI gates (not a claim of configured CI)

- Every pull request: typecheck, lint, localization parity, unit/component tests, API contract tests, and production build.
- Media or worker changes: worker tests, deterministic fixture pipeline, and output probe checks.
- UI changes: responsive browser suite and visual snapshots for affected routes.
- Security-sensitive changes: authorization tests, upload tests, dependency audit, and secret scan.
- Release: full E2E suite, SBOM, migration verification, smoke render, and rollback check.

## Test data rules

- Never use real user media, credentials, or provider secrets in tests.
- Keep fixture durations and resolutions small enough for CI.
- Use deterministic fake provider adapters with explicit latency and failure modes.
- Test retries and duplicate deliveries, not only happy paths.
- Delete temporary object-storage data after each test run.

## Acceptance thresholds

- All P0 user journeys have deterministic automated coverage before beta.
- Authorization tests cover every project, asset, job, and export read/write path.
- No known localization key gaps.
- Critical media outputs pass container, stream, duration, and checksum validation.
- Browser console errors are zero on supported flows unless an error is intentionally surfaced and asserted.
- Flaky tests are quarantined only with an owner, issue, and expiry date; they are not silently ignored.

## Phase 3C execution contract

Isolation: dedicated `capdub_phase3c_test`, `capdub_phase3c_e2e_test` and `capdub_phase3c_review_test` databases, matching private `capdub-phase3c*-test` buckets, distinct `capdub-phase3c*-test` queue prefixes and separate `/var/lib/capdub-phase3c/*/work` workspaces. Preserve the :5180, :5194, :5196 and :5197 previews; the Phase 3C review listener uses new ports only.

`tests/processing/pipeline-contract.test.ts` covers preset dependency ordering/acyclicity, required-versus-optional classification, per-stage configuration derivation, version-sensitive reuse checksums, source fingerprinting, the run/stage transition tables and version-2 manifest validation. It is pure and runs as any identity.

`tests/processing/pipeline.test.ts` requires the real non-root worker, sandbox, Redis and private storage. It generates its own FFmpeg fixtures and covers Quick Analysis, Full Analysis, Audio Preparation, silent video, artifact reuse, cancellation with downstream blocking, stage-level retry, resume, worker restart, a real Redis interruption, progress/count determinism, storage quota and cross-account isolation.

`tests/api/pipeline.test.ts` covers HTTP authentication, CSRF, foreign-owner 404s, invalid presets/overrides, dependency edges as returned by the API, idempotent replay and conflict, the active-run limit, concurrent creates, catalogue access and manifest/cancel/retry/resume error codes.

`tests/e2e/pipeline.spec.ts` covers wizard-driven real Quick Analysis, browser refresh recovery, the processing center result view, preset/limit disclosure, and EN/MY layout at the required viewports.

Rules: one database per suite invocation; never run two generated-media suites concurrently against one database (that was the Phase 3B fixture-deletion cause). Worker tests must not run as root and must not be replaced by mocks. Report full-suite and targeted-rerun results separately in PHASE_3C_REPORT.

## Phase 4B verification

`tests/transcription/integration.test.ts` covers real adapter HTTP with synthetic audio and a storage seam, multi-chunk persistence, edit conflicts, cancellation, explicit retry, unknown outcomes, pinned provider routing, byte-limited slices, provider words, heartbeat renewal and concurrent reservations. `audio-merge.test.ts`, chunking/export tests, adapter tests and API contract tests cover deterministic boundaries and Unicode output. Live private-object playback and a real non-root queued consumer are separate smoke evidence; they are not inferred from the storage seam. `tests/e2e/transcription.spec.ts` is opt-in for a seeded isolated review account. Report combined runs and corrected targeted reruns separately; do not claim an unexecuted full suite.
