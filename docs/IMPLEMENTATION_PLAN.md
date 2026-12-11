# Cap & Dub Implementation Plan

## Phase gates

Current approved development scope extends through Phase 5F — composition, preview, durable rendering, private MP4 export and local end-to-end verification — following Phase 4E voice synthesis and dubbing. The user explicitly authorized completion through 5F. Billing, payments and production deployment remain outside this authorization. Each phase requires executed evidence; see `PHASE_5F_REPORT.md` for results and production limitations.

## Priority model

- **P0:** Required for secure production foundations or a core user workflow.
- **P1:** Required for a credible beta and repeatable editing workflow.
- **P2:** Required for scale, polish, or operational maturity.

## Phase 1 - Audit and production blueprint

**Status:** Historical Phase 1 checkpoint complete; its acceptance findings below are not new Phase 2C test results.

Deliverables: current-state audit, architecture, design system, localization, video pipeline, Remotion architecture, testing plan, and security plan.

Acceptance criteria:

- Baseline commit exists before documentation changes: `5ee68f6`.
- Build and production dependency checks have been run.
- Verified behavior is separated from assumptions.
- No environment variables, secrets, or databases were overwritten.
- Phase 2 scope and approval gate are explicit.

## Phase 2A - Backend and authentication foundation

**Status:** Implemented on `feat/phase-2a-auth-foundation`; final commit hash is recorded in `PHASE_2A_REPORT.md`.

Scope delivered: Fastify API, PostgreSQL/Drizzle initial schema and migration, roles, Argon2id email/password registration/login, verification/reset tokens, hashed database sessions, CSRF protection, rate limits, audit events, local file mail capture plus SMTP adapter, protected profile UI, role guards, and auth integration/browser checks.

Acceptance evidence: isolated PostgreSQL migration and seed succeed; auth API integration tests pass; backend typecheck and frontend build pass; browser registration, verification, login, refresh persistence, profile update, and logout pass at desktop/mobile widths. Existing editor/project data remains a client-side prototype and is not persisted by this phase.

Known follow-up before production: provision an approved SMTP provider, deploy behind TLS, configure secure cookies, review transitive development-tool advisories, add automated E2E to CI, and apply backup/restore procedures to the production database.

## Phase 2B — Project management and persistence

Implemented on `feat/phase-2b-project-persistence`: private owner-scoped project lifecycle, settings/drafts/revisions/activity tables, additive migration, versioned shared state schema v1, optimistic writes and idempotency; real dashboard library/actions; persisted wizard/editor preferences; debounced autosave, local recovery, explicit conflicts, save-and-exit and navigation guards. No processing, uploads, billing or render output was introduced.

Acceptance: existing five auth regressions plus ten real PostgreSQL project integration tests; committed Playwright flows for lifecycle, refresh, editor settings, network failure/recovery, concurrent tabs and stale response handling at the five requested viewport sizes. Final executed outcomes and commit are in PHASE_2B_REPORT. Two existing browser auth bugs (duplicate Strict Mode verification and bodyless JSON logout) were fixed under regression coverage.

## Phase 2C — Localization, responsive workspace and onboarding

**Implementation checkpoint: 2026-11-27.** Source now contains:

- i18next/react-i18next with six namespaces (`common`, `home`, `auth`, `projects`, `workspace`, `tour`), 355 EN keys with matching MY keys, Myanmar default, local signed-out preference and database authenticated preference.
- Locally served Plus Jakarta Sans/Padauk 400/700 WOFF2 files and SIL OFL 1.1 license notices; actual original `/brand/david-logo.jpg`, not a replacement mark.
- Central CSS tokens, reusable controls and responsive public/auth/dashboard/wizard/editor surfaces. Editor panel tabs and laptop inspector overlay retain real saved project settings; source selection does not upload bytes.
- Four-step versioned onboarding with next/back, skip/finish, locale switching and replay; authenticated preferences GET and CSRF-protected PATCH persist completion/locale without changing project drafts.
- Lazy home/auth/dashboard/project-workspace route surfaces with localized Suspense loading; existing navigation guards and auth/project/autosave remain in place.
- Repeatable `scripts/test-phase2c.sh` for isolated migrations, types, localization, API tests, separate production output and optional six-viewport browser checks.

Acceptance targets (not final executed results): switching locale preserves route/project/wizard/draft; signed-out reload and authenticated session restore use the correct preference; keyboard users can complete/skip/replay the tour; CSRF and owner privacy regressions remain enforced; dashboard/wizard/editor/tour remain usable in both locales at 1440×900, 1280×720, 1024×768, 768×800, 390×844 and 360×740.

Final tests, screenshots, measured bundle/runtime performance, review origin/API specifics and limitations are recorded by the verification owner in `PHASE_2C_REPORT.md` and `PERFORMANCE_REPORT.md`; source implementation alone is not a passing-test or performance claim. Safe review builds use `/tmp/capdub-phase2c-build`, never the public 5180 preview or its `dist/`.

Historical Phase 2C gate: stop before separately approved Phase 2D. That approval is now recorded by the Phase 2D section below; queues, FFmpeg, Remotion, AI providers, billing and deployment remain outside it. Activity/idempotency retention is only a bounded proposal in ARCHITECTURE; no cleanup or record deletion is enabled.

## Phase 2D — Secure media upload and object storage

Approved scope: provider-agnostic S3-compatible adapter; private isolated local storage without production credentials; additive asset/session/part/project-reference/accounting/event tables; authenticated/CSRF/owner-safe control APIs; atomic quota reservations; real direct single/multipart browser transfers, byte progress/retry/cancel/reselect-and-resume; bilingual responsive media library; persisted source asset IDs compatible with schema version 1; native authorized original preview with signed URL refresh; reference-aware deletion requests.

Provisional defaults: video 2 GiB, image 20 MiB, audio 200 MiB, quota 5 GiB, multipart threshold 64 MiB, part size 16 MiB, two concurrent parts and two active uploads per user. These are configuration, not tested capacity or pricing. Basic signatures and streaming checksum do not claim malware/full codec validation or 120-minute duration enforcement.

Acceptance requires existing Phase 2C API/browser regressions plus real isolated S3 single/multipart integrity, ownership/quota/race/expiry/cancel/recovery/reference tests, native playback/seek, bilingual/mobile UI and measured resource evidence. Exact results and limitations belong in PHASE_2D_REPORT, not this plan. Local S3 verification and production R2 verification are distinct.

Stop after Phase 2D. No FFmpeg, FFprobe, scene detection, Redis/BullMQ, transcription, translation, voice synthesis, Remotion, rendering, billing or production rollout is approved. Retention periods remain proposals; no automatic production purge/customer deletion is enabled.

## Phase 3A — Media processing foundation

Approved: project-specific private Redis/BullMQ, independent restricted non-root TypeScript worker, additive PostgreSQL jobs/attempts/events/artifacts/outbox, authorized source resolution, idempotent fenced execution/retries/cancel/timeouts/heartbeat/stall recovery/reconciliation, controlled FFprobe metadata, conservative admission/execution resource ceilings, owner-private processing APIs, compact bilingual polling/media metadata UI, real infrastructure/security/recovery/browser tests and measurements.

Acceptance: preserve existing functionality/data/previews; prove real video/audio probing and invalid-media handling, ownership including privileged-role non-bypass, durable queue consistency/crash recovery, safe cancellation/cleanup, bounded resources and responsive API/UI. Record exact checks, versions, topology, metrics and limits in PHASE_3A_REPORT and operational docs. Development fixtures do not certify production capacity or malware safety.

Phase 3A stopped at this boundary; the separately approved Phase 3B below changes what is currently implemented. AI transcription/translation/voice, final rendering, billing and production rollout remain future work. The broader Phase 3 blueprint below is not authorization for those features.


## Phase 3B — Media intelligence and inspection

Scope: extend the private worker with bounded FFmpeg scene cuts and 30-second fallback, scene-aware timeline-sampled JPEG keyframes/thumbnail, mono PCM audio/waveform from validated selected stream (first audio by default, optional global stream index), and H.264/AAC preview proxy. Add version-1 microsecond-timeline manifest with source/config/audio-stream provenance and scene/frame links, private per-attempt object references, owner-account generated-byte reservation/settlement, authenticated artifact links and EN/MY inspection controls without replacing originals or project persistence. Use additive `0005_phase3b_media_intelligence.sql` and preserve :5180/:5194/:5196 previews. Test/e2e isolation identities are specified in PHASE_3B_REPORT. Acceptance requires real worker/API/browser/security/regression checks and bounded measurements; Phase 3B results remain pending verification. Rollback is Phase 3A checkpoint `588091dcd7` from a separate checkout without deleting schema/data/objects. Reconciliation cleans stale pending attempts only; ready derivatives persist, charged, until an explicitly reviewed lifecycle. No AI transcript/caption, final render, billing or production rollout is implied. See MEDIA_ANALYSIS_MANIFEST and operation-specific docs.

## Phase 3 - Media ingestion and captions (P0/P1)

Scope:

- Direct multipart upload to private object storage.
- Server-side type, size, checksum, and media metadata validation.
- Malware scan and quarantine state.
- FFprobe metadata extraction and FFmpeg normalization.
- Transcription adapter, caption cue model, caption editor, timing validation, and WebVTT/SRT import/export.
- Real preview media and caption rendering in the editor.

Acceptance criteria:

- A supported source uploads without exposing permanent storage credentials.
- An unsupported or oversized file receives a localized, actionable error.
- Every asset has verified duration, dimensions, codec metadata, and scan state before processing.
- Caption cues are ordered, non-overlapping within the selected policy, editable, and previewed at the correct time.
- Failed jobs are visible, retryable where safe, and do not consume credits twice.

## Phase 4 - Translation, recap scripts, voice, and dubbing (P1)

Scope:

- Provider-neutral transcription, translation, script-generation, and voice adapters.
- Burmese translation workflow with source/target language metadata.
- Movie recap script editor with generated draft provenance and human override.
- Voice preview, voice generation, audio normalization, alignment, and timeline placement.
- Credit reservation before provider calls and reconciliation after completion.

Acceptance criteria:

- Re-running the same job key does not create duplicate provider charges or duplicate assets.
- Provider failures map to stable internal error classes and localized UI messages.
- Generated text and audio retain provider/model/version metadata for auditability.
- A user can edit generated content before it reaches the render pipeline.
- Voiceover and captions remain synchronized within the approved timing tolerance.

## Phase 5A–5F — Video composition, rendering and export (P1)

**Implemented and locally verified on 2026-12-10.** Changes remain uncommitted in the existing workspace; pre-existing UI work is preserved.

| Phase | Delivered | Executed acceptance |
|---|---|---|
| 5A | Versioned strict composition schema, owner-scoped immutable revisions and source snapshots | Reject unsupported presets, invalid caption timing, gaps/overlaps, foreign sources, stale revisions and source overflow |
| 5B | Manual source clip assembly, trim/reorder/remove, fit, pinned voice version and captions | Exact source-frame comparison for reordered/trimmed 1080p clips; voice source integration |
| 5C | Shared Remotion component in Player and worker; packaged Myanmar/Latin Padauk fonts | Browser seek/playable media, saved-revision reload, font-load gate, caption frame inspection |
| 5D | PostgreSQL outbox, Redis delivery, leases, fenced publication, heartbeat, cancel/retry/recovery and cleanup | Real queued portrait render; interrupted-lease fencing, active cancellation, three-attempt limit, quota/orphan checks |
| 5E | EN/MY export controls/history and private signed MP4 downloads | Browser save → preview → export → download, five viewport sizes, language switch preserves unsaved clips |
| 5F | Integration, browser, real MP4 and build verification; operations runbook | 296 tests across 18 files in combined regression run; final expanded render suite 18/18; build/types/localization passed |

See `RENDER_WORKER.md` and `PHASE_5F_REPORT.md`. Preview shows the saved composition revision. Original source audio and measured narration have independent volume controls. Four 30 FPS H.264/AAC presets are supported: 1280×720, 1920×1080, 720×1280 and 1080×1920. Automatic editorial decisions, transitions, graphic layers, real-money billing and payment integrations remain future work.

### Historical broader Phase 5 blueprint (not additional authorization)

Scope:

- Canonical composition schema for media layers, captions, audio tracks, transitions, and output settings.
- Remotion Player preview driven by the canonical schema.
- Remotion server render or render service plus FFmpeg post-processing where required.
- Render queue progress, cancellation policy, output retention, and signed downloads.
- Credit pricing, reservations, refunds, payment webhooks, and billing UI.

Acceptance criteria:

- Preview and exported output use the same composition input and match within documented rendering tolerances.
- A render survives worker restart and ends in one terminal state.
- Download links expire and cannot be used by another workspace.
- Billing webhook retries are idempotent and ledger entries are auditable.
- A user sees meaningful progress and localized failure recovery actions.

## Phase 6 - Admin, hardening, and scale (P2)

Scope:

- Admin dashboard for users, workspaces, jobs, provider health, credits, and moderation/quarantine.
- Rate limits, abuse controls, retention automation, deletion workflows, and support tooling.
- Accessibility and responsive hardening across supported viewport classes.
- Load tests for upload initiation, job polling/events, render queue, and concurrent editor drafts.
- Disaster recovery drills, cost dashboards, and runbooks.

Acceptance criteria:

- Admin actions are role-protected and audited.
- Deleting a workspace removes database records and object-storage data according to policy.
- SLOs and alert thresholds are documented and exercised in staging.
- Critical user journeys pass browser, API, and worker regression suites.
- Recovery from database, queue, and worker failure is demonstrated without data corruption.

## Historical Phase 1 backlog by priority (foundation items superseded above)

### P0

- Confirm product limits and workspace model.
- Add route and server-state foundation.
- Add localization catalog and locale persistence.
- Add auth and authorization boundaries.
- Add project persistence and autosave.
- Define upload contract and private storage.
- Define job and error state models.

### P1

- Implement media metadata and normalization.
- Implement transcription and caption editing.
- Implement provider adapters for translation, script, and voice.
- Implement canonical composition schema and real preview.
- Implement render queue and signed export.
- Implement credits ledger and billing adapter.

### P2

- Admin operations.
- Cost and quality analytics.
- Scale testing and worker autoscaling.
- Full tour analytics and product experimentation.
- Advanced timeline editing and collaboration.

## Product decisions carried forward for future media/production phases

1. Maximum source size, duration, formats, and output resolutions.
2. Whether a user belongs to one workspace or many, and which roles are required.
3. Whether users may delete or export all raw and derived media immediately.
4. Preferred identity, payment, and initial AI vendors, while preserving adapter boundaries.
5. Credit pricing unit: source minutes, output minutes, provider cost, or a hybrid.
6. Target service regions and data residency requirements.
7. Required browser support and accessibility conformance target.

## Phase 3C — Automated media processing workflow

Approved scope: a durable, dependency-aware pipeline over the existing jobs/outbox/worker/reservation stack — no competing processing framework. Delivered: additive `0006_phase3c_pipeline_workflow.sql` (runs, stages, dependency edges, events, config versions, manifests); versioned Quick Analysis, Full Analysis and Audio Preparation presets with explicit dependencies, required/optional classification and validated overrides; artifact reuse bound to source fingerprint + configuration + algorithm versions; a bounded owner-scoped shared source workspace and waveform reuse from the pipeline's own verified audio artifact; real FFmpeg stage progress with honest indeterminate states and samples-gated ETA; cancel/retry-stage/resume/reconcile/recovery; owner-scoped pipeline APIs including a version-2 AI-ready manifest endpoint; AI Create Wizard analysis panel; account and project processing center; full EN/MY localization.

Explicitly out of scope and not implemented: external AI providers, transcription, visual AI analysis, recap generation, translation, voice generation, dubbing, Remotion, final rendering, billing, and production deployment. `readiness` in the manifest describes local artifact availability only.

Rollback boundary: `rollback/phase-3c-before-3c` at `8ad75fb07ee00d587a0af0e51c4f04b0bfe89a6a`. Retain the additive migration, all runs/stages/manifests/artifacts and account reservations; never drop tables, clear buckets or purge generated media as part of an application rollback.

## Phase 4A — AI provider gateway

Approved scope: a provider-neutral execution gateway behind adapters, encrypted credential storage, a closed capability vocabulary, a deterministic mock protocol, and a Super Admin management surface. Delivered: additive `0007_phase4a_ai_providers.sql`; `server/ai/{credentials,destination,adapters,gateway,connection-test,service,routes,config}.ts`; `shared/ai.ts`; the bilingual `/admin/ai` console; and the Phase 4B transcription contract as a validated, unimplemented type.

Only `text_generation` and `structured_json` execute, over `openai_chat`, `openai_responses` and `mock`. Gemini, ElevenLabs, vision, speech-to-text, text-to-speech, translation and embeddings are catalogued as interface-only and refuse at the adapter boundary. No fabricated AI output exists anywhere in this phase.

Explicitly out of scope and not implemented: transcription, visual AI analysis, recap generation, translation, voice generation, dubbing, Remotion, final rendering, billing and production deployment.

Rollback boundary: `rollback/phase-3c-before-4a`. Retain migration `0007`, all encrypted credentials, usage records and audit history; never drop the AI tables or clear credentials as part of an application rollback.

## Phase 4B — transcription engine

Implemented in `feat/phase-4b-transcription`, base checkpoint `b08a2dd` followed by completion repairs: real STT wire adapters, durable asynchronous runs/chunks/outbox, bounded private PCM slices, timestamp normalization, deterministic conservative merging, immutable manual revisions, exports and bilingual Transcript Studio. Completed verification and material limitations are in `PHASE_4B_REPORT.md`; commercial accuracy/cost verification remains pending. Rollback boundary is `rollback/phase-4a-before-4b` (`2671f14`), retaining migrations and media. Stop after Phase 4B: visual AI, recap, translation, voice, dubbing, rendering, billing and production deployment require separate approval.

## Phase 4C — Translation engine

Delivered on `feat/phase-4c-translation`: generic-language translation of a completed transcript's selected immutable revision, source/target metadata and pinned provider/model/contract/adapter/prompt provenance; dedicated gateway chat-completions and deterministic mock adapters; additive `0010_phase4c_translation.sql`; fenced durable runs/batches/attempts/outbox, bounded segment calls, conservative identity merge and unknown-outcome handling; reserve-before-call/reconcile-after-completion internal accounting; immutable machine revision 1 and optimistic text-only human revisions; selected-revision SRT/VTT exports; and bilingual EN/MY Transcript Studio translation controls, source/translation comparison, revision viewing, editing and download.

Acceptance evidence and known limitations are recorded in `PHASE_4C_REPORT.md`; module boundaries, API, configuration and recovery policy are in `TRANSLATION_ARCHITECTURE.md`. Repeated job keys and semantic execution aliases reuse durable work, accounting links and revisions. Provider failures use stable localized error codes. Every translated segment retains its source identity, count, order and exact integer-microsecond start/end timings. Human edits are available before any render integration; no render consumer is introduced.

Stop boundary: Phase 4C only. No visual AI, recap generation, voice synthesis, dubbing, Remotion, final rendering, billing, payments, production deployment, service restart, commit or push is included. Verification uses synthetic mock providers only; no commercial translation-quality/cost claim. Roll back by application version while retaining migration 0010, source media, revisions, attempts and accounting records.

## Phase 4D — Recap script generation

Approved scope: movie-recap narration from a selected published transcript revision or sealed completed translation revision, source-language derivation and immutable source snapshots; generic target languages with English/Myanmar controls, validated neutral/engaging/dramatic styles and short/standard/detailed length bounds; versioned dedicated chat-completions/mock gateway capability and purpose `recap`; additive `0011_phase4d_recap.sql`; bounded source batches, deterministic ordered assembly, fenced durable runs/attempts/outbox, BullMQ dispatch/reconciliation/startup recovery, idempotent keys and semantic aliases; shared reserve/reconcile internal USD accounting; immutable provider draft and complete manual revision snapshots with optimistic fencing; owner-scoped API, selected-version plain-text exports and bilingual Transcript Studio Recap panel.

Acceptance requires executed recap unit/integration/API checks, existing translation and AI gateway regressions, server typecheck, production build and supported synthetic EN/MY browser scenarios. Results and limitations are recorded in `PHASE_4D_REPORT.md`; contracts, API/export format, configuration and recovery policy are in `RECAP_ARCHITECTURE.md`. Synthetic `MOCK_RECAP` output proves execution behavior only; it does not establish commercial narration quality or linguistic accuracy.

Stop boundary: Phase 4D only. No voice synthesis, dubbing, alignment, Remotion, rendering, billing, payments, production deployment, service restart, commit or push. Preserve migration 0011, source snapshots, script revisions, attempts and accounting on application rollback. Changes remain uncommitted for review.

## Phase 4E — Voice synthesis and dubbing

Approved scope: voice configuration records tied to gateway provider/model; dedicated versioned `vibi_tts` and deterministic playable `mock_tts` adapters with purpose `voice`; additive `0012_phase4e_voice.sql`; completed recap script-version pinning; owner/idempotency/semantic alias reuse; durable line batches, attempts, outbox, leases, BullMQ dispatch and conservative recovery; character reserve/reconcile internal USD accounting; owner-private raw and loudness-normalized artifacts with real FFprobe duration; deterministic sequential placement with advisory overflow; one combined voiceover WAV and synchronized SRT/VTT; immutable single-line regeneration reusing unchanged audio; consented cached voice previews; owner-scoped API and English/Myanmar Dubbing panel in Transcript Studio; Super Admin voice controls.

Normalization defaults to integrated −16 LUFS and true peak −1 dB. Placements use measured normalized durations and a configurable 200,000 µs gap, never trim, pad or accelerate individual speech to advisory windows. Full voice/provider/configuration/version provenance remains pinned. Unknown sent outcomes cannot be blindly retried. Historical dubbing versions remain readable while newer work runs or fails.

Verification evidence is recorded in `PHASE_4E_REPORT.md`; module/API/configuration/recovery details are in `VOICE_ARCHITECTURE.md`. Synthetic tones prove media execution, synchronization and provenance, not speech quality or commercial billing accuracy.

Stop boundary: no Remotion, video composition/rendering, billing, payments or production deployment. No service restart, commit, push or branch change. Preserve migration 0012, pinned scripts/voices, raw/normalized/combined artifacts, immutable versions, attempts and accounting on application rollback. Changes remain uncommitted for review.

Historical authorization: the Phase 4E stop boundary superseded Phase 4D at delivery. The later explicit Phase 5A–5F authorization at the top of this plan now supersedes the restriction on Remotion and rendering; retain both earlier records for rollback review.

Keep the historical Phase 4D and Phase 4E stop boundaries as recorded evidence. Current work and remaining production limits are described in `PHASE_5F_REPORT.md`.

