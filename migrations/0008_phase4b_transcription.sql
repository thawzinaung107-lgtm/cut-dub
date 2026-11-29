-- Phase 4B: durable, resumable speech-to-text transcription over the Phase 3C audio artifact.
--
-- Additive only: no Phase 3A/3B/3C/4A row is dropped or rewritten. Everything here is either a new
-- table, a new nullable column, or a widened constraint on an existing Phase 4A table. Speech-to-text
-- providers bill and limit by audio duration, so the 4A model catalogue gains audio-specific columns
-- and the provider protocol vocabulary gains transcription endpoints. Every new model column is
-- nullable and the widened CHECKs are supersets, so existing provider/model rows stay valid.

-- 1. Provider protocol vocabulary widens to speech-to-text endpoints.
ALTER TABLE ai_providers DROP CONSTRAINT IF EXISTS ai_providers_protocol_check;
DO $$
DECLARE
  constraint_name text;
BEGIN
  -- The Phase 4A protocol CHECK was anonymous, so its generated name is discovered and dropped
  -- before the named superset is added. Re-running on a migrated database is a no-op.
  FOR constraint_name IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'ai_providers'::regclass AND contype = 'c' AND conname <> 'ai_providers_protocol_check'
      AND pg_get_constraintdef(oid) LIKE '%protocol%'
  LOOP
    EXECUTE format('ALTER TABLE ai_providers DROP CONSTRAINT %I', constraint_name);
  END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE ai_providers ADD CONSTRAINT ai_providers_protocol_check
  CHECK (protocol IN ('openai_chat','openai_responses','gemini','elevenlabs','mock','openai_transcriptions','openai_compatible_transcriptions','elevenlabs_transcriptions','mock_transcriptions'));
--> statement-breakpoint

-- 2. Audio/timestamp capability facts on models. Nullable so every Phase 4A row remains valid.
ALTER TABLE ai_models ADD COLUMN IF NOT EXISTS pricing_unit text
  CHECK (pricing_unit IS NULL OR pricing_unit IN ('per_million_tokens','per_audio_minute','per_audio_second','per_request'));
ALTER TABLE ai_models ADD COLUMN IF NOT EXISTS audio_cost_per_minute numeric(18,6)
  CHECK (audio_cost_per_minute IS NULL OR audio_cost_per_minute >= 0);
ALTER TABLE ai_models ADD COLUMN IF NOT EXISTS supported_languages text[]
  CHECK (supported_languages IS NULL OR array_length(supported_languages,1) BETWEEN 1 AND 400);
ALTER TABLE ai_models ADD COLUMN IF NOT EXISTS supported_audio_formats text[]
  CHECK (supported_audio_formats IS NULL OR array_length(supported_audio_formats,1) BETWEEN 1 AND 32);
ALTER TABLE ai_models ADD COLUMN IF NOT EXISTS max_audio_bytes bigint
  CHECK (max_audio_bytes IS NULL OR max_audio_bytes > 0);
ALTER TABLE ai_models ADD COLUMN IF NOT EXISTS max_audio_seconds integer
  CHECK (max_audio_seconds IS NULL OR max_audio_seconds > 0);
ALTER TABLE ai_models ADD COLUMN IF NOT EXISTS timestamp_granularity text
  CHECK (timestamp_granularity IS NULL OR timestamp_granularity IN ('none','segment','word','character'));
ALTER TABLE ai_models ADD COLUMN IF NOT EXISTS supports_language_detection boolean NOT NULL DEFAULT false;
ALTER TABLE ai_models ADD COLUMN IF NOT EXISTS supports_diarization boolean NOT NULL DEFAULT false;
--> statement-breakpoint
-- Pricing must be complete for whichever unit it is expressed in: the token triple, or audio rate plus
-- currency. Each form is complete on its own and neither is ever stored half-configured.
ALTER TABLE ai_models DROP CONSTRAINT IF EXISTS ai_models_input_cost_per_million_output_cost_per_million_pricing_currency_check;
ALTER TABLE ai_models DROP CONSTRAINT IF EXISTS ai_models_pricing_complete;
DO $$
DECLARE
  constraint_name text;
BEGIN
  FOR constraint_name IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'ai_models'::regclass AND contype = 'c' AND conname <> 'ai_models_pricing_complete'
      AND pg_get_constraintdef(oid) LIKE '%input_cost_per_million%'
      AND pg_get_constraintdef(oid) LIKE '%pricing_currency%'
  LOOP
    EXECUTE format('ALTER TABLE ai_models DROP CONSTRAINT %I', constraint_name);
  END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE ai_models ADD CONSTRAINT ai_models_pricing_complete CHECK (
  (input_cost_per_million IS NULL AND output_cost_per_million IS NULL AND pricing_currency IS NULL)
  OR (input_cost_per_million IS NOT NULL AND output_cost_per_million IS NOT NULL AND pricing_currency IS NOT NULL)
  OR (audio_cost_per_minute IS NOT NULL AND pricing_currency IS NOT NULL)
);
--> statement-breakpoint
-- An audio rate is only meaningful as a per-audio-minute price.
ALTER TABLE ai_models ADD CONSTRAINT ai_models_audio_pricing_unit CHECK (
  audio_cost_per_minute IS NULL OR pricing_unit IS NULL OR pricing_unit = 'per_audio_minute'
);

-- 3. Durable transcription runs: one row per requested transcription of a verified audio artifact.
CREATE TABLE transcription_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  source_asset_id uuid NOT NULL REFERENCES media_assets(id) ON DELETE RESTRICT,
  -- The Phase 3C run whose version-2 manifest supplied the verified audio artifact and timeline.
  manifest_run_id uuid NOT NULL REFERENCES pipeline_runs(id) ON DELETE RESTRICT,
  audio_artifact_id uuid NOT NULL REFERENCES processing_generated_artifacts(id) ON DELETE RESTRICT,
  selected_audio_stream_index integer NOT NULL CHECK (selected_audio_stream_index BETWEEN 0 AND 127),
  -- Integer media-relative microseconds, bounded to the exact JSON safe-integer range.
  source_start_us bigint NOT NULL CHECK (source_start_us >= 0 AND source_start_us <= 9007199254740991),
  source_duration_us bigint NOT NULL CHECK (source_duration_us > 0 AND source_duration_us <= 9007199254740991),
  requested_language text CHECK (requested_language IS NULL OR (requested_language = lower(btrim(requested_language)) AND requested_language ~ '^[a-z]{2,3}$')),
  detected_language text CHECK (detected_language IS NULL OR (detected_language = lower(btrim(detected_language)) AND detected_language ~ '^[a-z]{2,3}$')),
  contract_version integer NOT NULL DEFAULT 1 CHECK (contract_version = 1),
  output_schema_version integer NOT NULL DEFAULT 1 CHECK (output_schema_version = 1),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','preparing_audio','transcribing','merging','validating','completed','completed_with_warnings','failed','cancelling','cancelled','outcome_unknown')),
  progress integer NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  chunk_count integer NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
  completed_chunk_count integer NOT NULL DEFAULT 0 CHECK (completed_chunk_count >= 0),
  -- 1-based ordinal of the chunk currently held under a lease, so progress can name real work.
  current_chunk integer CHECK (current_chunk IS NULL OR current_chunk > 0),
  -- Two independent idempotency layers. The request key replays a client submission; the execution key
  -- is derived from the resolved source facts and language, so a second admission of identical work
  -- collides at the database instead of transcribing (and billing) twice.
  idempotency_key uuid NOT NULL,
  execution_key text NOT NULL CHECK (execution_key ~ '^[0-9a-f]{64}$'),
  dispatch_generation integer NOT NULL DEFAULT 1 CHECK (dispatch_generation > 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  queue_job_id text,
  lease_token uuid,
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  -- Provider provenance: which configured endpoint and model this run was admitted against. Stored as
  -- text so a later provider/model rename or deletion cannot rewrite what actually produced a result.
  provider_name text CHECK (provider_name IS NULL OR char_length(provider_name) BETWEEN 1 AND 120),
  provider_id uuid REFERENCES ai_providers(id) ON DELETE SET NULL,
  model_id text CHECK (model_id IS NULL OR char_length(model_id) BETWEEN 1 AND 200),
  active_version_id uuid,
  manifest jsonb CHECK (manifest IS NULL OR jsonb_typeof(manifest) = 'object'),
  manifest_checksum text CHECK (manifest_checksum IS NULL OR manifest_checksum ~ '^[0-9a-f]{64}$'),
  failure_code text CHECK (failure_code IS NULL OR char_length(failure_code) BETWEEN 1 AND 80),
  failure_retryable boolean NOT NULL DEFAULT false,
  cancel_requested_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  completed_at timestamptz,
  UNIQUE(owner_id,idempotency_key),
  UNIQUE(owner_id,execution_key,dispatch_generation),
  CHECK (attempt_count <= max_attempts),
  CHECK (completed_chunk_count <= chunk_count),
  -- Terminal-run invariants: completion is 100%, every terminal state is timestamped, failure and a
  -- lost provider response always carry a code, and a cancellation request is always timestamped.
  -- `outcome_unknown` is never silently treated as success.
  CHECK (state NOT IN ('completed','completed_with_warnings') OR progress = 100),
  CHECK (state NOT IN ('completed','completed_with_warnings','failed','cancelled','outcome_unknown') OR completed_at IS NOT NULL),
  CHECK (state NOT IN ('cancelling','cancelled') OR cancel_requested_at IS NOT NULL),
  CHECK (state NOT IN ('failed','outcome_unknown') OR failure_code IS NOT NULL),
  CHECK (state NOT IN ('preparing_audio','transcribing','merging','validating') OR (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL))
);
--> statement-breakpoint
-- At most one live transcription per owner, so duplicate submissions cannot fan out parallel provider
-- spend. Finished runs never block a new attempt.
CREATE UNIQUE INDEX transcription_runs_one_active_owner ON transcription_runs(owner_id) WHERE state IN ('queued','preparing_audio','transcribing','merging','validating','cancelling');
CREATE INDEX transcription_runs_owner_created ON transcription_runs(owner_id,created_at DESC,id);
CREATE INDEX transcription_runs_recovery ON transcription_runs(state,available_at,lease_expires_at);
CREATE INDEX transcription_runs_manifest_run ON transcription_runs(manifest_run_id);
CREATE INDEX transcription_runs_artifact ON transcription_runs(audio_artifact_id);
--> statement-breakpoint

-- 4. Transcript versions. Version 1 is the immutable provider original; edits and restores add rows.
CREATE TABLE transcript_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES transcription_runs(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  state text NOT NULL DEFAULT 'published' CHECK (state IN ('draft','published','superseded','archived')),
  provenance text NOT NULL DEFAULT 'provider' CHECK (provenance IN ('provider','derived','manual')),
  segment_count integer NOT NULL DEFAULT 0 CHECK (segment_count >= 0),
  word_count integer NOT NULL DEFAULT 0 CHECK (word_count >= 0),
  language text CHECK (language IS NULL OR (language = lower(btrim(language)) AND language ~ '^[a-z]{2,3}$')),
  checksum text CHECK (checksum IS NULL OR checksum ~ '^[0-9a-f]{64}$'),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  restored_from_version_id uuid REFERENCES transcript_versions(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(run_id,version),
  -- The provider original is version 1 and provider-provenance; an edit or restore is never version 1.
  CHECK (version <> 1 OR provenance = 'provider'),
  CHECK (restored_from_version_id IS NULL OR restored_from_version_id <> id)
);
--> statement-breakpoint
CREATE INDEX transcript_versions_run ON transcript_versions(run_id,version DESC);
ALTER TABLE transcription_runs ADD CONSTRAINT transcription_runs_active_version_fk
  FOREIGN KEY (active_version_id) REFERENCES transcript_versions(id) ON DELETE SET NULL;
--> statement-breakpoint

-- 5. Chunks: the durable, per-provider-request unit of work, including its overlap guard bands.
CREATE TABLE transcription_chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES transcription_runs(id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  -- The owned span never overlaps its neighbours and leaves no gap; the request span may add a guard
  -- band on either side. Every bound is integer microseconds inside the JSON safe range.
  source_start_us bigint NOT NULL CHECK (source_start_us >= 0 AND source_start_us <= 9007199254740991),
  source_end_us bigint NOT NULL CHECK (source_end_us > 0 AND source_end_us <= 9007199254740991),
  request_start_us bigint NOT NULL CHECK (request_start_us >= 0 AND request_start_us <= 9007199254740991),
  request_end_us bigint NOT NULL CHECK (request_end_us > 0 AND request_end_us <= 9007199254740991),
  checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','queued','running','completed','failed','cancelled','skipped')),
  provider_request_id text,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  segment_count integer NOT NULL DEFAULT 0 CHECK (segment_count >= 0),
  lease_token uuid,
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  error_code text CHECK (error_code IS NULL OR char_length(error_code) BETWEEN 1 AND 80),
  retryable boolean NOT NULL DEFAULT false,
  usage jsonb CHECK (usage IS NULL OR jsonb_typeof(usage) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  completed_at timestamptz,
  UNIQUE(run_id,ordinal),
  CHECK (attempt_count <= max_attempts),
  CHECK (source_end_us > source_start_us),
  CHECK (request_end_us > request_start_us),
  -- The request span always covers, and never escapes, the span the chunk owns.
  CHECK (request_start_us <= source_start_us AND request_end_us >= source_end_us),
  -- A leased execution always has an expiry, so recovery can distinguish live work from an orphan.
  CHECK (state <> 'running' OR (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX transcription_chunks_run ON transcription_chunks(run_id,ordinal);
CREATE INDEX transcription_chunks_recovery ON transcription_chunks(state,lease_expires_at,updated_at);
--> statement-breakpoint

-- 6. Segments plus optional words/speakers. Segments are written per chunk so a retried chunk deletes
--    and re-inserts only its own rows; rows created by manual edits carry no chunk id.
CREATE TABLE transcript_segments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id uuid NOT NULL REFERENCES transcript_versions(id) ON DELETE CASCADE,
  chunk_id uuid REFERENCES transcription_chunks(id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  start_us bigint NOT NULL CHECK (start_us >= 0 AND start_us <= 9007199254740991),
  end_us bigint NOT NULL CHECK (end_us > 0 AND end_us <= 9007199254740991),
  text text NOT NULL CHECK (char_length(text) <= 64000),
  confidence numeric(6,5) CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  speaker_label text CHECK (speaker_label IS NULL OR char_length(btrim(speaker_label)) BETWEEN 1 AND 120),
  provenance text NOT NULL DEFAULT 'provider' CHECK (provenance IN ('provider','derived','manual')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  uncertain_boundary boolean NOT NULL DEFAULT false,
  words jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(words) = 'array' AND jsonb_array_length(words) <= 20000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_us > start_us)
);
--> statement-breakpoint
CREATE INDEX transcript_segments_version_order ON transcript_segments(version_id,start_us,end_us,id);
CREATE INDEX transcript_segments_chunk ON transcript_segments(chunk_id);
-- Chunk-owned ordinals are unique per version, which makes a chunk retry idempotent. Manual rows carry
-- no chunk id, so an edit can never collide with a provider write.
CREATE UNIQUE INDEX transcript_segments_chunk_ordinal_unique ON transcript_segments(version_id,chunk_id,ordinal) WHERE chunk_id IS NOT NULL;
--> statement-breakpoint

-- 7. Append-only edit history: every accepted edit names its operation, actor and affected segments.
CREATE TABLE transcript_edits (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES transcription_runs(id) ON DELETE CASCADE,
  version_id uuid REFERENCES transcript_versions(id) ON DELETE SET NULL,
  actor_id uuid REFERENCES users(id) ON DELETE SET NULL,
  operation text NOT NULL CHECK (operation IN ('edit_text','adjust_timing','split_segment','merge_segments','delete_segment','insert_segment','set_speaker','restore_version')),
  segment_ids uuid[] NOT NULL DEFAULT '{}' CHECK (array_length(segment_ids,1) IS NULL OR array_length(segment_ids,1) <= 1000),
  detail jsonb CHECK (detail IS NULL OR jsonb_typeof(detail) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX transcript_edits_run ON transcript_edits(run_id,id DESC);
--> statement-breakpoint

-- 8. Durable dispatch outbox. PostgreSQL stays the source of truth; Redis only delivers wake-ups.
CREATE TABLE transcription_outbox (
  run_id uuid PRIMARY KEY REFERENCES transcription_runs(id) ON DELETE CASCADE,
  generation integer NOT NULL CHECK (generation > 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  dispatch_count integer NOT NULL DEFAULT 0 CHECK (dispatch_count >= 0)
);
--> statement-breakpoint
CREATE INDEX transcription_outbox_pending ON transcription_outbox(available_at) WHERE published_at IS NULL;
--> statement-breakpoint

-- 9. Append-only run events, mirroring the Phase 3A/3C event logs.
CREATE TABLE transcription_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES transcription_runs(id) ON DELETE CASCADE,
  chunk_id uuid REFERENCES transcription_chunks(id) ON DELETE CASCADE,
  event_type text NOT NULL CHECK (event_type IN (
    'created','dispatch_published','audio_prepared','chunks_planned','transcribing_started','chunk_started',
    'chunk_completed','chunk_failed','chunk_retry_requested','chunk_retry_scheduled','merging_started','merge_completed','validation_failed',
    'cancel_requested','cancelled','retry_requested','retry_scheduled','stalled','reconciled','version_created',
    'version_restored','completed','completed_with_warnings','failed','outcome_unknown')),
  detail jsonb CHECK (detail IS NULL OR jsonb_typeof(detail) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX transcription_events_run ON transcription_events(run_id,id);
--> statement-breakpoint

-- 10. Reference-safe provenance: which AI request produced which chunk of a transcript, without storing
--     any prompt, audio or response body.
CREATE TABLE transcription_ai_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES transcription_runs(id) ON DELETE CASCADE,
  chunk_id uuid REFERENCES transcription_chunks(id) ON DELETE SET NULL,
  usage_id uuid REFERENCES ai_request_usage(id) ON DELETE SET NULL,
  provider_id uuid REFERENCES ai_providers(id) ON DELETE SET NULL,
  model_id text,
  attempt_number integer NOT NULL CHECK (attempt_number > 0),
  outcome text NOT NULL CHECK (outcome IN ('completed','failed','cancelled','ambiguous')),
  requested_language text CHECK (requested_language IS NULL OR requested_language ~ '^[a-z]{2,3}$'),
  detected_language text CHECK (detected_language IS NULL OR detected_language ~ '^[a-z]{2,3}$'),
  audio_seconds numeric(12,3) CHECK (audio_seconds IS NULL OR audio_seconds >= 0),
  latency_ms integer CHECK (latency_ms IS NULL OR latency_ms >= 0),
  correlation_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(run_id,chunk_id,attempt_number)
);
--> statement-breakpoint
CREATE INDEX transcription_ai_requests_run ON transcription_ai_requests(run_id,created_at DESC);
CREATE INDEX transcription_ai_requests_usage ON transcription_ai_requests(usage_id);
