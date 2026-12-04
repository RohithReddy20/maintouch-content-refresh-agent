CREATE TABLE "eval_suite_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"trigger" text NOT NULL,
	"suites" jsonb NOT NULL,
	"passed" boolean NOT NULL,
	"summary" jsonb NOT NULL,
	"results" jsonb NOT NULL,
	"cost_usd" double precision DEFAULT 0 NOT NULL,
	"duration_ms" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "webhook_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid,
	"cms_publication_id" uuid,
	"direction" text NOT NULL,
	"event" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"url" text NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"status_code" integer,
	"signature_valid" boolean,
	"duplicate" boolean DEFAULT false NOT NULL,
	"payload" jsonb NOT NULL,
	"response_body" text,
	"error" text,
	"latency_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "brand_profiles" ADD COLUMN "facts_profile_id" uuid;--> statement-breakpoint
ALTER TABLE "brand_profiles" ADD COLUMN "change_note" text;--> statement-breakpoint
ALTER TABLE "cms_publications" ADD COLUMN "rollback_ref" text;--> statement-breakpoint
ALTER TABLE "cms_publications" ADD COLUMN "diff" text;--> statement-breakpoint
ALTER TABLE "page_versions" ADD COLUMN "cms_publication_id" uuid;--> statement-breakpoint
ALTER TABLE "proposed_rules" ADD COLUMN "source_run_id" uuid;--> statement-breakpoint
ALTER TABLE "proposed_rules" ADD COLUMN "rule_payload" jsonb;--> statement-breakpoint
ALTER TABLE "proposed_rules" ADD COLUMN "reviewer_note" text;--> statement-breakpoint
ALTER TABLE "proposed_rules" ADD COLUMN "applied_profile_id" uuid;--> statement-breakpoint
ALTER TABLE "proposed_rules" ADD COLUMN "eval_case_id" uuid;--> statement-breakpoint
ALTER TABLE "refresh_runs" ADD COLUMN "cooldown_override" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "refresh_runs" ADD COLUMN "publish_adapter" text;--> statement-breakpoint
ALTER TABLE "refresh_runs" ADD COLUMN "review_note" text;--> statement-breakpoint
ALTER TABLE "refresh_runs" ADD COLUMN "reviewed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "gsc_access_token_enc" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "gsc_property_url" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "gsc_last_sync_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "gsc_last_error" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "cms_adapter" text DEFAULT 'github_pr' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "webhook_url" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "webhook_secret_enc" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "schedule_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "schedule_cron" text DEFAULT '0 6 * * 1' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "schedule_max_runs" integer DEFAULT 3 NOT NULL;--> statement-breakpoint
ALTER TABLE "eval_suite_runs" ADD CONSTRAINT "eval_suite_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_cms_publication_id_cms_publications_id_fk" FOREIGN KEY ("cms_publication_id") REFERENCES "public"."cms_publications"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "webhook_deliveries_key_idx" ON "webhook_deliveries" USING btree ("idempotency_key","direction");