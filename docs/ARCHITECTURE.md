# Cap & Dub Target Architecture

Current development scope: Phase 3C automated media processing extends Phase 3B (`8ad75fb0`) with a durable dependency-aware pipeline orchestrator over the same jobs, outbox, worker, reservations and artifact store, plus versioned presets, a bounded shared source workspace and a version-2 AI-ready manifest. Phase 3B added bounded FFmpeg scene/frame/audio/waveform/proxy jobs, a versioned result manifest and private generated-object references. PostgreSQL remains the durable source of truth; Redis/BullMQ dispatches work to the restricted non-root worker. Phase 4A adds a provider-neutral AI gateway with encrypted credentials, SSRF-guarded adapters, capability routing and a Super Admin console; it executes text generation and structured JSON only. Final rendering, billing and production deployment remain outside scope. Actual Phase 3C execution evidence belongs in PHASE_3C_REPORT and PIPELINE_BENCHMARKS, not in configuration defaults.


## Principles

- Keep the current React UI as the presentation foundation and introduce production infrastructure behind explicit contracts.
- Make every long-running media or AI operation asynchronous, observable, retryable, and idempotent.
- Keep provider-specific SDKs behind adapters. Core business logic consumes Cap & Dub interfaces and normalized domain objects.
- Treat user media as untrusted input. Use private object storage, short-lived signed URLs, isolated workers, and explicit retention.
- Use one canonical project model for the editor, preview player, render worker, and export metadata.
- Prefer boring, inspectable TypeScript services over a distributed system before workload requires it.

## Recommended stack

| Boundary | Recommendation | Reason |
|---|---|---|
| Web app | React + Vite + TypeScript | Matches current code and supports a focused SPA workspace |
| UI styling | Existing Tailwind CSS plus CSS variables | Preserve current visual language while moving literals into tokens |
| Routing | Current History API routing with React lazy/Suspense; router-library adoption deferred | Preserves existing deep links and navigation guards without an unrelated migration |
| API | TypeScript modular service using Fastify and Zod | Small runtime, explicit schemas, strong request validation |
| Database | PostgreSQL with Drizzle (implemented) | Transactions, owner-scoped projects, migrations and preferences |
| Object storage | S3-compatible private bucket | Multipart uploads, lifecycle rules, signed URLs, vendor portability |
| Queue | Redis + BullMQ initially | Delayed jobs, retries, rate limits, progress events |
| Media workers | Node orchestration plus FFmpeg binaries in isolated worker images | Clear operational boundary and reproducible media processing |
| AI integration | Internal provider interfaces with separately deployed adapters | Provider-agnostic core and controlled credential access |
| Observability | OpenTelemetry, structured logs, error tracking, metrics | Trace an upload through processing and render output |
| Auth | OIDC-compatible identity adapter; managed provider in production | Avoid coupling domain model to one identity vendor |
| Billing | Credits ledger plus payment-provider adapter | Usage is auditable and billing vendor can change |
| Video composition | Remotion package only for renderable compositions | Shared deterministic composition input for preview and render |

Do not add these packages during Phase 1. Select versions and install only when the corresponding slice is approved.

## Phase 2A implementation

The repository now contains a sibling `server/` Fastify modular monolith, `db/` Drizzle schema/client/migration runners, and `migrations/` SQL. Authentication owns identity, sessions, verification/reset tokens, profile/preferences, audit events, mail transport, and role guards. It does not own projects, media, AI, billing, queues, or rendering.

The frontend calls same-origin `/api/v1` routes through the Vite development proxy. Production deployment must place the API behind the approved TLS edge. Sessions use an HTTP-only cookie; state-changing authenticated requests also require a matching CSRF header. Development mail is an explicit file capture under `var/mail`; production startup requires SMTP.

## Phase 2B implementation

`server/projects/` owns owner-scoped project lifecycle, settings, versioned JSONB drafts, revisions, activity and idempotency. `db/project-schema.ts` is re-exported by the existing schema entrypoint; `shared/projects.ts` is the common Zod/TypeScript contract. The existing frontend stays under `src/`; no monorepo restructuring was needed.

All reads filter by authenticated owner; admin roles do not bypass project privacy. Writes use a project row lock and expected revision; replay-sensitive mutations use per-owner UUID keys and canonical request fingerprints. Metadata/settings/state/revision/activity/replay write atomically. The last 30 revision snapshots are retained. Project URLs are `/projects/:id` and reopen the saved wizard/editor screen.

`useProjectDraft` owns the debounced single-flight save queue, visible save states, local recovery and explicit conflicts. The dashboard queries real paginated private projects. No source bytes, AI jobs, generated voice, render output or billing objects exist in this phase. See PROJECT_MANAGEMENT, PROJECT_STATE_SCHEMA, AUTOSAVE_AND_RECOVERY and API_CONTRACTS for the implemented contract; earlier workspace/worker topology remains future planning.

Offset pagination was chosen for the initial bounded dashboard; sort plus UUID tie-breaker makes each response deterministic. Live changes can move items between pages. Cursor pagination remains a future scale decision, not an implemented guarantee.

## Phase 2C implementation — 2026-11-27

The existing real auth/project/autosave services remain authoritative. Presentation uses i18next/react-i18next with six EN/MY namespaces and 355 matching English/Myanmar keys, Myanmar default, signed-out `capdub_locale` storage, and authenticated database preference restoration. `server/preferences/` adds authenticated `GET /api/v1/preferences` and CSRF-protected `PATCH` for locale and version-1 tour completion. Strict bounded payload validation and a column-scoped atomic upsert prevent preference changes from overwriting unrelated profile/project data.

`src/App.tsx` uses React lazy imports for home, auth, dashboard and project workspace with localized Suspense skeletons. Catalog resource registration follows the appropriate surface; this is code splitting, not a measured claim about load-time improvement. Existing History API navigation, project route identity and dirty-state guards remain in place.

Local 400/700 Plus Jakarta Sans and Padauk fonts, accompanying OFL 1.1 notices, the original `/brand/david-logo.jpg`, centralized CSS tokens and reusable controls support the responsive shell/editor. Desktop panels become an inspector overlay on laptop and explicit single-panel tabs below 900px; mobile bottom navigation replaces the sidebar below 640px. The persisted four-step tour can be completed/skipped/replayed without creating fake media jobs or exports. No Phase 2D storage/uploads, queues, FFmpeg, Remotion, AI, billing or deployment was introduced.

## Phase 2D media boundary

`server/media/` owns owner-authorized upload sessions, assets, project relationships, multipart tracking, logical quota and activity. `server/storage/` exposes a provider-neutral object-store interface implemented with the S3 protocol. Cloudflare R2 is the preferred future production configuration; isolated RustFS is the local test provider. Credentials never enter frontend configuration.

Browsers upload Blob slices directly to short-lived staging PUT URLs. Completion verifies server-observed size, a streaming full-file checksum and basic signatures, then copies an ETag-pinned source into an immutable private final key that is never browser-writable. Session serialization and metadata-based recovery protect duplicate/ambiguous completion. Native video/audio/image preview uses authorized temporary final-object GET URLs and range requests; Phase 3B adds optional owner-private H.264/AAC proxies for supported video, without guaranteeing universal native decode.

Account-row reservations enforce atomic logical quotas. Duplicated projects share immutable asset references; current/revision references, archive and trash protect restoration. Media deletion requests are soft tombstones, not physical purge. Issued single PUT cancellation can remain charged as quarantine because expiry does not revoke requests already in flight. Physical staging overhead is distinct from logical quota. This Phase 2D upload boundary did not add FFmpeg/queue/AI; later Phase 3A/3B boundaries below add restricted processing, but no production cleanup scheduler, scanner, Remotion, billing or production deployment. See MEDIA_STORAGE, UPLOAD_ARCHITECTURE, MEDIA_ASSET_SCHEMA, STORAGE_SECURITY and R2_CONFIGURATION.

## Phase 3A processing boundary

`server/processing/` separates authenticated job control from standalone worker execution. PostgreSQL persists owner-private jobs, attempts, events, unique JSON probe artifacts and transactional dispatch outbox. Redis/BullMQ carries only job/generation identifiers; periodic reconciliation restores accepted queued work after queue loss. Fenced leases, database heartbeat, exclusive development worker ownership, bounded retries and atomic metadata/result commits protect crash recovery and duplicate delivery.

The non-root worker retrieves only authorized immutable original objects, verifies bytes/checksum, allocates mode-0700 workspaces and executes fixed FFprobe argument arrays inside a private filesystem/network sandbox. Systemd/cgroup and subprocess ceilings reserve host resources. Metadata remains separate from malware scanning or complete decoding. Compact media-library polling shows real localized job states without rewriting project drafts or adding a global processing store. See PROCESSING_WORKER, JOB_QUEUE_ARCHITECTURE, MEDIA_PROBE, RESOURCE_LIMITS and PROCESSING_SECURITY.


## Phase 3B generated-media boundary

The existing worker rechecks checksum-pinned sources and executes fixed FFmpeg operations for scene cuts, scene-aware JPEG keyframes/thumbnail, mono PCM audio from a validated selected stream (default first), waveform peaks and H.264/AAC inspection proxy. Migration `0005_phase3b_media_intelligence.sql` adds a versioned analysis manifest per generated job, per-attempt private artifact records and account-byte reservations. Manifests record source/config provenance, nullable audio start, scene IDs/null scores and frame→scene links; completed objects use owner-authorized short-lived URLs, never browser-visible keys or credentials. Times are media-relative integer microseconds; scenes use half-open intervals. Worker reconciliation cleans only stale pending attempts; ready derivatives remain retained and charged after source/project unlink, when results/link access is denied. No automatic production purge/TTL applies to ready objects. Source-project references and reservations remain critical through retries, cancellation and rollback. No production scalability, AI or final render claim follows. See SCENE_DETECTION, KEYFRAME_EXTRACTION, AUDIO_PROCESSING, PROXY_VIDEO and MEDIA_ANALYSIS_MANIFEST.

## Phase 3C pipeline boundary

`server/pipeline/` adds the orchestration layer without adding a second processing framework. A pipeline run is a PostgreSQL record (`pipeline_runs`) with explicit stage rows (`pipeline_stages`), dependency edges (`pipeline_stage_dependencies`), an append-only event log (`pipeline_events`), versioned preset definitions (`pipeline_config_versions`) and a validated output manifest (`pipeline_manifests`). Every executing stage is an existing Phase 3A/3B `processing_jobs` row created through the unchanged `createJob` service, so leases, fenced attempts, reservations, retries and cancellation all retain their Phase 3A semantics.

The scheduler runs inside the single-worker advisory-lock window and derives the next plan from persisted rows on every tick, so API restart, worker restart and Redis loss cannot lose work intent. Dependencies are data, not array order; a stage becomes eligible only when every dependency is terminal-ok. The existing one-active-job-per-owner invariant is preserved, so eligible independent stages are marked ready and admitted one at a time rather than exceeding the Phase 3A resource policy.

`server/processing/workspace.ts` adds a bounded, owner-scoped, checksum-verified source cache shared by the stages of a run, and waveform generation reuses the run's own verified PCM audio artifact instead of re-decoding the source. Progress comes from FFmpeg `out_time_us` and completed-frame counts; stages without a measurable source stay indeterminate, and the estimated remaining time is withheld until at least two measured stages exist. The version-2 manifest is provider-neutral and readiness-only: it never contains fabricated AI output. See PIPELINE_ORCHESTRATION, PIPELINE_STATE_MACHINE, PROCESSING_PRESETS, AI_READINESS_CONTRACT and PROCESSING_RECOVERY.

## Retention proposal and recovery privacy — not enabled

Verified source behavior: project revisions retain the latest 30 transactionally; activity and idempotency rows currently have no scheduled purge. Local recovery is scoped by user/project key, offered only after authorized project load, and lazily expires after seven days. Successful save, explicit discard or invalid/expired-entry detection removes that entry; logout preserves recoverable entries. These existing rules are distinct from the proposal below.

Proposed bounded production policy, subject to approval: retain project activity for 90 days and idempotency replay responses for at least 30 days after creation. Before adopting a replay cutoff, specify and enforce a client retry horizon no longer than that window (including offline recovery), plus a documented expired-key response that cannot silently execute an old mutation anew. The current API has no such expiry contract; therefore enabling time-based replay deletion now would be unsafe. Legal holds, support needs and deletion obligations require review before final durations are approved.

A future approved maintenance design should use indexed cutoff scans, batches capped at 1,000 rows with a per-run cap and lock timeout, dry-run counts, observed backlog/age metrics, auditable run summaries and a disable switch. Test retry-boundary races and restoration from backup before activation. Do not drop records merely to meet a cap; alert on backlog. This document installs no scheduler, cleanup query or purge, and authorizes no deletion.

Recovery snapshots contain validated text/settings/state and identifiers, not media bytes, passwords or session tokens. User scoping is an application access boundary, not local encryption: browser-profile users, extensions, malware or developer tools may inspect same-origin storage, and XSS remains a threat. Scripts/filenames can themselves be sensitive. Local recovery is not a backup or guaranteed durability under storage denial, quota exhaustion or browser clearing; keep the tab open until a server save succeeds. Do not copy recovery contents into analytics, logs or reports. Clearing browser storage destroys the local copy and is not a server-data deletion mechanism.


## Future logical modules (Phase 1 blueprint; not current filesystem)

```text
apps/web
  routes, workspace shell, localization, editor UI, player UI
packages/domain
  project, asset, caption, audio, composition, job, credit types and invariants
packages/contracts
  API request/response schemas and event payload schemas
packages/video-composition
  Remotion compositions and frame-based visual primitives
services/api
  auth, projects, assets, jobs, credits, admin HTTP modules
services/worker
  queue consumers, media processing, AI orchestration, render coordination
services/provider-adapters
  transcription, translation, script, voice, payments implementations
```

A modular monolith API and one worker service are sufficient for the first production release. Split services only when deployment isolation, scaling, or compliance requires it.

## Future domain boundaries (not implemented workspace tenancy)

### Identity and workspace

`User`, `Workspace`, `WorkspaceMember`, and `Role` own access. Every project, asset, job, and credit ledger entry carries a workspace identifier. Authorization is checked in the API service, never inferred from client state.

### Projects and drafts

A project owns source assets, a composition document, workflow status, and versioned autosave snapshots. Draft writes use optimistic version numbers. The API returns the accepted version and updated timestamp.

### Assets

Assets describe object-storage keys, media metadata, checksum, duration, dimensions, codec, scan status, and lifecycle state. The API never trusts a client-provided MIME type or duration.

### Jobs

A job is an auditable unit of asynchronous work with a type, input version, state, progress, attempt count, error code, and output references. Job handlers are idempotent by job key and input version.

### Credits and billing

A double-entry-style usage ledger records grants, reservations, consumption, release, refund, and payment references. UI balances are derived views, not the source of truth.

## Future media data flow

```mermaid
flowchart LR
  Browser[React web app] -->|authenticated API| API[API modular monolith]
  Browser -->|signed multipart upload| Store[(Private object storage)]
  API --> DB[(PostgreSQL)]
  API --> Queue[(Redis queue)]
  Queue --> Worker[Media and AI worker]
  Worker --> Store
  Worker --> DB
  Worker --> Providers[Provider adapters]
  API --> Billing[Payment adapter]
  Worker --> Render[Remotion/FFmpeg render]
  Render --> Store
```

## API conventions

- Version HTTP endpoints under `/api/v1`.
- Use Zod schemas at the boundary and generate OpenAPI from the same schemas where practical.
- Return stable error codes, localized client messages, and a server correlation ID.
- Use idempotency keys for upload completion, job creation, render requests, and billing webhooks.
- Never return permanent object-storage credentials. Return short-lived signed URLs or proxy through an authorized API.
- Prefer cursor pagination for future assets/jobs/ledger APIs; current project pagination is explicitly offset-based as described above.

## State and events

The frontend may optimistically update local draft state, but server state wins after conflict resolution. Use a query/cache layer for server data and a small editor store for unsaved composition state. Do not put access control, billing, or job truth in client state.

Recommended event names: `asset.uploaded`, `asset.scanned`, `transcription.completed`, `translation.completed`, `script.generated`, `voice.generated`, `render.queued`, `render.progressed`, `render.completed`, `render.failed`, `credits.reserved`, and `credits.released`.

## Future deployment topology (not deployed by Phase 2C)

- CDN/static hosting for the web app.
- Private API service behind TLS and an application gateway.
- Private PostgreSQL with automated backups and point-in-time recovery.
- Redis with persistence appropriate to queue durability.
- Private object storage with lifecycle policies and separate raw/derived prefixes.
- Autoscaled worker pool with CPU workers for FFmpeg and optional GPU workers for future models.
- Separate staging and production provider credentials and buckets.

## Decisions deferred

- Managed identity vendor.
- Payment vendor and tax jurisdiction.
- First transcription/translation/voice providers.
- Maximum source duration, file size, and output resolution.
- GPU requirements after measuring model latency and cost.

## Phase 4B transcription

The implemented STT path has a PostgreSQL run/chunk/outbox ledger, an independently configured BullMQ consumer, fenced and renewed leases, private PCM byte-range preparation, and a deterministic boundary merge. The admitted provider/model stays pinned while routing changes. Unknown post-send outcomes require explicit recovery rather than automatic retransmission. See `TRANSCRIPTION_ARCHITECTURE.md`, `AUDIO_CHUNKING.md`, and `PHASE_4B_REPORT.md` for evidence and limits.
