CREATE TYPE "public"."media_type" AS ENUM('video', 'audio', 'image');--> statement-breakpoint
CREATE TYPE "public"."media_upload_status" AS ENUM('pending', 'uploading', 'complete', 'aborted', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."media_validation_status" AS ENUM('pending', 'pending_validation', 'rejected');--> statement-breakpoint
CREATE TABLE "media_accounts" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"used_bytes" bigint DEFAULT 0 NOT NULL,
	"reserved_bytes" bigint DEFAULT 0 NOT NULL,
	"quota_bytes" bigint NOT NULL,
	"active_uploads" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "media_accounts_bytes" CHECK ("media_accounts"."used_bytes" >= 0 and "media_accounts"."reserved_bytes" >= 0 and "media_accounts"."quota_bytes" > 0 and "media_accounts"."used_bytes" + "media_accounts"."reserved_bytes" <= "media_accounts"."quota_bytes"),
	CONSTRAINT "media_accounts_active" CHECK ("media_accounts"."active_uploads" >= 0)
);
--> statement-breakpoint
CREATE TABLE "media_assets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"original_name" text NOT NULL,
	"display_name" text NOT NULL,
	"declared_mime" text NOT NULL,
	"verified_mime" text,
	"size" bigint NOT NULL,
	"media_type" "media_type" NOT NULL,
	"upload_status" "media_upload_status" DEFAULT 'pending' NOT NULL,
	"validation_status" "media_validation_status" DEFAULT 'pending' NOT NULL,
	"width" integer,
	"height" integer,
	"duration" double precision,
	"codec_metadata" jsonb,
	"checksum" text NOT NULL,
	"final_key" text NOT NULL,
	"final_etag" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "media_assets_size" CHECK ("media_assets"."size" > 0 and "media_assets"."size" <= 9007199254740991),
	CONSTRAINT "media_assets_names" CHECK (char_length("media_assets"."original_name") between 1 and 255 and char_length(btrim("media_assets"."display_name")) between 1 and 255),
	CONSTRAINT "media_assets_checksum" CHECK ("media_assets"."checksum" ~ '^[A-Za-z0-9+/]{22}==$'),
	CONSTRAINT "media_assets_complete" CHECK ("media_assets"."upload_status" <> 'complete' or ("media_assets"."verified_mime" is not null and "media_assets"."final_etag" is not null and "media_assets"."validation_status" = 'pending_validation')),
	CONSTRAINT "media_assets_dimensions" CHECK (("media_assets"."width" is null or "media_assets"."width" > 0) and ("media_assets"."height" is null or "media_assets"."height" > 0) and ("media_assets"."duration" is null or "media_assets"."duration" >= 0))
);
--> statement-breakpoint
CREATE TABLE "media_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"upload_id" uuid,
	"event_type" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_events_type" CHECK ("media_events"."event_type" in ('initialized','multipart_created','url_issued','part_verified','completed','aborted','rejected','renamed','unlinked','deletion_requested'))
);
--> statement-breakpoint
CREATE TABLE "media_upload_parts" (
	"upload_id" uuid NOT NULL,
	"part_number" integer NOT NULL,
	"size" integer NOT NULL,
	"checksum" text NOT NULL,
	"etag" text,
	CONSTRAINT "media_upload_parts_upload_id_part_number_pk" PRIMARY KEY("upload_id","part_number"),
	CONSTRAINT "media_upload_parts_bounds" CHECK ("media_upload_parts"."part_number" between 1 and 10000 and "media_upload_parts"."size" > 0),
	CONSTRAINT "media_upload_parts_checksum" CHECK ("media_upload_parts"."checksum" ~ '^[A-Za-z0-9+/]{22}==$')
);
--> statement-breakpoint
CREATE TABLE "media_uploads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"mode" text NOT NULL,
	"status" "media_upload_status" DEFAULT 'pending' NOT NULL,
	"staging_key" text NOT NULL,
	"provider_upload_id" text,
	"part_size" integer NOT NULL,
	"part_count" integer NOT NULL,
	"accounting" text DEFAULT 'reserved' NOT NULL,
	"last_url_expires_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_uploads_mode" CHECK ("media_uploads"."mode" in ('single','multipart')),
	CONSTRAINT "media_uploads_accounting" CHECK ("media_uploads"."accounting" in ('reserved','used','released')),
	CONSTRAINT "media_uploads_fingerprint" CHECK ("media_uploads"."fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "media_uploads_parts" CHECK ("media_uploads"."part_size" >= 5242880 and "media_uploads"."part_count" between 1 and 10000 and ("media_uploads"."mode" <> 'single' or "media_uploads"."part_count" = 1)),
	CONSTRAINT "media_uploads_expiry" CHECK ("media_uploads"."expires_at" > "media_uploads"."created_at"),
	CONSTRAINT "media_uploads_terminal_accounting" CHECK (("media_uploads"."status" not in ('complete','aborted','rejected') or "media_uploads"."accounting" <> 'reserved') and ("media_uploads"."status" <> 'complete' or "media_uploads"."accounting" = 'used'))
);
--> statement-breakpoint
CREATE TABLE "project_media" (
	"project_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_media_project_id_asset_id_pk" PRIMARY KEY("project_id","asset_id")
);
--> statement-breakpoint
ALTER TABLE "media_accounts" ADD CONSTRAINT "media_accounts_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_assets" ADD CONSTRAINT "media_assets_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_events" ADD CONSTRAINT "media_events_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_events" ADD CONSTRAINT "media_events_asset_id_media_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."media_assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_events" ADD CONSTRAINT "media_events_upload_id_media_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."media_uploads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_upload_parts" ADD CONSTRAINT "media_upload_parts_upload_id_media_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."media_uploads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_uploads" ADD CONSTRAINT "media_uploads_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_uploads" ADD CONSTRAINT "media_uploads_asset_id_media_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."media_assets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_uploads" ADD CONSTRAINT "media_uploads_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_media" ADD CONSTRAINT "project_media_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_media" ADD CONSTRAINT "project_media_asset_id_media_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."media_assets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "media_assets_final_key_uidx" ON "media_assets" USING btree ("final_key");--> statement-breakpoint
CREATE INDEX "media_assets_owner_created_idx" ON "media_assets" USING btree ("owner_id","created_at","id");--> statement-breakpoint
CREATE INDEX "media_events_owner_created_idx" ON "media_events" USING btree ("owner_id","created_at");--> statement-breakpoint
CREATE INDEX "media_events_asset_idx" ON "media_events" USING btree ("asset_id");--> statement-breakpoint
CREATE UNIQUE INDEX "media_uploads_owner_idempotency_uidx" ON "media_uploads" USING btree ("owner_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "media_uploads_asset_uidx" ON "media_uploads" USING btree ("asset_id");--> statement-breakpoint
CREATE UNIQUE INDEX "media_uploads_staging_uidx" ON "media_uploads" USING btree ("staging_key");--> statement-breakpoint
CREATE INDEX "media_uploads_owner_status_idx" ON "media_uploads" USING btree ("owner_id","status");--> statement-breakpoint
CREATE INDEX "media_uploads_project_created_idx" ON "media_uploads" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "project_media_asset_idx" ON "project_media" USING btree ("asset_id");