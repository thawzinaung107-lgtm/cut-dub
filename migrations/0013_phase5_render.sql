CREATE TABLE composition_revisions (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  revision integer NOT NULL CHECK(revision > 0), document jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(project_id,revision)
);
--> statement-breakpoint
CREATE TABLE render_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, revision integer NOT NULL, snapshot jsonb NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','rendering','completed','failed','cancelled')),
  progress integer NOT NULL DEFAULT 0 CHECK(progress BETWEEN 0 AND 100), attempt_count integer NOT NULL DEFAULT 0,
  generation integer NOT NULL DEFAULT 1, lease_token uuid, lease_expires_at timestamptz, cancel_requested_at timestamptz,
  error_code text, object_key text, manifest jsonb, created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz,
  UNIQUE(project_id,revision), FOREIGN KEY(project_id,revision) REFERENCES composition_revisions(project_id,revision)
);
--> statement-breakpoint
CREATE TABLE render_outbox (job_id uuid PRIMARY KEY REFERENCES render_jobs(id) ON DELETE CASCADE, generation integer NOT NULL, published_at timestamptz);
--> statement-breakpoint
CREATE TABLE render_events (id bigserial PRIMARY KEY, job_id uuid NOT NULL REFERENCES render_jobs(id) ON DELETE CASCADE, event_type text NOT NULL, detail jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE TABLE render_attempts (id uuid PRIMARY KEY, job_id uuid NOT NULL REFERENCES render_jobs(id) ON DELETE CASCADE, attempt_number integer NOT NULL, state text NOT NULL, error_code text, started_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz, UNIQUE(job_id,attempt_number));
