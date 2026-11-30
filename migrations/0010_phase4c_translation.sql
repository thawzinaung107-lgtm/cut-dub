-- Phase 4C: text-only translation of one immutable transcript revision.
CREATE TABLE translation_runs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 project_id uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
 source_asset_id uuid NOT NULL REFERENCES media_assets(id) ON DELETE RESTRICT,
 transcript_run_id uuid NOT NULL REFERENCES transcription_runs(id) ON DELETE RESTRICT,
 source_version_id uuid NOT NULL REFERENCES transcript_versions(id) ON DELETE RESTRICT,
 source_language text NOT NULL CHECK(source_language ~ '^[a-z]{2,3}(-[a-z0-9]{2,8})*$'),
 target_language text NOT NULL CHECK(target_language ~ '^[a-z]{2,3}(-[a-z0-9]{2,8})*$'),
 provider_id uuid NOT NULL REFERENCES ai_providers(id) ON DELETE RESTRICT,
 provider_snapshot jsonb NOT NULL CHECK(jsonb_typeof(provider_snapshot)='object'),
 execution_key text NOT NULL CHECK(execution_key ~ '^[0-9a-f]{64}$'),
 source_checksum text NOT NULL CHECK(source_checksum ~ '^[0-9a-f]{64}$'),
 contract_version integer NOT NULL CHECK(contract_version=1), adapter_version integer NOT NULL CHECK(adapter_version=1), prompt_version integer NOT NULL CHECK(prompt_version=1),
 state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','translating','completed','failed','cancelled','outcome_unknown')),
 progress integer NOT NULL DEFAULT 0 CHECK(progress BETWEEN 0 AND 100),
 batch_count integer NOT NULL CHECK(batch_count>0), completed_batch_count integer NOT NULL DEFAULT 0,
 segment_count integer NOT NULL CHECK(segment_count>0), active_version_id uuid,
 dispatch_generation integer NOT NULL DEFAULT 1 CHECK(dispatch_generation>0), available_at timestamptz NOT NULL DEFAULT now(),
 lease_token uuid, lease_expires_at timestamptz, heartbeat_at timestamptz, cancel_requested_at timestamptz,
 failure_code text, failure_retryable boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, completed_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(owner_id,execution_key), CHECK(source_language<>target_language),
 CHECK(completed_batch_count BETWEEN 0 AND batch_count),
 CHECK(state<>'translating' OR (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
 CHECK(state NOT IN ('completed','failed','cancelled','outcome_unknown') OR completed_at IS NOT NULL),
 CHECK(state<>'completed' OR (progress=100 AND active_version_id IS NOT NULL AND completed_batch_count=batch_count)),
 CHECK(state NOT IN ('failed','outcome_unknown') OR failure_code IS NOT NULL)
);
CREATE UNIQUE INDEX translation_one_active_owner ON translation_runs(owner_id) WHERE state IN ('queued','translating');
CREATE INDEX translation_owner_project ON translation_runs(owner_id,project_id,created_at DESC);
CREATE INDEX translation_recovery ON translation_runs(state,lease_expires_at,available_at);
CREATE TABLE translation_idempotency_keys (
 owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, idempotency_key uuid NOT NULL,
 request_hash text NOT NULL, run_id uuid NOT NULL REFERENCES translation_runs(id) ON DELETE CASCADE,
 PRIMARY KEY(owner_id,idempotency_key)
);
CREATE TABLE translation_source_segments (
 run_id uuid NOT NULL REFERENCES translation_runs(id) ON DELETE CASCADE,
 source_segment_id uuid NOT NULL REFERENCES transcript_segments(id) ON DELETE RESTRICT,
 ordinal integer NOT NULL CHECK(ordinal>=0), batch_ordinal integer NOT NULL CHECK(batch_ordinal>=0),
 start_us bigint NOT NULL CHECK(start_us BETWEEN 0 AND 9007199254740991),
 end_us bigint NOT NULL CHECK(end_us BETWEEN 1 AND 9007199254740991),
 text text NOT NULL CHECK(char_length(text)<=64000),
 PRIMARY KEY(run_id,source_segment_id), UNIQUE(run_id,ordinal), CHECK(end_us>start_us)
);
CREATE TABLE translation_batches (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), run_id uuid NOT NULL REFERENCES translation_runs(id) ON DELETE CASCADE,
 source_checksum text NOT NULL CHECK(source_checksum ~ '^[0-9a-f]{64}$'),
 ordinal integer NOT NULL CHECK(ordinal>=0), state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','prepared','sent','completed','failed','outcome_unknown')),
 attempt_count integer NOT NULL DEFAULT 0 CHECK(attempt_count BETWEEN 0 AND 3),
 output jsonb CHECK(output IS NULL OR jsonb_typeof(output)='array'), error_code text,
 completed_at timestamptz, UNIQUE(run_id,ordinal)
);
CREATE TABLE translation_batch_attempts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), batch_id uuid NOT NULL REFERENCES translation_batches(id) ON DELETE CASCADE,
 attempt_number integer NOT NULL CHECK(attempt_number BETWEEN 1 AND 3), lease_token uuid NOT NULL,
 state text NOT NULL CHECK(state IN ('prepared','sent','completed','rejected','preflight_failed','unknown')),
 correlation_id uuid NOT NULL UNIQUE, sent_at timestamptz, completed_at timestamptz,
 error_code text, usage_id uuid UNIQUE REFERENCES ai_request_usage(id) ON DELETE RESTRICT,
 UNIQUE(batch_id,attempt_number), CHECK(state<>'sent' OR sent_at IS NOT NULL)
);
CREATE TABLE translation_budget_reservations (
 attempt_id uuid PRIMARY KEY REFERENCES translation_batch_attempts(id) ON DELETE CASCADE,
 owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 reserved_micros bigint NOT NULL CHECK(reserved_micros>=0), settled_micros bigint CHECK(settled_micros>=0),
 state text NOT NULL DEFAULT 'reserved' CHECK(state IN ('reserved','settled','released')),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX translation_reservations_owner ON translation_budget_reservations(owner_id,state);
CREATE TABLE translation_versions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), run_id uuid NOT NULL REFERENCES translation_runs(id) ON DELETE CASCADE,
 version integer NOT NULL CHECK(version>0), provenance text NOT NULL CHECK(provenance IN ('provider','manual')),
 segment_count integer NOT NULL CHECK(segment_count>0), checksum text NOT NULL,
 created_by uuid REFERENCES users(id) ON DELETE SET NULL, created_at timestamptz NOT NULL DEFAULT now(),
 sealed boolean NOT NULL DEFAULT false, UNIQUE(run_id,version), UNIQUE(id,run_id),
 CHECK((version=1 AND provenance='provider') OR (version>1 AND provenance='manual'))
);
ALTER TABLE translation_runs ADD CONSTRAINT translation_active_version_fk FOREIGN KEY(active_version_id,id) REFERENCES translation_versions(id,run_id) ON DELETE RESTRICT;
CREATE TABLE translation_segments (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), version_id uuid NOT NULL REFERENCES translation_versions(id) ON DELETE CASCADE,
 source_segment_id uuid NOT NULL REFERENCES transcript_segments(id) ON DELETE RESTRICT,
 ordinal integer NOT NULL, start_us bigint NOT NULL, end_us bigint NOT NULL,
 source_text text NOT NULL, text text NOT NULL CHECK(char_length(text) BETWEEN 1 AND 64000),
 provenance text NOT NULL CHECK(provenance IN ('provider','manual')),
 UNIQUE(version_id,ordinal), UNIQUE(version_id,source_segment_id)
);
CREATE TABLE translation_outbox (
 run_id uuid PRIMARY KEY REFERENCES translation_runs(id) ON DELETE CASCADE, generation integer NOT NULL,
 available_at timestamptz NOT NULL DEFAULT now(), published_at timestamptz, dispatch_count integer NOT NULL DEFAULT 0
);
CREATE TABLE translation_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, run_id uuid NOT NULL REFERENCES translation_runs(id) ON DELETE CASCADE,
 batch_id uuid REFERENCES translation_batches(id) ON DELETE CASCADE,
 event_type text NOT NULL, detail jsonb, created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE FUNCTION translation_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  IF TG_TABLE_NAME='translation_source_segments' THEN
   IF NOT EXISTS(SELECT 1 FROM translation_runs WHERE id=OLD.run_id) THEN RETURN OLD; END IF;
  ELSIF TG_TABLE_NAME='translation_segments' THEN
   IF NOT EXISTS(SELECT 1 FROM translation_versions WHERE id=OLD.version_id) THEN RETURN OLD; END IF;
  END IF;
 END IF;
 RAISE EXCEPTION 'translation snapshot is immutable' USING ERRCODE='23514';
END $$;
CREATE TRIGGER translation_source_immutable BEFORE UPDATE OR DELETE ON translation_source_segments FOR EACH ROW EXECUTE FUNCTION translation_immutable();
CREATE TRIGGER translation_segment_immutable BEFORE UPDATE OR DELETE ON translation_segments FOR EACH ROW EXECUTE FUNCTION translation_immutable();
CREATE FUNCTION translation_bind_segment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM translation_versions v JOIN translation_source_segments s ON s.run_id=v.run_id AND s.source_segment_id=NEW.source_segment_id
   WHERE v.id=NEW.version_id AND NOT v.sealed AND s.ordinal=NEW.ordinal AND s.start_us=NEW.start_us AND s.end_us=NEW.end_us AND s.text=NEW.source_text)
 THEN RAISE EXCEPTION 'translation timing/source binding violation' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER translation_segment_binding BEFORE INSERT ON translation_segments FOR EACH ROW EXECUTE FUNCTION translation_bind_segment();
CREATE FUNCTION translation_seal_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  IF NOT EXISTS(SELECT 1 FROM translation_runs WHERE id=OLD.run_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'translation version is immutable' USING ERRCODE='23514';
 END IF;
 IF OLD.sealed THEN RAISE EXCEPTION 'translation version is immutable' USING ERRCODE='23514'; END IF;
 IF NOT NEW.sealed OR (to_jsonb(NEW)-'sealed')<>(to_jsonb(OLD)-'sealed') THEN RAISE EXCEPTION 'only version sealing allowed' USING ERRCODE='23514'; END IF;
 IF (SELECT count(*) FROM translation_segments WHERE version_id=NEW.id)<>NEW.segment_count OR
    NEW.segment_count<>(SELECT segment_count FROM translation_runs WHERE id=NEW.run_id)
 THEN RAISE EXCEPTION 'translation segment count mismatch' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER translation_version_immutable BEFORE UPDATE OR DELETE ON translation_versions FOR EACH ROW EXECUTE FUNCTION translation_seal_version();
CREATE FUNCTION translation_pin_run() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (to_jsonb(NEW)-ARRAY['state','progress','completed_batch_count','active_version_id','dispatch_generation','available_at','lease_token','lease_expires_at','heartbeat_at','cancel_requested_at','failure_code','failure_retryable','started_at','completed_at','updated_at']) <>
    (to_jsonb(OLD)-ARRAY['state','progress','completed_batch_count','active_version_id','dispatch_generation','available_at','lease_token','lease_expires_at','heartbeat_at','cancel_requested_at','failure_code','failure_retryable','started_at','completed_at','updated_at'])
 THEN RAISE EXCEPTION 'translation execution identity is immutable' USING ERRCODE='23514'; END IF;
 IF NEW.active_version_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM translation_versions WHERE id=NEW.active_version_id AND run_id=NEW.id AND sealed)
 THEN RAISE EXCEPTION 'translation version must be sealed' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER translation_run_pin BEFORE UPDATE ON translation_runs FOR EACH ROW EXECUTE FUNCTION translation_pin_run();
