-- Phase 4D: durable recap narration pinned to an immutable transcript or translation.
-- Preserve the established recap_script purpose while adding the executable recap domain.
ALTER TABLE ai_models DROP CONSTRAINT ai_models_capabilities_check1;
ALTER TABLE ai_models ADD CONSTRAINT ai_models_capabilities_vocabulary CHECK(capabilities <@ ARRAY['text_generation','structured_json','vision','speech_to_text','text_to_speech','translation','embeddings','recap']::text[]);
ALTER TABLE ai_capability_routes DROP CONSTRAINT ai_capability_routes_purpose_check;
ALTER TABLE ai_capability_routes ADD CONSTRAINT ai_capability_routes_purpose_check CHECK(purpose IN ('transcription','vision_analysis','recap_script','translation','subtitle_refinement','voice_generation','clip_selection','text_generation','structured_extraction','recap'));
ALTER TABLE ai_capability_routes DROP CONSTRAINT ai_capability_routes_capability_check;
ALTER TABLE ai_capability_routes ADD CONSTRAINT ai_capability_routes_capability_check CHECK(capability IN ('text_generation','structured_json','vision','speech_to_text','text_to_speech','translation','embeddings','recap'));
ALTER TABLE ai_request_usage DROP CONSTRAINT ai_request_usage_purpose_check;
ALTER TABLE ai_request_usage ADD CONSTRAINT ai_request_usage_purpose_check CHECK(purpose IN ('transcription','vision_analysis','recap_script','translation','subtitle_refinement','voice_generation','clip_selection','text_generation','structured_extraction','recap'));
ALTER TABLE ai_request_usage DROP CONSTRAINT ai_request_usage_capability_check;
ALTER TABLE ai_request_usage ADD CONSTRAINT ai_request_usage_capability_check CHECK(capability IN ('text_generation','structured_json','vision','speech_to_text','text_to_speech','translation','embeddings','recap'));
--> statement-breakpoint
CREATE TABLE recap_runs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 project_id uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
 source_asset_id uuid NOT NULL REFERENCES media_assets(id) ON DELETE RESTRICT,
 source_kind text NOT NULL CHECK(source_kind IN ('transcript','translation')), source_run_id uuid NOT NULL, source_version_id uuid NOT NULL,
 source_language text NOT NULL CHECK(source_language ~ '^[a-z]{2,3}(-[a-z0-9]{2,8})*$'),
 target_language text NOT NULL CHECK(target_language ~ '^[a-z]{2,3}(-[a-z0-9]{2,8})*$'),
 style text NOT NULL CHECK(style IN ('neutral','engaging','dramatic')), length text NOT NULL CHECK(length IN ('short','standard','detailed')),
 provider_id uuid NOT NULL REFERENCES ai_providers(id) ON DELETE RESTRICT,
 provider_snapshot jsonb NOT NULL CHECK(jsonb_typeof(provider_snapshot)='object'),
 execution_key text NOT NULL CHECK(execution_key ~ '^[0-9a-f]{64}$'), source_checksum text NOT NULL CHECK(source_checksum ~ '^[0-9a-f]{64}$'),
 contract_version integer NOT NULL CHECK(contract_version=1), adapter_version integer NOT NULL CHECK(adapter_version=1), prompt_version integer NOT NULL CHECK(prompt_version=1),
 state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','generating','completed','failed','cancelled','outcome_unknown')),
 progress integer NOT NULL DEFAULT 0 CHECK(progress BETWEEN 0 AND 100), batch_count integer NOT NULL CHECK(batch_count>0), completed_batch_count integer NOT NULL DEFAULT 0,
 segment_count integer NOT NULL CHECK(segment_count BETWEEN 1 AND 100000), active_version_id uuid,
 dispatch_generation integer NOT NULL DEFAULT 1 CHECK(dispatch_generation>0), available_at timestamptz NOT NULL DEFAULT now(),
 lease_token uuid, lease_expires_at timestamptz, heartbeat_at timestamptz, cancel_requested_at timestamptz,
 failure_code text, failure_retryable boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, completed_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(owner_id,execution_key), CHECK(completed_batch_count BETWEEN 0 AND batch_count),
 CHECK(state<>'generating' OR (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
 CHECK(state NOT IN ('completed','failed','cancelled','outcome_unknown') OR completed_at IS NOT NULL),
 CHECK(state<>'completed' OR (progress=100 AND active_version_id IS NOT NULL AND completed_batch_count=batch_count)),
 CHECK(state NOT IN ('failed','outcome_unknown') OR failure_code IS NOT NULL)
);
CREATE UNIQUE INDEX recap_one_active_owner ON recap_runs(owner_id) WHERE state IN ('queued','generating');
CREATE INDEX recap_owner_project ON recap_runs(owner_id,project_id,created_at DESC);
CREATE INDEX recap_owner_source ON recap_runs(owner_id,source_kind,source_run_id,created_at DESC);
CREATE INDEX recap_recovery ON recap_runs(state,lease_expires_at,available_at);
CREATE TABLE recap_idempotency_keys (
 owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, idempotency_key uuid NOT NULL,
 request_hash text NOT NULL, run_id uuid NOT NULL REFERENCES recap_runs(id) ON DELETE CASCADE, PRIMARY KEY(owner_id,idempotency_key)
);
CREATE INDEX recap_idempotency_run ON recap_idempotency_keys(run_id);
CREATE TABLE recap_source_segments (
 run_id uuid NOT NULL REFERENCES recap_runs(id) ON DELETE CASCADE, source_segment_id uuid NOT NULL,
 ordinal integer NOT NULL CHECK(ordinal>=0), batch_ordinal integer NOT NULL CHECK(batch_ordinal>=0),
 start_us bigint NOT NULL CHECK(start_us BETWEEN 0 AND 9007199254740991), end_us bigint NOT NULL CHECK(end_us BETWEEN 1 AND 9007199254740991),
 text text NOT NULL CHECK(char_length(text)<=64000), PRIMARY KEY(run_id,source_segment_id), UNIQUE(run_id,ordinal), CHECK(end_us>start_us)
);
CREATE INDEX recap_source_batch ON recap_source_segments(run_id,batch_ordinal,ordinal);
CREATE TABLE recap_batches (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), run_id uuid NOT NULL REFERENCES recap_runs(id) ON DELETE CASCADE,
 source_checksum text NOT NULL CHECK(source_checksum ~ '^[0-9a-f]{64}$'), ordinal integer NOT NULL CHECK(ordinal>=0),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','prepared','sent','completed','failed','outcome_unknown')),
 attempt_count integer NOT NULL DEFAULT 0 CHECK(attempt_count BETWEEN 0 AND 3), output jsonb CHECK(output IS NULL OR jsonb_typeof(output)='array'),
 error_code text, completed_at timestamptz, UNIQUE(run_id,ordinal)
);
CREATE TABLE recap_batch_attempts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), batch_id uuid NOT NULL REFERENCES recap_batches(id) ON DELETE CASCADE,
 attempt_number integer NOT NULL CHECK(attempt_number BETWEEN 1 AND 3), lease_token uuid NOT NULL,
 state text NOT NULL CHECK(state IN ('prepared','sent','completed','rejected','preflight_failed','unknown')),
 correlation_id uuid NOT NULL UNIQUE, sent_at timestamptz, completed_at timestamptz, error_code text,
 usage_id uuid UNIQUE REFERENCES ai_request_usage(id) ON DELETE RESTRICT, UNIQUE(batch_id,attempt_number), CHECK(state<>'sent' OR sent_at IS NOT NULL)
);
CREATE TABLE recap_budget_reservations (
 attempt_id uuid PRIMARY KEY REFERENCES recap_batch_attempts(id) ON DELETE CASCADE, owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 reserved_micros bigint NOT NULL CHECK(reserved_micros>=0), settled_micros bigint CHECK(settled_micros>=0),
 state text NOT NULL DEFAULT 'reserved' CHECK(state IN ('reserved','settled','released')), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX recap_reservations_owner ON recap_budget_reservations(owner_id,state);
CREATE TABLE recap_versions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), run_id uuid NOT NULL REFERENCES recap_runs(id) ON DELETE CASCADE,
 version integer NOT NULL CHECK(version>0), provenance text NOT NULL CHECK(provenance IN ('provider','manual')),
 line_count integer NOT NULL CHECK(line_count>=0), checksum text NOT NULL CHECK(checksum ~ '^[0-9a-f]{64}$'),
 created_by uuid REFERENCES users(id) ON DELETE SET NULL, created_at timestamptz NOT NULL DEFAULT now(), sealed boolean NOT NULL DEFAULT false,
 UNIQUE(run_id,version), UNIQUE(id,run_id), CHECK((version=1 AND provenance='provider' AND created_by IS NULL AND line_count>0) OR (version>1 AND provenance='manual'))
);
ALTER TABLE recap_runs ADD CONSTRAINT recap_active_version_fk FOREIGN KEY(active_version_id,id) REFERENCES recap_versions(id,run_id) ON DELETE RESTRICT;
CREATE TABLE recap_lines (
 id uuid NOT NULL DEFAULT gen_random_uuid(), version_id uuid NOT NULL REFERENCES recap_versions(id) ON DELETE CASCADE,
 ordinal integer NOT NULL CHECK(ordinal>=0), text text NOT NULL CHECK(char_length(btrim(text)) BETWEEN 1 AND 8000),
 source_segment_ids uuid[] NOT NULL, grounding text NOT NULL CHECK(grounding IN ('source','connective')),
 start_us bigint, end_us bigint, provenance text NOT NULL CHECK(provenance IN ('provider','manual')),
 PRIMARY KEY(version_id,id), UNIQUE(version_id,ordinal),
 CHECK((grounding='connective' AND cardinality(source_segment_ids)=0 AND start_us IS NULL AND end_us IS NULL) OR (grounding='source' AND cardinality(source_segment_ids)>0 AND start_us>=0 AND end_us>start_us))
);
CREATE INDEX recap_line_identity ON recap_lines(id);
CREATE TABLE recap_outbox (run_id uuid PRIMARY KEY REFERENCES recap_runs(id) ON DELETE CASCADE, generation integer NOT NULL, available_at timestamptz NOT NULL DEFAULT now(), published_at timestamptz, dispatch_count integer NOT NULL DEFAULT 0);
CREATE TABLE recap_events (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, run_id uuid NOT NULL REFERENCES recap_runs(id) ON DELETE CASCADE, batch_id uuid REFERENCES recap_batches(id) ON DELETE CASCADE, event_type text NOT NULL, detail jsonb, created_at timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE FUNCTION recap_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  IF TG_TABLE_NAME='recap_source_segments' THEN
   IF NOT EXISTS(SELECT 1 FROM recap_runs WHERE id=OLD.run_id) THEN RETURN OLD; END IF;
  ELSIF TG_TABLE_NAME='recap_lines' THEN
   IF NOT EXISTS(SELECT 1 FROM recap_versions WHERE id=OLD.version_id) THEN RETURN OLD; END IF;
  END IF;
 END IF;
 RAISE EXCEPTION 'recap snapshot is immutable' USING ERRCODE='23514';
END $$;
CREATE TRIGGER recap_source_immutable BEFORE UPDATE OR DELETE ON recap_source_segments FOR EACH ROW EXECUTE FUNCTION recap_immutable();
CREATE TRIGGER recap_line_immutable BEFORE UPDATE OR DELETE ON recap_lines FOR EACH ROW EXECUTE FUNCTION recap_immutable();
CREATE FUNCTION recap_bind_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r recap_runs; valid boolean;
BEGIN
 SELECT * INTO r FROM recap_runs WHERE id=NEW.run_id FOR UPDATE;
 IF r.state<>'queued' OR NEW.batch_ordinal>=r.batch_count OR EXISTS(SELECT 1 FROM recap_idempotency_keys WHERE run_id=r.id) OR EXISTS(SELECT 1 FROM recap_outbox WHERE run_id=r.id)
 THEN RAISE EXCEPTION 'recap source snapshot is closed' USING ERRCODE='23514'; END IF;
 IF r.source_kind='transcript' THEN
  SELECT EXISTS(SELECT 1 FROM transcript_segments s JOIN transcript_versions v ON v.id=s.version_id JOIN transcription_runs t ON t.id=v.run_id
   WHERE t.id=r.source_run_id AND v.id=r.source_version_id AND t.owner_id=r.owner_id AND t.project_id=r.project_id AND t.source_asset_id=r.source_asset_id
   AND t.state IN ('completed','completed_with_warnings') AND v.state='published' AND s.id=NEW.source_segment_id AND s.ordinal=NEW.ordinal AND s.start_us=NEW.start_us AND s.end_us=NEW.end_us AND s.text=NEW.text) INTO valid;
 ELSE
  SELECT EXISTS(SELECT 1 FROM translation_segments s JOIN translation_versions v ON v.id=s.version_id JOIN translation_runs t ON t.id=v.run_id
   WHERE t.id=r.source_run_id AND v.id=r.source_version_id AND t.owner_id=r.owner_id AND t.project_id=r.project_id AND t.source_asset_id=r.source_asset_id
   AND t.state='completed' AND v.sealed AND s.id=NEW.source_segment_id AND s.ordinal=NEW.ordinal AND s.start_us=NEW.start_us AND s.end_us=NEW.end_us AND s.text=NEW.text) INTO valid;
 END IF;
 IF NOT valid THEN RAISE EXCEPTION 'recap source binding violation' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recap_source_binding BEFORE INSERT ON recap_source_segments FOR EACH ROW EXECUTE FUNCTION recap_bind_source();
CREATE FUNCTION recap_bind_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r uuid; p text; matches integer; lo bigint; hi bigint;
BEGIN
 SELECT run_id,provenance INTO r,p FROM recap_versions WHERE id=NEW.version_id AND NOT sealed;
 IF r IS NULL OR (p='provider' AND NEW.provenance<>'provider') OR EXISTS(SELECT 1 FROM recap_lines l JOIN recap_versions v ON v.id=l.version_id WHERE l.id=NEW.id AND v.run_id<>r)
 THEN RAISE EXCEPTION 'recap line/version binding violation' USING ERRCODE='23514'; END IF;
 SELECT count(*),min(start_us),max(end_us) INTO matches,lo,hi FROM recap_source_segments WHERE run_id=r AND source_segment_id=ANY(NEW.source_segment_ids);
 IF matches<>cardinality(NEW.source_segment_ids) OR array_position(NEW.source_segment_ids,NULL) IS NOT NULL OR (NEW.grounding='source')<>(matches>0)
 THEN RAISE EXCEPTION 'recap reference binding violation' USING ERRCODE='23514'; END IF;
 NEW.start_us:=lo; NEW.end_us:=hi;
 RETURN NEW;
END $$;
CREATE TRIGGER recap_line_binding BEFORE INSERT ON recap_lines FOR EACH ROW EXECUTE FUNCTION recap_bind_line();
CREATE FUNCTION recap_seal_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  IF NOT EXISTS(SELECT 1 FROM recap_runs WHERE id=OLD.run_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'recap version is immutable' USING ERRCODE='23514';
 END IF;
 IF OLD.sealed OR NOT NEW.sealed OR (to_jsonb(NEW)-'sealed')<>(to_jsonb(OLD)-'sealed') THEN RAISE EXCEPTION 'only version sealing allowed' USING ERRCODE='23514'; END IF;
 IF (SELECT count(*) FROM recap_lines WHERE version_id=NEW.id)<>NEW.line_count OR EXISTS(SELECT 1 FROM recap_lines WHERE version_id=NEW.id AND ordinal>=NEW.line_count)
 THEN RAISE EXCEPTION 'recap line count/order mismatch' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recap_version_immutable BEFORE UPDATE OR DELETE ON recap_versions FOR EACH ROW EXECUTE FUNCTION recap_seal_version();
CREATE FUNCTION recap_pin_run() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (to_jsonb(NEW)-ARRAY['state','progress','completed_batch_count','active_version_id','dispatch_generation','available_at','lease_token','lease_expires_at','heartbeat_at','cancel_requested_at','failure_code','failure_retryable','started_at','completed_at','updated_at']) <>
    (to_jsonb(OLD)-ARRAY['state','progress','completed_batch_count','active_version_id','dispatch_generation','available_at','lease_token','lease_expires_at','heartbeat_at','cancel_requested_at','failure_code','failure_retryable','started_at','completed_at','updated_at'])
 THEN RAISE EXCEPTION 'recap execution identity is immutable' USING ERRCODE='23514'; END IF;
 IF NEW.active_version_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM recap_versions WHERE id=NEW.active_version_id AND run_id=NEW.id AND sealed)
 THEN RAISE EXCEPTION 'recap version must be sealed' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recap_run_pin BEFORE UPDATE ON recap_runs FOR EACH ROW EXECUTE FUNCTION recap_pin_run();
