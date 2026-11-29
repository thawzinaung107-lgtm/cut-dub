CREATE TYPE "public"."project_activity_type" AS ENUM('created', 'updated', 'duplicated', 'archived', 'unarchived', 'deleted', 'restored', 'draft_saved', 'revision_restored', 'opened');--> statement-breakpoint
CREATE TYPE "public"."project_type" AS ENUM('movie_recap', 'subtitles', 'voice_dubbing', 'video_editor', 'thumbnail');--> statement-breakpoint
CREATE TYPE "public"."project_workflow_status" AS ENUM('draft', 'in_progress', 'ready');--> statement-breakpoint
CREATE TABLE "project_activity" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"event_type" "project_activity_type" NOT NULL,
	"revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_activity_positive_revision" CHECK ("project_activity"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "project_drafts" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"state" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_drafts_schema_version" CHECK (jsonb_typeof("project_drafts"."state") = 'object' and "project_drafts"."state" @> '{"schemaVersion":1}'::jsonb)
);
--> statement-breakpoint
CREATE TABLE "project_idempotency" (
	"owner_id" uuid NOT NULL,
	"key" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"response_status" integer NOT NULL,
	"response_body" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_idempotency_owner_id_key_pk" PRIMARY KEY("owner_id","key"),
	CONSTRAINT "project_idempotency_fingerprint" CHECK ("project_idempotency"."fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "project_idempotency_response_status" CHECK ("project_idempotency"."response_status" between 200 and 499)
);
--> statement-breakpoint
CREATE TABLE "project_revisions" (
	"project_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"snapshot" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_revisions_project_id_revision_pk" PRIMARY KEY("project_id","revision"),
	CONSTRAINT "project_revisions_positive_revision" CHECK ("project_revisions"."revision" > 0),
	CONSTRAINT "project_revisions_snapshot_object" CHECK (jsonb_typeof("project_revisions"."snapshot") = 'object')
);
--> statement-breakpoint
CREATE TABLE "project_settings" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"source_language" text DEFAULT 'auto' NOT NULL,
	"target_language" text DEFAULT 'my' NOT NULL,
	"aspect_ratio" text DEFAULT '9:16' NOT NULL,
	"resolution" text DEFAULT '1080p' NOT NULL,
	CONSTRAINT "project_settings_source_language" CHECK ("project_settings"."source_language" in ('en', 'my', 'auto')),
	CONSTRAINT "project_settings_target_language" CHECK ("project_settings"."target_language" in ('en', 'my')),
	CONSTRAINT "project_settings_aspect_ratio" CHECK ("project_settings"."aspect_ratio" in ('9:16', '16:9', '1:1')),
	CONSTRAINT "project_settings_resolution" CHECK ("project_settings"."resolution" in ('720p', '1080p', '2160p'))
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"type" "project_type" NOT NULL,
	"status" "project_workflow_status" DEFAULT 'draft' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_opened_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "projects_title_length" CHECK (char_length(btrim("projects"."title")) between 1 and 160),
	CONSTRAINT "projects_description_length" CHECK ("projects"."description" is null or char_length("projects"."description") <= 2000),
	CONSTRAINT "projects_positive_revision" CHECK ("projects"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "project_activity" ADD CONSTRAINT "project_activity_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_activity" ADD CONSTRAINT "project_activity_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_drafts" ADD CONSTRAINT "project_drafts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_idempotency" ADD CONSTRAINT "project_idempotency_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_revisions" ADD CONSTRAINT "project_revisions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_settings" ADD CONSTRAINT "project_settings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_activity_project_created_idx" ON "project_activity" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "project_activity_actor_created_idx" ON "project_activity" USING btree ("actor_id","created_at");--> statement-breakpoint
CREATE INDEX "projects_owner_updated_idx" ON "projects" USING btree ("owner_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "projects_owner_created_idx" ON "projects" USING btree ("owner_id","created_at","id");--> statement-breakpoint
CREATE INDEX "projects_owner_title_idx" ON "projects" USING btree ("owner_id","title","id");--> statement-breakpoint
CREATE INDEX "projects_owner_opened_idx" ON "projects" USING btree ("owner_id","last_opened_at","id");--> statement-breakpoint
CREATE INDEX "projects_owner_lifecycle_idx" ON "projects" USING btree ("owner_id","deleted_at","archived_at");--> statement-breakpoint
CREATE INDEX "projects_owner_type_status_idx" ON "projects" USING btree ("owner_id","type","status");