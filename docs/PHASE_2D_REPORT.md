# Phase 2D — Secure Media Upload & Object Storage

## Delivery scope and checkpoint

Branch: `feat/phase-2d-media-storage`, from approved Phase 2C report checkpoint `f5ce95a57935a679275e0832164385f1f94317b1`. The rollback branch `rollback/phase-2c-before-2d` points at that approved checkpoint. This report covers Phase 2D only: private configurable S3-compatible storage, direct uploads, media-library/project integration, and authorized native-original preview. It does **not** authorize or claim Cloudflare R2 production operation, media processing, production deployment, or data deletion.

No Phase 2C functionality was intentionally removed: authentication/session/CSRF, localization and onboarding, owner-private projects, project lifecycle, revision-safe autosave/history and local recovery remain. Phase 2D database work is additive; the 5180 preview, its `dist/`, Caddy and unrelated services were preserved.

## Verified Phase 2C baseline, before source changes

| Baseline | Result |
|---|---|
| Approved HEAD/checkpoints | HEAD exactly `f5ce95a57935a679275e0832164385f1f94317b1`; `24d5d89018`, `d710958b09`, and `043ad2d45d` are ancestors. |
| Existing API suite | 21/21 passed (three existing test files) on new `capdub_phase2d_baseline_test`. |
| Existing browser regressions | 42/42 passed: seven established scenarios across 1440×900, 1280×720, 1024×768, 768×800, 390×844, and 360×740 using the immutable Phase 2C delivery build and a separate `_e2e_test` database. Full log: `local://10.log`. |
| First attempted baseline | The first API invocation had an invalid mail-capture directory and 3 auth scenarios failed with `ENOENT`; fixed test-only mail setup and the complete API run passed. No existing customer data was touched. |
| Existing services | :5180 remained HTTP 200; loopback PostgreSQL :5433 and Caddy :80/:443 remained running; unrelated :8090/:8091 left untouched. No preview, Caddy or unrelated service was restarted or reconfigured. |
| Preflight resources | 4 vCPU host, 7,941 MiB RAM with about 6,507 MiB available, 76 GiB disk available. Snapshots, not capacity certification. |

## Implementation

### Storage and security boundary

The server uses a provider-neutral object-store interface with an AWS SDK v3 S3-compatible adapter; credentials, endpoint, region and private bucket exist only in server-side configuration. User input cannot provide an object key, provider upload ID, storage endpoint or owner ID. Signed PUTs are short-lived and confined to opaque staging keys; the final key is a random server-generated key that is never writable by a browser capability. Completion checks provider-observed size, streams full-file MD5 with bounded memory, checks the permitted signature prefix, pins the staging ETag and promotes to the final key. Signed GETs are authorized against owner-private project references and returned only temporarily.

Native preview uses temporary S3 range-capable requests for accepted video, audio and images. A browser that cannot decode an uploaded container gets an honest Phase 3 proxy notice; no codec or malware-safety claim is inferred from its MIME/signature.

Cloudflare R2 is the documented preferred future production provider, not the verification provider. **No R2 bucket/token was configured; no production R2 request was executed.**

### Local provider and privacy proof

Local integration used RustFS 1.0.7 image digest `sha256:69bd3c4d8d79b74723bfd68c9fbd9085155d4d4b44a5a136d87502f3075cc68c`, isolated named volume and loopback-only `127.0.0.1:9000`; container console was disabled and resource limits were 768 MiB RAM/1.5 CPU. Test bucket: `capdub-phase2d-test`; dedicated review bucket: `capdub-phase2d-review-test`. Account and application credentials were randomly generated and kept in root-only files under `/tmp/capdub-phase2d-runtime/`; no credentials are recorded here.

`scripts/setup-storage.ts` was run with test mode, loopback endpoint, exact bucket-confirmation, and exact CORS origins. It verified that all four PublicAccessBlock flags were persisted, anonymous bucket listing and anonymous object GET return HTTP 403, and exact-origin CORS is installed. A first setup implementation attempted a bucket-policy anonymous-principal condition unsupported by RustFS; the implementation was tightened to refuse unknown existing policies and to verify persisted PublicAccessBlock plus actual anonymous denials. Final setup passed. The local console remained disabled; storage was not publicly exposed.

### Database and media APIs

Migration `0003_phase2d_media_storage.sql` adds three media enums and six tables: `media_accounts`, `media_assets`, `media_events`, `media_upload_parts`, `media_uploads`, and `project_media`. It was generated from Drizzle and applied twice, with seeding, to new isolated `capdub_phase2d_test`, `capdub_phase2d_e2e_test`, and `capdub_phase2d_review_test` databases. Read-only inventory confirmed `capdub` remains on one auth migration and `capdub_phase2c_test` remains on three. No Phase 2A/2B/2C database was migrated.

Control API routes under `/api/v1/media` and `/api/v1/projects/:projectId/media` provide configuration/usage, initialize, multipart create, signed part/single URLs, part acknowledgment, completion, abort, resume/status, paginated listing, metadata, authorized temporary playback/download URL, rename, remove-link and soft-delete request. Mutations require the existing authenticated session plus CSRF; initialization is idempotent by owner and request fingerprint. Every asset/session/part/project lookup enforces owner and lifecycle authorization. No API path streams an entire upload through Node; request bodies contain only bounded control JSON.

`wizard.sourceAssetId` extends project schema version 1 compatibly: old filename-only documents still load but are not valid new completed source uploads. Project saves and revision restore transactionally verify owner/relationship/complete signature-accepted video state; duplicates share the same protected object link. Historical references include uppercase UUIDs. Duplicate project media listings do not expose another project’s unfinished upload session. Normal project mutation and media storage lock waits are bounded to 250 ms and return retryable `503 MEDIA_BUSY` rather than allowing long completion streams to consume the shared PostgreSQL pool.

### User-configurable development defaults

| Limit | Default |
|---|---:|
| Video maximum | 2 GiB |
| Image maximum | 20 MiB |
| Audio maximum | 200 MiB |
| Per-user logical quota | 5 GiB |
| Multipart threshold | 64 MiB |
| Multipart part size | 16 MiB |
| Concurrent parts per browser | 2 |
| Active uploads per account | 2 |

Limits are configurable; the defaults are not a production capacity or pricing decision. Some safe validation bounds allow operators to raise these values deliberately. Upload length is checked in bytes. The state schema permits nullable future probe metadata but no duration limit is enforced until reliable probing exists. No 2 GiB transfer or 120-minute source was tested.

### Cancellation, accounting, and retention safety

Quota is logical asset bytes, reserved atomically under the per-user account-row lock and converted to used bytes once on completion. Physical staging plus final copies may transiently require more than one logical asset size. Duplicates share immutable references and are charged once. Archiving/trashing preserve links; revision/current source references block unlink. Deletion is a soft tombstone; it does not delete an object or silently release usage.

A presigned PUT’s expiry cannot terminate a request that began before expiry. Thus, after any signed single PUT, cancellation or rejected content may remain quarantined and charged; the server does not claim URL revocation. Multipart cancellation releases reservation only when the provider upload ID is confirmed absent, parts are gone, and no staging object remains. Ambiguous/external completion remains charged until reconciled. There is no automatic bucket cleanup, retention scheduler, or purge. Proposed multipart/quarantine/soft-delete retention durations and dry-run reconciliation are documented separately in `MEDIA_STORAGE.md`; none are enabled.

## Verification performed

### Backend and adapter

- **38/38 API tests passed** across four files after review fixes: 5 auth + 10 existing project + 6 preferences + 17 media, on isolated `capdub_phase2d_test`. Media tests exercised genuine RustFS single/multipart operations, object MD5 integrity, request/checksum tampering, signature rejection, source/duplicate/reference privacy, filename canonicalization, pagination, quota/active-upload races, cancellation/expired sessions, provider multipart recovery, uppercase historical references and fail-fast lock contention. API multipart cases override threshold/part geometry to 5 MiB to reduce runtime; full default-sized behavior was exercised in the browser test.
- **6/6 real-storage integration tests passed** on RustFS: signed length/MD5, private listing/CORS, HEAD/streamed checksum, immutable promotion, provider part pagination/recovery/abort and real signed GET expiry. A 1-second GET signature expired and returned 403; a fresh GET returned 200 and Range returned 206. These are local-provider results, not R2 evidence.
- Final pending run after the last correction must record the current API/storage counts and static compiler outcome below before treating this report complete.

### Browser/media and native preview

The baseline run exercised all 42 pre-existing Phase 2C outcomes. New browser media flows use only the original generated 160×90 VP8/WebM fixture and a generated 65 MiB derivative with a valid EBML Void segment; no customer media or third-party copyrighted video is used. The small 7,383-byte generated fixture was observed in Chromium with duration 2.225699 seconds, `readyState=4`, native dimensions 160×90, and seek to 1.0011 seconds. The 65 MiB derivative was observed playing/seeking (currentTime 1.3096) without a media error. No FFmpeg/FFprobe was run on the fixture or uploaded data.

A real browser using RustFS completed a single upload, decoded/played/sought the native preview, verified range response 206, and exercised duplicate-reference deletion protection. A 65 MiB/five-part browser upload injected one failed part, reloaded, reselected the same original, resumed acknowledged parts, completed with a full checksum, and passed its UI cancellation/disguised-content companion scenario after one initial test timeout exposed a too-short API polling window. The timeout’s page evidence showed the transfer complete and the source selected; the test now waits for the completed UI state before polling the saved project. Tablet/mobile localized media matrix and the full existing regression rerun need final run results recorded below.

Manual review was also performed against the actual integrated review UI at 390×844 in Myanmar and English: actual source upload, native preview shape/controls, media library, safe-area bottom navigation and no horizontal overflow (`document.scrollWidth=390`). Manual preview screenshot is an ignored local artifact under `var/phase2d-evidence/manual-review/`.

### Resource/performance/security evidence

One real 65 MiB multipart upload to local RustFS took 11.218 s end-to-end including hashing/server verification/copy (5.794 MiB/s), with direct PUT interval 3.233 s (20.105 MiB/s). During that single run API RSS rose from 130,824 KiB to 156,612 KiB; sampled peak RSS 184,360 KiB; 103 concurrent `/health/ready` requests all returned HTTP 200, slowest 230.75 ms. CPU sampled from Linux process ticks was 233 ticks (`CLK_TCK=100`, 2.33 process seconds). Storage container snapshot afterward: about 66.86 MiB memory, 0.15% CPU at that instant. Host then had 5,321 MiB available memory and 75 GiB disk free. Measured workload is a single loopback sample with other host activity; not sustained capacity or Internet throughput.

The private production dependency audit reported **0 vulnerabilities across 127 production dependencies**. Performance baseline retained from Phase 2C: initial decoded route JS 329,527 B, all JS 498,401 B / 153,073 B gzip; last Phase 2C controlled FCP/LCP sample medians 1,288 ms / 1,288 ms. Phase 2D production build adds a deferred 98.90 KB shared project/media chunk; public home still lazy-loads project/media code. No general FCP improvement claim was made.

## Final integration gate — fill from executed reruns before delivery

| Final check after last source edit | Result |
|---|---|
| `npm run typecheck:server`, `npx tsc -b`, `node scripts/check-localization.mjs` | Passed: server/frontend TypeScript 0 errors; localization 7 namespaces, 473 EN/MY matching keys, 0 errors, 1 non-UI English-literal warning (`noopener noreferrer`). |
| Isolated API suite | **39/39 passed**: 5 auth, 10 project, 6 preferences, 18 media on `capdub_phase2d_test`; fast multipart tests override threshold/part to 5 MiB. |
| RustFS storage adapter integration | **6/6 passed**; real checksum/promotion/range/expiry/CORS/anonymous denial; RustFS 1.0.7. |
| Existing Phase 2C Playwright regression | **42/42 passed** in the final isolated per-scenario matrix across desktop, laptop, tablet-landscape, tablet, mobile and small-mobile. The first combined attempt hit the intentional five-registration-per-window test rate limit; isolated processes avoid that test harness limit without weakening production limits. |
| Phase 2D browser scenarios | **24/24 passed**: single upload/native video seek and range response, multipart failed-part recovery, disguised-content rejection/cancel, and native audio/image previews across desktop, laptop, tablet-landscape, tablet, mobile and small-mobile. The duplicate-reference scenario retries only `REVISION_CONFLICT`; other 409 contracts still fail. |
| Production dependency audit | `npm audit --omit=dev --audit-level=moderate`: **0 vulnerabilities / 127 production dependencies**. |
| Production frontend build | `/tmp/capdub-phase2d-final-build` passed after final source/test changes. Upstream Zod PURE-annotation warnings only. |

The final browser evidence is **66/66 passed** when run one scenario per Playwright process against the isolated `_e2e_test` database. `scripts/test-phase2d.sh` now creates its ignored file-mail directory before API tests, preventing setup-only `ENOENT` failures.

The final integration gate is complete for Phase 2D. Measured-code instrumentation and resource evidence remain the single local 65 MiB sample documented above; no production capacity or R2-operation claim is made.

## Safe review and rollback

The isolated live-review services use loopback API `127.0.0.1:3005`, frontend `127.0.0.1:5194`, review DB `capdub_phase2d_review_test`, private local bucket `capdub-phase2d-review-test`, and a root-only runtime config outside the repository. Tunnel the frontend and local storage (not a public bucket):

```sh
ssh -N -L 5194:127.0.0.1:5194 -L 9000:127.0.0.1:9000 root@169.58.100.91
```

Open `http://127.0.0.1:5194/`. Test account email verification is captured locally under ignored `var/phase2d-mail`; no real mail is sent. Never expose or paste its tokens or storage credentials. `:5180` is a separate existing preview; keep it running and leave its `dist/` untouched.

Rollback by stopping only session-owned ports 3005/5194 and, if explicitly requested, the newly created Phase 2D test-only RustFS container. Build the approved Phase 2C rollback checkpoint separately and retain additive database/storage records. Do not drop a database, remove media objects, purge Docker or alter Caddy. After final reruns, list implementation and report commit hashes in the delivery response. Stop at Phase 2D.
