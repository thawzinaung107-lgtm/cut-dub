ALTER TABLE "user_preferences" ALTER COLUMN "locale" SET DEFAULT 'my';--> statement-breakpoint
ALTER TABLE "user_preferences" ADD COLUMN "tour_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "user_preferences" ADD COLUMN "tour_completed_at" timestamp with time zone;