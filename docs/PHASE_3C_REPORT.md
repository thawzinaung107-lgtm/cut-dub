# Phase 3C — Automated Media Processing Workflow

## Completion status

Phase 3C is complete on branch `feat/phase-3c-processing-workflow`, committed as `ff82b40`. The tree is clean. External AI providers, transcription, visual AI, recap generation, translation, voice generation, dubbing, Remotion, final rendering, billing and production deployment were not started.

## Preflight and rollback

- Phase 3B checkpoint verified exactly: `8ad75fb07ee00d587a0af0e51c4f04b0bfe89a6a`.
- Phase 3A rollback checkpoint: `588091dcd7c5d2a186f726037d8b79fe39f7f67f`.
- Rollback branch created: `rollback/phase-3c-before-3c`.
- Feature branch: `feat/phase-3c-processing-workflow`.
- Preserved preview check: `:5180` returned HTTP 200. Ports `:5194`, `:5196`, `:5197` were not listening during this session and were not restarted or overwritten.
- New isolated resources: `capdub_phase3c_test`, `capdub_phase3c_e2e_test`, `capdub_phase3c_review_test`; `capdub-phase3c-test`, `capdub-phase3c-e2e-test`, `capdub-phase3c-review-test`; queue prefixes with the matching suffix; separate worker workspaces under `/var/lib/capdub-phase3c`.
- Review worker: `capdub-phase3c-review-worker.service`, non-root `capdub-media`, status heartbeat healthy. Review API/frontend intended at `:3008`/`:5198`.
- VPS observed: 4 vCPU, 7,941 MiB RAM, 69 GiB free disk, no swap; Redis 7.4.12, FFmpeg 6.1.1, bubblewrap 0.9.0, Node 22.23.4. Redis observed 2.48 MiB used / 192 MiB max / noeviction.

Previous failures investigated and preserved as documentation: zero-byte reservation without a `media_accounts` row; missing Chromium path under review `HOME`; stale localization locator; exited workers leaving PostgreSQL jobs queued; concurrent fixtures deleting each other's users; trace collision; and project lock timeout. Phase 3C fixtures use unique users/projects/assets/keys and dedicated databases/buckets/queue prefixes. The real-upload account row is created before generated reservations.

## Database migration

`0006_phase3c_pipeline_workflow.sql` is additive. It applied twice successfully to the Phase 3C test database and created six tables: `pipeline_config_versions`, `pipeline_runs`, `pipeline_stages`, `pipeline_stage_dependencies`, `pipeline_events`, and `pipeline_manifests`. The migration retains all existing processing/job/artifact tables and account reservations.

## Architecture and state transitions

PostgreSQL is durable truth. The existing BullMQ/Redis outbox and fenced non-root worker execute stage jobs. `reconcilePipelines()` runs under the existing worker advisory lock and derives dependencies from persisted rows. The worker queue remains single-concurrency, preserving one active processing job per owner and conservative FFmpeg resource limits.

Run states: `queued → running → cancelling → cancelled`; `running → completed | completed_with_warnings | failed`; `failed → running`; explicit owner resume allows `cancelled → running`. Stage states: `pending → ready → queued → running → completed|failed|cancelled`, plus conditional `skipped`; `failed` and explicit cancelled-stage resume return to `ready`. Fast jobs may move `queued → completed` directly because an intermediate observation is not guaranteed.

See `docs/PIPELINE_ORCHESTRATION.md`, `docs/PIPELINE_STATE_MACHINE.md` and `docs/PROCESSING_RECOVERY.md`.

## Presets

- Quick Analysis: source validation, media probe, scene detection, representative frames, basic thumbnail, audio extraction when audio exists, manifest and readiness.
- Full Analysis: Quick Analysis plus scene thumbnails, waveform and H.264/AAC editing proxy.
- Audio Preparation: source validation, media probe, selected-stream audio extraction, waveform, manifest and readiness.

Required and optional stages are explicit. Silent video skips audio-dependent stages and produces `completed_with_warnings` with a partial manifest; no audio is fabricated.

## API and UI

Authenticated owner-scoped endpoints cover catalogue, create/list/detail/progress/history/manifest/cancel/retry/resume. Duplicate requests use UUID idempotency keys. Admin roles do not bypass project ownership. The AI Create Wizard requires explicit Analyze Video intent, discloses resource limits, persists project/wizard state, polls real stage progress and resumes after refresh. A compact processing center supports account/project views, progress, elapsed time, cancel/retry/resume, history/result inspection and EN/MY labels.

## Manifest

Pipeline manifests use version 2, integer microsecond timestamps, verified source fingerprint/provenance, ordered scene ranges, representative frames, thumbnails, extracted audio, waveform, proxy timeline mapping, artifact integrity, optional/required availability and future-task readiness. No expiring URL is persisted. No AI result or confidence score is generated.

A representative shape is documented in `docs/AI_READINESS_CONTRACT.md`.

## Verification evidence

| Check | Result |
|---|---|
| Server TypeScript | passed after final edit |
| Frontend TypeScript | passed after final edit |
| Production Vite build outside `dist/` | passed after final edit; existing zod/Rollup annotation warnings and one expected `node:crypto` warning were removed by the isomorphic contract fix |
| Localization | 644 EN keys matched MY, 0 errors, 1 pre-existing `noopener noreferrer` warning |
| Production Vite build | Final build after the last UI edit completed successfully |
| Production dependency audit | `npm audit --omit=dev`: 0 vulnerabilities |
| Pipeline contract tests | 10/10 passed |
| Pipeline API tests | 9/9 passed |
| Real non-root pipeline suite | 13/13 passed in the final uninterrupted run |
| Existing API/storage regression | 63/63 passed with isolated mail directory |
| Probe/admission targeted regression | 10/10 passed |
| Existing Phase 3B suite | Probe/admission files re-run after the engine changes: 10/10 passed. The full Phase 3B intelligence suite was not re-executed end to end after the final engine edit; only targeted files were. |
| Phase 3C browser suite | 3 passed, 1 intentional skip (desktop real Quick Analysis + refresh + processing center; desktop and mobile preset/limit/bilingual/layout) |

Pipeline suite evidence covered complete Quick/Full/Audio presets, silent media, dependencies, reuse, duplicate/concurrent requests, cancellation, stage retry, resume, worker restart, Redis interruption, progress, quota and account isolation. The final run was non-root against the private Phase 3C test storage and queue.

The first Phase 3C run exposed and fixed: queued-stage admission races, worker-vs-test scheduler races, Redis queue-close hangs, cancellation event CHECK mismatch, cancelled-stage resume transition, end-of-file frame extraction, probe-written duration contaminating fingerprints, JSONB algorithm-map key ordering, and partial-manifest semantics.

## Benchmarks

Controlled generated fixtures:

| Fixture | Characteristics | Bytes | Generation wall time |
|---|---|---:|---:|
| 30s | 1280×720, 30 fps, H.264 + mono AAC 48 kHz | 10,598,333 | 8,350 ms |
| 5m | 1280×720, 30 fps, H.264 + mono AAC 48 kHz | 105,784,777 | 98,942 ms |
| 15m | not run | — | — |

The fixture generator and measurement script are committed. The first measurement attempt hit the unchanged global API rate limit; the script was corrected to poll job state every 2 seconds and readiness every 3 seconds while sampling local process/workspace data every 200 ms. Final 30s measurements are recorded in `docs/PIPELINE_BENCHMARKS.md`: Quick Analysis 29.71s / 142.4MiB RSS peak / 1,258,245 artifact bytes; Full Analysis 65.82s / 142.6MiB / 7,662,753 artifact bytes. A 5m fixture was generated but not fully processed; no 15m fixture was run. Do not extrapolate these results into production capacity.

## Security and operations

Non-root subprocess execution, fixed FFmpeg arguments, bubblewrap isolation, loopback-only Redis/storage, process/resource limits, lease fencing, heartbeat, safe process-group cancellation, signed URL checks and credential redaction are preserved. Redis remains host-local unauthenticated development infrastructure; production Redis authentication/TLS and IAM remain deployment work. Valkey is documented as a future compatibility alternative only; it does not replace Redis here. No automatic production purge is enabled.

## Known limitations

One worker serializes active processing jobs. The source cache is bounded and owner-scoped but is not a production shared filesystem. FFprobe/FFmpeg processing of untrusted media is not malware-scanning certification. Ready derivatives remain retained after source unlink; no automatic TTL or purge is enabled. Existing previews at ports not listening during this session were not recreated. Browser evidence is limited to the final isolated Phase 3C run; pixel-perfect design certification and zero-console-error claims are not made.

## Rollback and preview

Stop only the Phase 3C review API/frontend and `capdub-phase3c-review-worker`. Restore the Phase 3B application from a separate checkout at `8ad75fb0`, retain migration `0006` and all data/artifacts, and never drop tables or purge buckets. Review: `http://127.0.0.1:5198/`, API health `http://127.0.0.1:3008/health/ready`, private storage remains loopback `:9000`. These are development fixtures, not production services.

## Integrated review repair (post-verification)

The first integrated-review report recorded `:5198` returning HTTP 404 while the API and worker were healthy. Root cause: the preview was started with its working directory set to the build output directory while `vite preview` resolves `--outDir` (default `dist`) *relative to that directory*. It therefore served `/tmp/capdub-phase3c-build/dist`, which does not exist, and every request — `/`, `/index.html`, `/assets/*` and the `/api` proxy — returned an empty 404 carrying Vite's `Vary: Origin` header.

Fix: run the preview from the project root with an explicit `--outDir`, keeping `CAPDUB_API_TARGET` pointed at the review API:

```sh
cd /root/projects/cap-dub
CAPDUB_API_TARGET=http://127.0.0.1:3008 \
  ./node_modules/.bin/vite preview --host 127.0.0.1 --port 5198 --strictPort --outDir /tmp/capdub-phase3c-build
```

Two 404s with distinct causes are worth distinguishing: a missing `dist` (Vite returns an empty 404 for every path, including `/assets/`) versus a wrong API target (the document and assets load, but `/api` and `/health` fail). The build directory itself was intact and required no rebuild for the serving fix.

Two real application defects surfaced only through the integrated smoke test and were fixed:

1. **Refresh lost pipeline state.** `PipelinePanel` started empty and only populated from a newly created run, so reloading a project showed "Set up analysis" again even though a completed run existed. It now rehydrates the most recent run for the exact asset on mount and asset change, restores the preset and opens the panel, with a localized `pipeline.restoring` status while that request is in flight.
2. **Bottom navigation label broke mid-word.** The new sixth mobile item wrapped "Processing center" one character per line at 390 px. The bar now uses a compact `processingShort` label with an accessible `aria-label`, a smaller type size and `overflow-wrap: normal`, so it fits without document overflow.

### Verified services

| Component | Identity | Supervision |
|---|---|---|
| Review API | `127.0.0.1:3008` | `o2ctl` service `capdub-phase3c-review-api` (pid adopted) |
| Review frontend | `127.0.0.1:5198` | `o2ctl` service `capdub-phase3c-review-web` (pid adopted) |
| Review worker | no listener | systemd `capdub-phase3c-review-worker` |
| Browser e2e worker | no listener | `o2ctl` service `phase3c-e2e-worker` (non-root) |
| Preserved public preview | `:5180` | untouched, HTTP 200 |
| Private storage | `127.0.0.1:9000` | existing RustFS container, unchanged |

Storage CORS on `capdub-phase3c-review-test` allows exactly `http://127.0.0.1:5198` (GET/HEAD/PUT), so browser uploads and signed artifact reads work over the tunnel without broadening the policy.

### Executed integrated browser smoke test

Real Chromium against the integrated stack, isolated QA account, no mocked API:

| Step | Observed |
|---|---|
| Public home page | 200, title "Cap & Dub — AI Video Studio", Myanmar copy rendered |
| QA sign-in | real session cookie, redirected to `/` |
| Open project | wizard step 1, project title loaded |
| Upload test video | 10.1 MiB synthetic 30 s 720p; upload row `complete`, card appeared |
| Start Quick Analysis | run created from the wizard preset selector |
| Processing completion | real transitions 10% → 37% → 49% → 58% → 68% → 74% → 82% → 100%, state `ပြီးစီးသည်` (Completed), 25 s elapsed, 8/8 stages completed |
| Generated results | manifest `partial:false`, duration 30 000 000 µs, 1 scene, 12 frames, 14 artifacts, 1 258 245 bytes |
| Artifact bytes | signed fetches 200 with exact sizes: JPEG 22 194 / 23 917 / 22 431 B, WAV 960 590 B |
| Results in UI | processing center shows duration 30, 1 scene, 14 generated files, readiness chips |
| Refresh persistence | after reload: panel restored, 100%, 8/8 stages completed |
| English ⇄ Myanmar | `lang=en` → "Video analysis pipeline"/"Scene detection"/"Completed"; `lang=my` → "ဗီဒီယို စစ်ဆေးခွဲခြမ်းစစ်ဆေးမှု" equivalents, state and 100% preserved |
| Mobile 390×844 | panel restored at 100%, no document overflow, bottom bar fits |

Pipeline API and contract suites were re-run after the UI fix: **19/19 passed**. Server/frontend typechecks, localization parity (646 EN keys) and the production build pass after the final edit.

Remote review must tunnel the frontend, the API port if calling it directly, and the private storage port:

```sh
ssh -N -L 5198:127.0.0.1:5198 -L 3008:127.0.0.1:3008 -L 9000:127.0.0.1:9000 root@169.58.100.91
```

Then open `http://127.0.0.1:5198/`. The QA session used for this smoke test is a local test-only fixture under `/var/lib/capdub-phase3c/review/` (mode 0600, outside the repository); never publish its credentials or verification tokens.
