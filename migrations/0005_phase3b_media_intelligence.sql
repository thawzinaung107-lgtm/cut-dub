ALTER TABLE processing_jobs DROP CONSTRAINT processing_jobs_type_check;
ALTER TABLE processing_jobs ADD CONSTRAINT processing_jobs_type_check CHECK (type IN ('media_probe','scene_detect','keyframe_extract','thumbnail_generate','audio_extract','waveform_generate','proxy_generate'));
--> statement-breakpoint
CREATE TABLE processing_analyses (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), job_id uuid NOT NULL UNIQUE REFERENCES processing_jobs(id) ON DELETE CASCADE,
 schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version = 1), kind text NOT NULL CHECK (kind IN ('scene_detect','keyframe_extract','thumbnail_generate','audio_extract','waveform_generate','proxy_generate')),
 manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object'), created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE processing_generated_artifacts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), job_id uuid NOT NULL REFERENCES processing_jobs(id) ON DELETE CASCADE,
 attempt_id uuid NOT NULL REFERENCES processing_attempts(id) ON DELETE CASCADE,
 owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 kind text NOT NULL CHECK (kind IN ('keyframe','thumbnail','audio','waveform','proxy')),
 ordinal integer NOT NULL CHECK (ordinal >= 0), object_key text NOT NULL UNIQUE,
 mime_type text NOT NULL CHECK (mime_type IN ('image/jpeg','audio/wav','video/mp4','application/json')),
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','ready','deleting')),
 size_bytes bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0), etag text, checksum text,
 metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(job_id,attempt_id,kind,ordinal)
);
CREATE INDEX processing_generated_artifacts_cleanup ON processing_generated_artifacts(status,created_at);
CREATE INDEX processing_generated_artifacts_job ON processing_generated_artifacts(job_id,status,ordinal);
--> statement-breakpoint
CREATE TABLE processing_generation_reservations (
 job_id uuid PRIMARY KEY REFERENCES processing_jobs(id) ON DELETE CASCADE,
 owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 bytes bigint NOT NULL CHECK (bytes >= 0), status text NOT NULL CHECK (status IN ('reserved','settled','released')),
 actual_bytes bigint NOT NULL DEFAULT 0 CHECK (actual_bytes >= 0), updated_at timestamptz NOT NULL DEFAULT now()
);
