-- Phase 4E: configured voices, durable synthesis, immutable measured dubbing versions.
ALTER TABLE ai_providers DROP CONSTRAINT ai_providers_protocol_check;
ALTER TABLE ai_providers ADD CONSTRAINT ai_providers_protocol_check CHECK(protocol IN ('openai_chat','openai_responses','gemini','elevenlabs','mock','openai_transcriptions','openai_compatible_transcriptions','elevenlabs_transcriptions','mock_transcriptions','vibi_tts','mock_tts'));
ALTER TABLE ai_models ADD COLUMN price_per_1000_characters numeric(18,6) CHECK(price_per_1000_characters>=0);
ALTER TABLE ai_models DROP CONSTRAINT ai_models_pricing_complete;
ALTER TABLE ai_models ADD CONSTRAINT ai_models_pricing_complete CHECK((input_cost_per_million IS NULL AND output_cost_per_million IS NULL AND pricing_currency IS NULL) OR (input_cost_per_million IS NOT NULL AND output_cost_per_million IS NOT NULL AND pricing_currency IS NOT NULL) OR (audio_cost_per_minute IS NOT NULL AND pricing_currency IS NOT NULL) OR (price_per_1000_characters IS NOT NULL AND pricing_currency IS NOT NULL AND pricing_unit='per_1000_characters'));
ALTER TABLE ai_models DROP CONSTRAINT ai_models_pricing_unit_check;
ALTER TABLE ai_models ADD CONSTRAINT ai_models_pricing_unit_check CHECK(pricing_unit IN ('per_million_tokens','per_audio_minute','per_audio_second','per_request','per_1000_characters'));
ALTER TABLE ai_request_usage ADD COLUMN characters bigint CHECK(characters>=0);
ALTER TABLE ai_capability_routes DROP CONSTRAINT ai_capability_routes_purpose_check;
ALTER TABLE ai_capability_routes ADD CONSTRAINT ai_capability_routes_purpose_check CHECK(purpose IN ('transcription','vision_analysis','recap_script','translation','subtitle_refinement','voice_generation','clip_selection','text_generation','structured_extraction','recap','voice'));
ALTER TABLE ai_request_usage DROP CONSTRAINT ai_request_usage_purpose_check;
ALTER TABLE ai_request_usage ADD CONSTRAINT ai_request_usage_purpose_check CHECK(purpose IN ('transcription','vision_analysis','recap_script','translation','subtitle_refinement','voice_generation','clip_selection','text_generation','structured_extraction','recap','voice'));
ALTER TABLE ai_provider_audit_events DROP CONSTRAINT ai_provider_audit_events_event_type_check;
ALTER TABLE ai_provider_audit_events ADD CONSTRAINT ai_provider_audit_events_event_type_check CHECK(event_type IN ('provider_created','provider_updated','provider_enabled','provider_disabled','provider_deleted','credential_set','credential_replaced','credential_cleared','model_created','model_updated','model_deleted','route_updated','connection_tested','provider_health_changed','voice_config_created','voice_config_updated','voice_config_deleted'));
CREATE TABLE ai_voice_configs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), provider_id uuid NOT NULL REFERENCES ai_providers(id) ON DELETE RESTRICT,
 model_record_id uuid NOT NULL REFERENCES ai_models(id) ON DELETE RESTRICT,
 voice_id text NOT NULL CHECK(char_length(voice_id) BETWEEN 1 AND 200), display_name text NOT NULL CHECK(char_length(btrim(display_name)) BETWEEN 1 AND 200),
 language text NOT NULL, model_id text NOT NULL, language_code text NOT NULL, settings jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(settings)='object'),
 enabled boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE voice_runs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 project_id uuid REFERENCES projects(id) ON DELETE RESTRICT, recap_run_id uuid REFERENCES recap_runs(id) ON DELETE RESTRICT,
 script_version_id uuid REFERENCES recap_versions(id) ON DELETE RESTRICT, script_version integer,
 voice_config_id uuid NOT NULL REFERENCES ai_voice_configs(id) ON DELETE RESTRICT, voice_snapshot jsonb NOT NULL,
 provider_id uuid NOT NULL REFERENCES ai_providers(id) ON DELETE RESTRICT, provider_snapshot jsonb NOT NULL,
 execution_key text NOT NULL, kind text NOT NULL CHECK(kind IN ('dubbing','preview')),
 contract_version integer NOT NULL CHECK(contract_version=1), adapter_version integer NOT NULL CHECK(adapter_version=1),
 audio_config jsonb NOT NULL, state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','generating','completed','failed','cancelled','outcome_unknown')),
 progress integer NOT NULL DEFAULT 0 CHECK(progress BETWEEN 0 AND 100), line_count integer NOT NULL CHECK(line_count BETWEEN 1 AND 1000),
 completed_line_count integer NOT NULL DEFAULT 0, active_version integer, target_version integer NOT NULL DEFAULT 1,
 dispatch_generation integer NOT NULL DEFAULT 1, available_at timestamptz NOT NULL DEFAULT now(), lease_token uuid, lease_expires_at timestamptz, heartbeat_at timestamptz,
 cancel_requested_at timestamptz, failure_code text, failure_retryable boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, completed_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(owner_id,execution_key), CHECK((kind='preview' AND project_id IS NULL AND recap_run_id IS NULL AND script_version_id IS NULL AND script_version IS NULL) OR (kind='dubbing' AND project_id IS NOT NULL AND recap_run_id IS NOT NULL AND script_version_id IS NOT NULL AND script_version>0)),
 CHECK(state<>'generating' OR (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
 CHECK(state<>'completed' OR (active_version IS NOT NULL AND progress=100)), CHECK(completed_line_count BETWEEN 0 AND line_count)
);
CREATE UNIQUE INDEX voice_active_owner ON voice_runs(owner_id) WHERE state IN ('queued','generating');
CREATE INDEX voice_owner_project ON voice_runs(owner_id,project_id,created_at DESC);
CREATE INDEX voice_recovery ON voice_runs(state,lease_expires_at);
CREATE TABLE voice_artifacts (
 id uuid PRIMARY KEY, run_id uuid NOT NULL REFERENCES voice_runs(id) ON DELETE CASCADE, owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 object_key text NOT NULL UNIQUE, etag text NOT NULL, checksum text NOT NULL, size_bytes bigint NOT NULL CHECK(size_bytes>0), mime_type text NOT NULL,
 duration_us bigint NOT NULL CHECK(duration_us BETWEEN 0 AND 9007199254740991), synthetic boolean NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE voice_batches (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), run_id uuid NOT NULL REFERENCES voice_runs(id) ON DELETE CASCADE,
 version integer NOT NULL CHECK(version>0), line_id uuid NOT NULL, ordinal integer NOT NULL CHECK(ordinal>=0), text text NOT NULL CHECK(char_length(btrim(text)) BETWEEN 1 AND 8000),
 advisory_start_us bigint, advisory_end_us bigint, state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','prepared','sent','raw_ready','completed','failed','outcome_unknown')),
 attempt_count integer NOT NULL DEFAULT 0 CHECK(attempt_count BETWEEN 0 AND 3), raw_artifact_id uuid REFERENCES voice_artifacts(id) ON DELETE RESTRICT,
 normalized_artifact_id uuid REFERENCES voice_artifacts(id) ON DELETE RESTRICT, error_code text, completed_at timestamptz,
 UNIQUE(run_id,version,line_id), UNIQUE(run_id,version,ordinal), CHECK(state<>'completed' OR (raw_artifact_id IS NOT NULL AND normalized_artifact_id IS NOT NULL))
);
CREATE TABLE voice_batch_attempts (
 id uuid PRIMARY KEY, batch_id uuid NOT NULL REFERENCES voice_batches(id) ON DELETE CASCADE, attempt_number integer NOT NULL CHECK(attempt_number BETWEEN 1 AND 3),
 lease_token uuid NOT NULL, state text NOT NULL CHECK(state IN ('prepared','sent','completed','rejected','preflight_failed','unknown')),
 correlation_id uuid NOT NULL UNIQUE, sent_at timestamptz, completed_at timestamptz, error_code text, usage_id uuid UNIQUE REFERENCES ai_request_usage(id) ON DELETE RESTRICT,
 UNIQUE(batch_id,attempt_number)
);
CREATE TABLE voice_budget_reservations (
 attempt_id uuid PRIMARY KEY REFERENCES voice_batch_attempts(id) ON DELETE CASCADE, owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 reserved_micros bigint NOT NULL CHECK(reserved_micros>=0), settled_micros bigint CHECK(settled_micros>=0), state text NOT NULL DEFAULT 'reserved' CHECK(state IN ('reserved','settled','released')),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX voice_budget_owner ON voice_budget_reservations(owner_id,state);
CREATE TABLE voice_versions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), run_id uuid NOT NULL REFERENCES voice_runs(id) ON DELETE CASCADE, version integer NOT NULL CHECK(version>0),
 total_duration_us bigint NOT NULL CHECK(total_duration_us BETWEEN 1 AND 9007199254740991), combined_artifact_id uuid NOT NULL REFERENCES voice_artifacts(id) ON DELETE RESTRICT,
 placements jsonb NOT NULL CHECK(jsonb_typeof(placements)='array'), srt text NOT NULL, vtt text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(run_id,version)
);
ALTER TABLE voice_runs ADD CONSTRAINT voice_active_version FOREIGN KEY(id,active_version) REFERENCES voice_versions(run_id,version) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE voice_idempotency_keys(owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,idempotency_key uuid NOT NULL,request_hash text NOT NULL,run_id uuid NOT NULL REFERENCES voice_runs(id) ON DELETE CASCADE,PRIMARY KEY(owner_id,idempotency_key));
CREATE TABLE voice_regeneration_keys(owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,idempotency_key uuid NOT NULL,request_hash text NOT NULL,run_id uuid NOT NULL REFERENCES voice_runs(id) ON DELETE CASCADE,version integer NOT NULL,PRIMARY KEY(owner_id,idempotency_key));
CREATE TABLE voice_outbox(run_id uuid PRIMARY KEY REFERENCES voice_runs(id) ON DELETE CASCADE,generation integer NOT NULL,available_at timestamptz NOT NULL DEFAULT now(),published_at timestamptz,dispatch_count integer NOT NULL DEFAULT 0);
CREATE TABLE voice_events(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,run_id uuid NOT NULL REFERENCES voice_runs(id) ON DELETE CASCADE,event_type text NOT NULL,detail jsonb,created_at timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE FUNCTION voice_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' AND NOT EXISTS(SELECT 1 FROM voice_runs WHERE id=OLD.run_id) THEN RETURN OLD; END IF;
 RAISE EXCEPTION 'voice output is immutable' USING ERRCODE='23514';
END $$;
CREATE TRIGGER voice_version_immutable BEFORE UPDATE OR DELETE ON voice_versions FOR EACH ROW EXECUTE FUNCTION voice_immutable();
CREATE FUNCTION voice_pin_run() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (to_jsonb(NEW)-ARRAY['state','progress','completed_line_count','active_version','target_version','dispatch_generation','available_at','lease_token','lease_expires_at','heartbeat_at','cancel_requested_at','failure_code','failure_retryable','started_at','completed_at','updated_at'])<>(to_jsonb(OLD)-ARRAY['state','progress','completed_line_count','active_version','target_version','dispatch_generation','available_at','lease_token','lease_expires_at','heartbeat_at','cancel_requested_at','failure_code','failure_retryable','started_at','completed_at','updated_at']) THEN RAISE EXCEPTION 'voice identity is immutable' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER voice_run_pin BEFORE UPDATE ON voice_runs FOR EACH ROW EXECUTE FUNCTION voice_pin_run();
CREATE FUNCTION voice_bind_artifact() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r voice_runs;
BEGIN
 IF TG_OP='DELETE' THEN
  IF NOT EXISTS(SELECT 1 FROM voice_runs WHERE id=OLD.run_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'voice artifact is immutable' USING ERRCODE='23514';
 END IF;
 SELECT * INTO r FROM voice_runs WHERE id=NEW.run_id;
 IF NOT FOUND OR r.owner_id<>NEW.owner_id OR r.state<>'generating'
   OR NEW.object_key NOT LIKE format('final/%s/voice/%s/%%',r.owner_id,r.id)
 THEN RAISE EXCEPTION 'voice artifact binding violation' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER voice_artifact_binding BEFORE INSERT OR DELETE ON voice_artifacts FOR EACH ROW EXECUTE FUNCTION voice_bind_artifact();
CREATE FUNCTION voice_pin_batch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  IF NOT EXISTS(SELECT 1 FROM voice_runs WHERE id=OLD.run_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'voice line is immutable' USING ERRCODE='23514';
 END IF;
 IF (to_jsonb(NEW)-ARRAY['state','attempt_count','raw_artifact_id','normalized_artifact_id','error_code','completed_at'])<>(to_jsonb(OLD)-ARRAY['state','attempt_count','raw_artifact_id','normalized_artifact_id','error_code','completed_at']) OR OLD.state='completed' THEN RAISE EXCEPTION 'voice line is immutable' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER voice_batch_pin BEFORE UPDATE OR DELETE ON voice_batches FOR EACH ROW EXECUTE FUNCTION voice_pin_batch();
CREATE FUNCTION voice_bind_version() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r voice_runs;
BEGIN
 SELECT * INTO r FROM voice_runs WHERE id=NEW.run_id;
 IF NOT FOUND OR r.state<>'generating' OR r.target_version<>NEW.version
   OR NEW.total_duration_us<>(SELECT coalesce(max((p->>'endUs')::bigint),0) FROM jsonb_array_elements(NEW.placements) p)
   OR jsonb_array_length(NEW.placements)<>r.line_count
   OR NOT EXISTS(SELECT 1 FROM voice_artifacts a WHERE a.id=NEW.combined_artifact_id AND a.run_id=r.id AND a.owner_id=r.owner_id AND a.mime_type='audio/wav')
   OR EXISTS(SELECT 1 FROM (
    SELECT (x->>'lineId')::uuid AS line_id,(x->>'ordinal')::int AS ordinal,x->>'text' AS text,
      (x->>'rawArtifactId')::uuid AS raw_id,(x->>'normalizedArtifactId')::uuid AS normalized_id,
      (x->>'durationUs')::bigint AS duration_us,(x->>'startUs')::bigint AS start_us,(x->>'endUs')::bigint AS end_us,
      (x->>'overflowUs')::bigint AS overflow_us,(x->>'advisoryStartUs')::bigint AS advisory_start_us,(x->>'advisoryEndUs')::bigint AS advisory_end_us,(x->>'synthetic')::boolean AS synthetic,
      row_number() OVER(ORDER BY (x->>'ordinal')::int)-1 AS expected_ordinal,
      lag((x->>'endUs')::bigint) OVER(ORDER BY (x->>'ordinal')::int) AS previous_end
    FROM jsonb_array_elements(NEW.placements) x
   ) p
   LEFT JOIN voice_batches b ON b.run_id=r.id AND b.version=NEW.version AND b.line_id=p.line_id
   LEFT JOIN voice_artifacts raw ON raw.id=p.raw_id AND raw.run_id=r.id AND raw.owner_id=r.owner_id
   LEFT JOIN voice_artifacts normalized ON normalized.id=p.normalized_id AND normalized.run_id=r.id AND normalized.owner_id=r.owner_id
   WHERE p.line_id IS NULL OR p.ordinal IS NULL OR p.ordinal<>p.expected_ordinal OR p.ordinal<0 OR p.text IS NULL OR p.raw_id IS NULL OR p.normalized_id IS NULL OR p.start_us IS NULL OR p.start_us<0 OR p.end_us IS NULL OR p.end_us>9007199254740991 OR p.duration_us IS NULL OR p.duration_us<=0 OR p.overflow_us IS NULL OR p.overflow_us<0 OR p.synthetic IS NULL
     OR b.raw_artifact_id IS DISTINCT FROM p.raw_id OR b.normalized_artifact_id IS DISTINCT FROM p.normalized_id OR raw.id IS NULL OR normalized.id IS NULL
     OR b.advisory_start_us IS DISTINCT FROM p.advisory_start_us OR b.advisory_end_us IS DISTINCT FROM p.advisory_end_us
     OR p.duration_us<>normalized.duration_us OR normalized.mime_type<>'audio/wav' OR p.synthetic IS DISTINCT FROM normalized.synthetic OR p.synthetic IS DISTINCT FROM raw.synthetic
     OR p.end_us<=p.start_us OR p.end_us-p.start_us<>p.duration_us OR p.overflow_us<>CASE WHEN p.advisory_end_us IS NULL THEN 0 ELSE greatest(0,p.end_us-p.advisory_end_us) END
   ) THEN RAISE EXCEPTION 'voice version binding violation' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER voice_version_binding BEFORE INSERT ON voice_versions FOR EACH ROW EXECUTE FUNCTION voice_bind_version();
