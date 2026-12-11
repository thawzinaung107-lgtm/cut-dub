ALTER TABLE composition_revisions ADD COLUMN snapshot jsonb;
--> statement-breakpoint
UPDATE composition_revisions v SET snapshot=r.snapshot FROM render_jobs r WHERE r.project_id=v.project_id AND r.revision=v.revision;
--> statement-breakpoint
CREATE INDEX render_jobs_recovery ON render_jobs(lease_expires_at) WHERE state='rendering';
--> statement-breakpoint
CREATE INDEX render_jobs_owner_active ON render_jobs(owner_id) WHERE state IN ('queued','rendering');
--> statement-breakpoint
-- Retain keys even after a project/account is hard-deleted so orphan cleanup can finish.
CREATE TABLE render_outputs (
  object_key text PRIMARY KEY, job_id uuid NOT NULL, attempt_id uuid NOT NULL, owner_id uuid NOT NULL,
  size_bytes bigint NOT NULL DEFAULT 0, accounted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
INSERT INTO render_outputs(object_key,job_id,attempt_id,owner_id,size_bytes,accounted)
SELECT object_key,id,id,owner_id,COALESCE((manifest->>'size')::bigint,0),true FROM render_jobs WHERE object_key IS NOT NULL;
