CREATE TABLE processing_jobs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 project_id uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT, asset_id uuid NOT NULL REFERENCES media_assets(id) ON DELETE RESTRICT,
 type text NOT NULL DEFAULT 'media_probe' CHECK (type = 'media_probe'),
 idempotency_key uuid NOT NULL, status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed','cancelling','cancelled')),
 progress integer NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
 attempt_count integer NOT NULL DEFAULT 0, max_attempts integer NOT NULL DEFAULT 3,
 retryable boolean NOT NULL DEFAULT false, error_code text, output_metadata jsonb,
 dispatch_generation integer NOT NULL DEFAULT 1 CHECK (dispatch_generation > 0),
 input_config jsonb NOT NULL DEFAULT '{"maxDurationSeconds":7200}'::jsonb CHECK (jsonb_typeof(input_config) = 'object'), queue_job_id text,
 lease_token uuid, lease_expires_at timestamptz, heartbeat_at timestamptz,
 available_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(),
 started_at timestamptz, completed_at timestamptz, cancel_requested_at timestamptz,
 CHECK (attempt_count >= 0 AND max_attempts > 0 AND attempt_count <= max_attempts),
 CHECK ((status IN ('running','cancelling')) = (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
 CHECK ((status IN ('completed','failed','cancelled')) = (completed_at IS NOT NULL)),
 CHECK (status <> 'completed' OR (progress = 100 AND output_metadata IS NOT NULL)),
 UNIQUE(owner_id,idempotency_key)
);
--> statement-breakpoint
CREATE UNIQUE INDEX processing_jobs_one_active_owner ON processing_jobs(owner_id) WHERE status IN ('queued','running','cancelling');
CREATE INDEX processing_jobs_owner_project_created ON processing_jobs(owner_id,project_id,created_at DESC,id);
CREATE INDEX processing_jobs_recovery ON processing_jobs(status,lease_expires_at,available_at);
--> statement-breakpoint
CREATE TABLE processing_outbox (
 job_id uuid PRIMARY KEY REFERENCES processing_jobs(id) ON DELETE CASCADE,
 generation integer NOT NULL CHECK (generation > 0), available_at timestamptz NOT NULL DEFAULT now(),
 published_at timestamptz, dispatch_count integer NOT NULL DEFAULT 0 CHECK (dispatch_count >= 0)
);
CREATE INDEX processing_outbox_pending ON processing_outbox(available_at) WHERE published_at IS NULL;
--> statement-breakpoint
CREATE TABLE processing_attempts (
 id uuid PRIMARY KEY, job_id uuid NOT NULL REFERENCES processing_jobs(id) ON DELETE CASCADE,
 number integer NOT NULL CHECK (number > 0), status text NOT NULL CHECK (status IN ('running','completed','failed','cancelled','stalled')),
 error_code text, started_at timestamptz NOT NULL DEFAULT now(), heartbeat_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz,
 UNIQUE(job_id,number), CHECK ((status = 'running') = (completed_at IS NULL))
);
CREATE TABLE processing_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, job_id uuid NOT NULL REFERENCES processing_jobs(id) ON DELETE CASCADE,
 attempt_id uuid REFERENCES processing_attempts(id) ON DELETE CASCADE,
 event_type text NOT NULL CHECK (event_type IN ('created','started','heartbeat','completed','failed','retry_scheduled','retry_requested','cancel_requested','cancelled','stalled')),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX processing_events_job ON processing_events(job_id,id);
--> statement-breakpoint
CREATE TABLE processing_artifacts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), job_id uuid NOT NULL REFERENCES processing_jobs(id) ON DELETE CASCADE,
 kind text NOT NULL CHECK (kind = 'probe_metadata'), metadata jsonb NOT NULL CHECK (jsonb_typeof(metadata) = 'object'),
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(job_id,kind)
);
