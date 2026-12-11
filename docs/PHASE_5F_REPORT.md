# Phase 5A–5F acceptance report

Date: 2026-12-10. Status: implemented and verified in isolated local infrastructure through Phase 5F. All changes remain uncommitted in the existing workspace. Existing unrelated UI/localization edits were preserved. No production deployment, payment integration, commit or push was performed.

## Delivered behavior

Users can select project videos, trim in whole frames, reorder/repeat/remove clips, choose contain/cover and a pinned measured narration version, adjust original/narration volume and edit caption text. They save a composition revision, seek/play the shared Remotion preview, export H.264/AAC MP4, inspect history/progress, cancel/retry and privately download completed files. Preview explicitly displays the saved revision; unsaved edits block export. EN/MY language switching preserves unsaved composition edits. Media selection reads all project media pages.

Four output presets are implemented at 30 FPS: 1280×720, 1920×1080, 720×1280 and 1080×1920. Composition validation rejects gaps, overlaps, duplicate clip/cue IDs, unordered/overlapping captions, source overflow, unsupported formats and voice overflow. Original media uses MD5/base64 integrity; voice artifacts use SHA-256/hex. The renderer checks pinned ETag, size and downloaded bytes, loads packaged Myanmar and Latin Padauk fonts, renders, checks FFprobe metadata and uploads a private output with checksum/manifest.

PostgreSQL stores immutable source snapshots, revision conflicts, durable jobs/outbox/attempts/events and prospective output keys. Redis dispatches generation IDs. Owner admission locking, one global queue renderer, renewable leases and fenced publication prevent duplicate/late output commits. Quota publication is transactional. Cleanup removes abandoned/unpublished outputs and orphaned completed outputs while preserving restorable Trash exports. Resource guards and operational limits are documented in `RENDER_WORKER.md`.

## Phase acceptance

| Phase | Result and evidence |
|---|---|
| 5A — contracts | Passed strict schema, ownership/auth/CSRF, source bounds, immutable saved snapshot and optimistic conflict checks |
| 5B — assembly | Passed actual narration integration, source trim/order frame comparisons, original audio energy checks, silent-source output and both fit modes across fixtures |
| 5C — preview | Passed real Chromium seek/playable video and reload persistence; same component/schema/fonts used by preview and renderer; mixed Burmese/English caption image inspected |
| 5D — worker | Passed real Redis delivery, deduplication, cancellation, retry, expired-lease recovery, stale-worker fencing, quota rejection and orphan charge release |
| 5E — export UI | Passed real browser save → preview → export → private MP4 download, export history, five viewport sizes and unsaved timeline preservation on locale change |
| 5F — integration | Passed combined regression suite, expanded final render suite, production build, backend typecheck, localization parity and production dependency audit |

## Environment and executed checks

Tests ran as UID 1000 on Linux with PostgreSQL at loopback port 5438 (`capdub_phase5_test`), Redis at 6395, Moto S3 at 9095 (`capdub-phase5-test`), FFmpeg/FFprobe and installed Remotion 4.0.549 headless Chromium. Database migrations through 0014 were applied by integration tests. The browser harness starts disposable API/Vite instances and Playwright Chromium. Test secrets live outside the repository in `/tmp/opencode/capdub-phase5.env` and are not reproduced here. The combined gateway test used a generated in-memory encryption key and synthetic provider fixtures; no live commercial provider was contacted.

| Command/check | Observed result |
|---|---|
| Vitest combined selection: `tests/render tests/voice tests/api/voice.test.ts tests/api/projects.test.ts tests/recap tests/translation tests/ai` with isolated test environment and ephemeral `AI_CREDENTIAL_KEYS` / `AI_CREDENTIAL_ACTIVE_KEY_ID` | **18 files, 296 tests passed**, 72.57 seconds |
| Final `node --env-file=/tmp/opencode/capdub-phase5.env node_modules/vitest/vitest.mjs run tests/render` after adding owner-admission and three-attempt coverage | **3 files, 18 tests passed**, 33.86 seconds; includes a real Chromium browser and real Remotion renders |
| `npm run typecheck:server` | Passed without diagnostics |
| `npm run build` | Passed TypeScript + Vite production build; existing Zod annotation and >500 kB main-chunk notices remain; Player is a separate lazy chunk |
| `node scripts/check-localization.mjs` | Passed: 13 namespaces, 1,289 EN/MY keys, zero errors; 19 existing literal warnings in transcript/media code remain |
| `npm audit --omit=dev --json` | Zero production dependency vulnerabilities at execution time |
| `git diff --check` | Passed |

Counts above describe separate runs and must not be added as independent coverage totals. The final expanded render suite has two additional cases beyond the combined 296-test run. The renderer also received a cleanup lock-order improvement after the combined run; final render checks cover that change.

Earlier verification caught and corrected the mixed checksum contract, missing Latin font subset, locale-switch draft replacement and Trash export retention. An expanded test initially used a localized region name after switching locale; its locator was corrected. Direct hard deletion of the older processing fixture was restricted by its pre-existing foreign key, so the orphan cleanup test removes render-job rows to reproduce the same render-job cascade while keeping the older processing records. The first broad regression attempt lacked a synthetic encryption key; rerunning with the ephemeral key passed all selected suites.

## Media and browser artifacts

Ignored evidence is under `var/phase5-evidence/`:

| File | Verified content |
|---|---|
| `landscape-captioned.mp4`, `landscape-manifest.json`, `caption-frame.png` | 1280×720, 90 frames, 3.008 seconds, H.264/AAC; mixed Myanmar/English caption; synthetic measured narration; 730,786 bytes in final run |
| `portrait-silent-source.mp4`, `portrait-manifest.json` | 720×1280, 30 frames, 1.003 seconds, reordered source clips with no source audio; output includes AAC; 148,953 bytes |
| `export-1920x1080.mp4`, `manifest-1920x1080.json` | 1920×1080, 12 frames, 0.405 seconds; 186,569 bytes; decoded source frames and original audio verified |
| `export-1080x1920.mp4`, `manifest-1080x1920.json` | 1080×1920, 12 frames, 0.405 seconds; 100,264 bytes; decoded active source rectangle and original audio verified |
| `browser-download.mp4` | Actual authenticated browser export/download result |
| `browser-{desktop,laptop,tablet,mobile,small-mobile}.png` | Actual viewport screenshots at 1440×900, 1280×720, 768×800, 390×844 and 360×740 |

The browser test checks video readiness, frame seek, saved revision reload, completed history, successful download, no page errors, no document horizontal overflow, and seek-slider visibility above mobile navigation. It checks unsaved duration survives EN → MY → EN. The first mobile screenshot captured an over-height element and produced misleading whitespace/fixed-element offsets; evidence now uses viewport screenshots and control bounds assertions. Mobile controls are scrollable; a single screen does not contain the entire editor/history.

Final-run render elapsed times were 9,657 ms for the three-second captioned landscape, 2,350 ms for the one-second portrait, 1,524 ms for the short 1080p landscape and 1,402 ms for the short 1080p portrait. First render includes bundling/browser setup. These are tiny synthetic fixtures, not throughput promises. Recorded Node cumulative peak RSS was approximately 714–744 MB in that run; it excludes Chromium/FFmpeg child-process memory and cannot certify the worker's total memory requirement.

Source-frame comparisons decode selected output frames to RGB and compare against expected source frames with a mean absolute channel error threshold (15/255 for landscape was exercised earlier; final common threshold is 20/255 including portrait scaling). Output FFprobe requires exact video frame count/FPS and duration within 100 ms. AAC/container padding explains the small duration excesses. Preview/export pixel parity is supported by shared inputs/component/fonts and visual inspection, not a full automated screenshot-difference certification.

## Remaining production/manual verification

- Live TTS/provider credentials, natural Burmese speech quality, pronunciation and human caption/voice synchronization review were unavailable. The test narration is a labelled synthetic tone.
- Moto verifies API/object byte flow; real R2/S3 IAM, private-bucket controls, signed URL expiry, CORS and production storage behavior require staging verification. Signed URLs are transferable bearer links until expiry; foreign owners cannot mint them through the API.
- Recovery was exercised using expired leases and concurrent stale attempts, plus real Redis dispatch. A whole-container power-loss drill, Redis outage/failover, long-duration load tests and complete process-tree resource isolation remain staging work.
- Normal workspaces are removed; abrupt OS kills can leave local temp directories. Host/container quotas and an operator cleanup procedure are required; the 1 GiB output check is after rendering, not an OS disk cap.
- Chromium is the browser evidence. Safari/WebKit, maximum-duration input combinations, full accessibility audit and automated pixel-by-pixel browser/render parity are not certified.
- Font hashes identify packaged assets; deploy matching application/worker releases. Reproducing an old revision after changing renderer/font dependencies is not guaranteed by the database snapshot alone.
- No transitions, arbitrary graphic layers, automated editorial selection, real-money billing or production rollout are included. `/health/ready` is database-only; it is not full pipeline readiness.

Local Phase 5A–5F engineering acceptance is complete within these explicit limits. See `RENDER_WORKER.md` for operation, security, retention and rollback details.
