CREATE TABLE pipeline_config_versions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 preset text NOT NULL CHECK (preset IN ('quick_analysis','full_analysis','audio_preparation')),
 version integer NOT NULL CHECK (version > 0),
 definition_checksum text NOT NULL CHECK (definition_checksum ~ '^[0-9a-f]{64}$'),
 definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
 algorithms jsonb NOT NULL CHECK (jsonb_typeof(algorithms) = 'object'),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(preset,version,definition_checksum)
);
--> statement-breakpoint
CREATE TABLE pipeline_runs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 project_id uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
 source_asset_id uuid NOT NULL REFERENCES media_assets(id) ON DELETE RESTRICT,
 pipeline_type text NOT NULL CHECK (pipeline_type = 'movie_analysis'),
 pipeline_version integer NOT NULL CHECK (pipeline_version > 0),
 preset text NOT NULL CHECK (preset IN ('quick_analysis','full_analysis','audio_preparation')),
 preset_version integer NOT NULL CHECK (preset_version > 0),
 config_version_id uuid NOT NULL REFERENCES pipeline_config_versions(id) ON DELETE RESTRICT,
 input_config jsonb NOT NULL CHECK (jsonb_typeof(input_config) = 'object'),
 source_fingerprint text NOT NULL CHECK (source_fingerprint ~ '^[0-9a-f]{64}$'),
 state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','cancelling','cancelled','completed','completed_with_warnings','failed')),
 progress integer NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
 current_stage text,
 required_stages jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(required_stages) = 'array'),
 optional_stages jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(optional_stages) = 'array'),
 idempotency_key uuid NOT NULL,
 output_manifest_ref uuid,
 reused_from_run_id uuid REFERENCES pipeline_runs(id) ON DELETE SET NULL,
 failure_code text,
 failure_retryable boolean NOT NULL DEFAULT false,
 cancel_requested_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 started_at timestamptz,
 completed_at timestamptz,
 UNIQUE(owner_id,idempotency_key),
 CHECK (state <> 'completed' OR progress = 100),
 CHECK ((state IN ('cancelling','cancelled') AND cancel_requested_at IS NOT NULL) OR state NOT IN ('cancelling','cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX pipeline_runs_one_active_owner ON pipeline_runs(owner_id) WHERE state IN ('queued','running','cancelling');
CREATE INDEX pipeline_runs_owner_project_created ON pipeline_runs(owner_id,project_id,created_at DESC,id);
CREATE INDEX pipeline_runs_recovery ON pipeline_runs(state,created_at);
--> statement-breakpoint
CREATE TABLE pipeline_stages (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 run_id uuid NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
 stage_key text NOT NULL,
 kind text NOT NULL CHECK (kind IN ('source_validation','media_probe','scene_detection','keyframe_extraction','thumbnail_generation','audio_extraction','waveform_generation','proxy_generation','scene_thumbnails','manifest_assembly','readiness_validation')),
 ordinal integer NOT NULL CHECK (ordinal >= 0),
 required boolean NOT NULL,
 weight integer NOT NULL CHECK (weight > 0),
 job_id uuid REFERENCES processing_jobs(id) ON DELETE SET NULL,
 job_type text,
 -- Incremented whenever a stage is re-admitted, so the deterministic job idempotency key stays
 -- unique across retries while a repeated admission of the same generation replays one job.
 job_generation integer NOT NULL DEFAULT 1 CHECK (job_generation > 0),
 state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','ready','queued','running','completed','failed','skipped','cancelled')),
 progress integer CHECK (progress BETWEEN 0 AND 100),
 indeterminate boolean NOT NULL DEFAULT false,
 error_code text,
 retryable boolean NOT NULL DEFAULT false,
 started_at timestamptz,
 completed_at timestamptz,
 duration_ms bigint,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(run_id,stage_key),
 UNIQUE(job_id)
);
--> statement-breakpoint
CREATE INDEX pipeline_stages_ready ON pipeline_stages(state,updated_at);
CREATE INDEX pipeline_stages_run ON pipeline_stages(run_id,ordinal);
--> statement-breakpoint
CREATE TABLE pipeline_stage_dependencies (
 stage_id uuid NOT NULL REFERENCES pipeline_stages(id) ON DELETE CASCADE,
 depends_on_stage_id uuid NOT NULL REFERENCES pipeline_stages(id) ON DELETE CASCADE,
 PRIMARY KEY(stage_id,depends_on_stage_id),
 CHECK (stage_id <> depends_on_stage_id)
);
--> statement-breakpoint
CREATE INDEX pipeline_stage_dependencies_parent ON pipeline_stage_dependencies(depends_on_stage_id);
--> statement-breakpoint
CREATE TABLE pipeline_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 run_id uuid NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
 stage_id uuid REFERENCES pipeline_stages(id) ON DELETE CASCADE,
 event_type text NOT NULL CHECK (event_type IN ('created','stage_ready','stage_queued','stage_started','stage_completed','stage_skipped','stage_failed','stage_cancelled','manifest_assembled','cancel_requested','cancelled','retry_requested','resumed','completed','completed_with_warnings','failed','reconciled')),
 detail jsonb CHECK (detail IS NULL OR jsonb_typeof(detail) = 'object'),
 created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX pipeline_events_run ON pipeline_events(run_id,id);
--> statement-breakpoint
CREATE TABLE pipeline_manifests (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 run_id uuid NOT NULL UNIQUE REFERENCES pipeline_runs(id) ON DELETE CASCADE,
 schema_version integer NOT NULL CHECK (schema_version > 0),
 manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
 created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE pipeline_runs ADD CONSTRAINT pipeline_runs_manifest_fk FOREIGN KEY (output_manifest_ref) REFERENCES pipeline_manifests(id) ON DELETE SET NULL;
