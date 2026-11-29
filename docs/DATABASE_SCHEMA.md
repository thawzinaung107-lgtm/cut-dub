# Database Schema

## Scope

Phases 2A–2D provide identity, private projects/preferences and private media uploads. Phase 3A adds durable processing jobs, attempts, events, probe metadata and an outbox. Phase 3B adds generated analysis manifests, private artifact references and logical quota reservations; billing, AI transcription and final rendering remain outside scope.

## Tables

| Table | Purpose | Key constraints/indexes |
|---|---|---|
| `users` | Email identity, Argon2id password hash, verified/disabled state | UUID PK; unique normalized email; created/updated UTC timestamps |
| `user_profiles` | Display name and optional avatar URL | One-to-one user PK/FK, cascade delete |
| `roles` | Role catalog: `user`, `admin`, `super_admin` | UUID PK; enum and unique role name |
| `user_roles` | User-to-role assignment | Composite PK; FKs cascade; role index |
| `sessions` | Hashed opaque session token, expiry, revocation, last use | UUID PK; unique token hash; user and expiry indexes |
| `email_verification_tokens` | Hashed, single-use email verification tokens | UUID PK; unique token hash; user index; expiry and consumed time |
| `password_reset_tokens` | Hashed, single-use password reset tokens | UUID PK; unique token hash; user index; expiry and consumed time |
| `user_preferences` | Locale preference | One-to-one user PK/FK, default `en` |
| `audit_events` | Auth and administrative event record | UUID PK; nullable user FK; user and event/time indexes |
| `drizzle.__drizzle_migrations` | Applied migration history managed by Drizzle | Migration hash/timestamp maintained by Drizzle |

All IDs use PostgreSQL UUIDs. All application timestamps are `timestamptz` in UTC. Role names are a PostgreSQL enum. Passwords, sessions, and one-time tokens are not stored in plaintext.

## Phase 2B tables

| Table | Purpose | Constraints |
|---|---|---|
| `projects` | UUID owner/title/description/type/status/revision and lifecycle timestamps | owner FK; title/description length checks; positive revision; owner+sort/lifecycle/type/status indexes |
| `project_settings` | one-to-one language/aspect/resolution preferences | project PK/FK; supported-value CHECK constraints |
| `project_drafts` | current schema-versioned JSONB wizard/editor state | project PK/FK; object/schemaVersion CHECK; updated UTC time |
| `project_revisions` | immutable full metadata/settings/state snapshots | composite project/revision PK; positive revision; JSONB object CHECK |
| `project_activity` | UUID actor/event/revision/time | project+actor FKs; enum event; project/time and actor/time indexes |
| `project_idempotency` | per-user UUID key, request fingerprint and replay response | owner/key PK; SHA-256 fingerprint format; response status CHECK |

Migration `0001_gorgeous_paibok.sql` is additive and generated from `db/project-schema.ts`. Apply with the same `npm run db:migrate`; rerunning is safe via Drizzle's migration journal. `currentStep` is canonical in versioned JSONB, not duplicated relationally. All times are `timestamptz`; all identifiers are UUIDs. Snapshot retention is latest 30 per project, pruned in the write transaction. Activity/replay retention is owner-lifetime pending an approved purge policy.

The Phase 2B migration was applied only to isolated `capdub_phase2b_test` and `capdub_phase2b_e2e_test` databases on the existing loopback PostgreSQL container. The Phase 2A development database was not migrated by this phase. No public database port or new container was created.
## Phase 2C/2D additive schema

`0002_welcome_tour_preferences.sql` changes the preference default to `my` and adds tour version/completion. Phase 2D adds `media_assets`, `media_uploads`, `media_upload_parts`, `project_media`, `media_accounts` and `media_events`, defined in `db/media-schema.ts` and exported through the existing schema entrypoint. See MEDIA_ASSET_SCHEMA and the exact migration/target evidence in PHASE_2D_REPORT.

Sizes and account totals use integer byte accounting; positive/nullable media metadata remains unverified until future probing. Asset objects have random server-owned staging/final keys, fixed checksums, independent transfer/validation status and soft deletion. Upload request replay is owner/key scoped. Account locking protects used-plus-reserved quota and active-session bounds under concurrent initialization; completion transfers accounting once. Relations protect shared assets across project duplication, history, archive and trash. No existing Phase 2A/2B/2C database is implicitly migrated by the new code, and no automatic storage purge or destructive down migration is supplied.

## Phase 3A processing tables

Migration `0004_phase3a_processing.sql` is additive and handwritten for explicit queue/lease invariants. `processing_jobs` stores UUID owner/project/source, media_probe type, status/progress, cumulative bounded attempts, replay identity, dispatch generation, configuration/output, sanitized error, timestamps, cancellation and fenced lease. `processing_outbox` commits scheduling with application creation/retry. `processing_attempts` retains per-execution heartbeat/outcome; `processing_events` retains safe transitions; `processing_artifacts` uniquely stores verified JSON probe metadata per job/kind. No original/derived object is physically deleted or generated by these tables.

Partial uniqueness permits one active queued/running/cancelling job per owner. CHECK constraints enforce terminal timestamps, active leases, attempt bounds and completed output/progress. A unique owner/idempotency key and fenced completion transactions prevent duplicate accepted executions/results. Queue IDs and lease/storage internals stay out of HTTP DTOs. Existing `media_assets` width/height/duration/codec_metadata gain verified probe values; transfer validation remains backward compatible and does not mean malware scanning. See JOB_QUEUE_ARCHITECTURE for transitions and PHASE_3A_REPORT for actual selected migration targets/results.



## Phase 3B additive generated-media tables

`migrations/0005_phase3b_media_intelligence.sql` expands the `processing_jobs.type` CHECK to the six new operation types while preserving `media_probe`. `processing_analyses` stores a unique job-linked, schema-version-1 JSONB manifest and operation kind. `processing_generated_artifacts` records per-attempt private object key, owner, kind, zero-based ordinal, size/checksum/ETag, metadata, timestamps and pending/ready/deleting status; uniqueness covers object key and `(job_id,attempt_id,kind,ordinal)`. `processing_generation_reservations` records per-job owner, reserved bytes, actual bytes and reserved/settled/released state. The migration does not install an object-purge scheduler. The old `processing_artifacts` table remains for `probe_metadata` only. See MEDIA_ANALYSIS_MANIFEST for consumer fields and accounting/retention rules. Apply the additive migration only to an expressly selected isolated Phase 3B database, not automatically to existing customer or preview databases.

## Migration

Initial migration: `migrations/0000_initial_auth.sql` (generated from `db/schema.ts`). Apply with `npm run db:migrate`. Seed roles with `npm run db:seed`. Both use `DATABASE_URL` and operate only on the configured database. Never run against a production URL without a reviewed backup and change window.

Drizzle migration generation: `npm run db:generate -- --name=descriptive_change`. Inspect generated SQL before applying. Production migration transactions are managed by PostgreSQL/Drizzle; destructive SQL requires an explicit reviewed migration and backup plan.

## Rollback

Preferred rollback is application rollback while preserving additive identity data. The initial migration has no automatic destructive down migration. To fully remove the Phase 2A schema locally, stop the app and remove only the isolated project container/volume after confirming no valued data remains. Do not use destructive reset commands against any shared or production database.

## Roles and permission invariants

- Registration assigns `user` only.
- Admin and Super Admin assignments are operator-only and audited.
- API authorization derives roles from the database on authenticated requests.
- Profile/preferences deletion cascades with the owning user; audit records retain a null actor reference after account deletion.

## Phase 3C pipeline tables (migration `0006_phase3c_pipeline_workflow.sql`)

The migration is strictly additive. It reuses `processing_jobs`, `processing_attempts`, `processing_events`, `processing_outbox`, `processing_generated_artifacts` and `processing_generation_reservations` unchanged apart from allowing a deterministic per-stage idempotency key.

| Table | Key columns | Purpose |
|---|---|---|
| `pipeline_config_versions` | `preset`, `version`, `definition_checksum` (unique triple), `definition` JSONB, `algorithms` JSONB | Immutable preset definition and algorithm versions a run was created with |
| `pipeline_runs` | `owner_id`, `project_id`, `source_asset_id`, `pipeline_type`, `pipeline_version`, `preset`, `preset_version`, `config_version_id`, `input_config`, `source_fingerprint`, `state`, `progress`, `current_stage`, `required_stages`, `optional_stages`, `idempotency_key`, `output_manifest_ref`, `reused_from_run_id`, `failure_code`, `failure_retryable`, `cancel_requested_at`, timestamps | The durable pipeline record. `UNIQUE(owner_id,idempotency_key)`; at most one active row per owner |
| `pipeline_stages` | `run_id`, `stage_key`, `kind`, `ordinal`, `required`, `weight`, `job_id`, `job_type`, `job_generation`, `state`, `progress`, `indeterminate`, `error_code`, `retryable`, timings | One row per preset stage. `UNIQUE(run_id,stage_key)`, `UNIQUE(job_id)` |
| `pipeline_stage_dependencies` | `stage_id`, `depends_on_stage_id` | Explicit dependency edges; self-edges forbidden by `CHECK` |
| `pipeline_events` | `run_id`, `stage_id`, `event_type`, `detail` JSONB, `created_at` | Append-only transition log surfaced by the history endpoint |
| `pipeline_manifests` | `run_id` (unique), `schema_version`, `manifest` JSONB | Version-2 AI-ready manifest; one per completed run |

Constraints enforce `state <> 'completed' OR progress = 100`, that `cancelling`/`cancelled` always carry `cancel_requested_at`, and that only allowed state values are stored. `output_manifest_ref` is a nullable FK to `pipeline_manifests` with `ON DELETE SET NULL`. All new tables cascade from `pipeline_runs`; `pipeline_runs` references `projects`/`media_assets` with `ON DELETE RESTRICT` so a run's source identity cannot silently disappear.

Indexes: `pipeline_runs_one_active_owner` (partial unique on active states), `pipeline_runs_owner_project_created`, `pipeline_runs_recovery`, `pipeline_stages_ready`, `pipeline_stages_run`, `pipeline_stage_dependencies_parent`, `pipeline_events_run`.

No table stores object bytes, signed URLs, credentials or queue payloads. Reused runs store `reused_from_run_id` and a re-stamped manifest; they do not copy artifacts or create new reservations.

## Phase 4A AI provider tables (migration `0007_phase4a_ai_providers.sql`)

Strictly additive; no Phase 3C table is altered except the `attempts >= 0` correction on the new usage table introduced in this same migration.

| Table | Key columns | Purpose |
|---|---|---|
| `ai_providers` | `name` (unique, case-insensitive), `provider_type`, `protocol`, `base_url`, `enabled`, `credential_ciphertext`, `credential_mask`, `credential_key_id`, `credential_version`, timeouts, `max_retries`, `health` | One configured endpoint. `CHECK`s require ciphertext, mask and key id to be present or absent together |
| `ai_models` | `provider_id`, `model_id`, `display_name`, `capabilities[]`, `context_window`, `max_output_tokens`, `input_cost_per_million`, `output_cost_per_million`, `pricing_currency`, `priority`, `enabled` | Model catalogue per provider. `UNIQUE(provider_id, model_id)`; capability vocabulary closed by `CHECK`; pricing either complete or absent |
| `ai_capability_routes` | `purpose` (unique), `capability`, `primary_model_id`, `fallback_model_id`, `fallback_authorized`, `enabled` | Purpose → model routing. `CHECK`s forbid an unauthorized or self-referential fallback |
| `ai_provider_health_checks` | `provider_id`, `kind`, `result`, `latency_ms`, `model_count`, `checked_by` | Bounded history of connection tests with sanitized outcomes |
| `ai_request_usage` | `owner_id`, `provider_id`, `model_id`, `purpose`, `capability`, `outcome`, `usage_source`, token counters, `estimated_cost_micros`, `cost_basis`, `duration_ms`, `correlation_id`, `attempts`, `error_code` | One row per generation request. `attempts` may be `0`: a preflight failure honestly records that no provider call happened |
| `ai_request_attempts` | `usage_id`, `attempt_number`, `outcome`, `http_status`, `error_code`, `duration_ms` | Per-attempt detail; `UNIQUE(usage_id, attempt_number)` |
| `ai_provider_audit_events` | `provider_id`, `model_id`, `actor_id`, `event_type`, `detail` JSONB | Operator actions. `detail` is object-typed and never contains a credential |

No table stores plaintext credentials, signed URLs, prompt bodies or raw provider payloads. `owner_id`, `provider_id` and `actor_id` are `SET NULL` on delete so accounting and audit history survive. Models cascade from providers; routes `RESTRICT` model deletion so a live route cannot dangle.

Indexes: `ai_providers_name_unique`, `ai_providers_enabled`, `ai_models_provider`, `ai_models_capabilities` (GIN), `ai_provider_health_checks_provider`, `ai_request_usage_owner_created`, `ai_request_usage_created`, `ai_request_usage_provider`.

## Phase 4B additions

Migrations `0008_phase4b_transcription.sql` and `0009_phase4b_transcription_accounting.sql` add STT model profiles, `transcription_runs`, `transcription_chunks`, `transcription_outbox`, `transcription_events`, `transcript_versions`, `transcript_segments`, `transcript_edits`, `transcription_ai_requests`, and `transcription_budget_reservations`. Integer microseconds remain canonical. Provider originals and manual revisions are separate; optimistic edits reject superseded segment ids. Reserved costs participate in global and per-owner guards. See `TRANSCRIPT_SCHEMA.md` for the complete contract; rollback retains these additive tables and all private artifacts.
