CREATE TYPE "public"."change_type" AS ENUM('update_stats', 'add_aeo_answer', 'update_date_refs', 'tighten_structure', 'add_internal_link', 'clarify_comparison');--> statement-breakpoint
CREATE TYPE "public"."claim_status" AS ENUM('verified', 'needs_review', 'ungrounded');--> statement-breakpoint
CREATE TYPE "public"."claim_type" AS ENUM('numeric', 'date', 'integration', 'customer', 'competitor', 'capability', 'other');--> statement-breakpoint
CREATE TYPE "public"."eval_case_kind" AS ENUM('golden', 'regression');--> statement-breakpoint
CREATE TYPE "public"."fact_category" AS ENUM('product_capability', 'integration', 'customer', 'positioning', 'pricing', 'metric', 'company', 'competitor');--> statement-breakpoint
CREATE TYPE "public"."gsc_source" AS ENUM('fixture_replay', 'live_oauth');--> statement-breakpoint
CREATE TYPE "public"."hunk_review_status" AS ENUM('pending', 'approved', 'rejected', 'edited');--> statement-breakpoint
CREATE TYPE "public"."page_type" AS ENUM('home', 'pricing', 'legal', 'contact', 'demo', 'about', 'platform', 'solution', 'customer', 'integration', 'blog', 'resource', 'research', 'other');--> statement-breakpoint
CREATE TYPE "public"."publication_status" AS ENUM('pending', 'published', 'failed', 'rolled_back');--> statement-breakpoint
CREATE TYPE "public"."rejection_reason" AS ENUM('factual_error', 'off_brand_voice', 'wrong_intent', 'unverified_claim', 'locked_cta_touched', 'too_aggressive', 'cannibalization_risk');--> statement-breakpoint
CREATE TYPE "public"."risk_level" AS ENUM('low', 'medium', 'high');--> statement-breakpoint
CREATE TYPE "public"."rule_status" AS ENUM('pending', 'accepted', 'dismissed');--> statement-breakpoint
CREATE TYPE "public"."run_state" AS ENUM('queued', 'crawling', 'prioritizing', 'drafting', 'verifying_claims', 'evaluating', 'awaiting_approval', 'publishing', 'published', 'rejected', 'failed');--> statement-breakpoint
CREATE TYPE "public"."step_status" AS ENUM('running', 'succeeded', 'failed', 'skipped');--> statement-breakpoint
CREATE TABLE "aeo_probe_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"prompt_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"engine_slot" text NOT NULL,
	"engine" text NOT NULL,
	"engine_family" text NOT NULL,
	"model" text NOT NULL,
	"persona" text NOT NULL,
	"run_index" integer NOT NULL,
	"answer" text NOT NULL,
	"observation" jsonb NOT NULL,
	"brand_mentioned" boolean NOT NULL,
	"brand_cited" boolean NOT NULL,
	"input_tokens" integer NOT NULL,
	"output_tokens" integer NOT NULL,
	"cost_usd" double precision NOT NULL,
	"cost_is_estimate" boolean NOT NULL,
	"latency_ms" integer NOT NULL,
	"status" text NOT NULL,
	"error" text,
	"fallback_from" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "aeo_prompts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"text" text NOT NULL,
	"intent" text NOT NULL,
	"topic" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"generated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "brand_facts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"brand_profile_id" uuid NOT NULL,
	"source_page_id" uuid NOT NULL,
	"category" "fact_category" NOT NULL,
	"statement" text NOT NULL,
	"source_url" text NOT NULL,
	"evidence_snippet" text NOT NULL,
	"confidence" double precision NOT NULL,
	"verified_verbatim" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "brand_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"profile" jsonb NOT NULL,
	"source_page_urls" jsonb NOT NULL,
	"extraction_model" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "claim_verifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"refresh_run_id" uuid NOT NULL,
	"hunk_id" uuid NOT NULL,
	"claim" text NOT NULL,
	"claim_type" "claim_type" NOT NULL,
	"status" "claim_status" NOT NULL,
	"fact_id" uuid,
	"source_url" text,
	"evidence_snippet" text,
	"evidence_verbatim" boolean NOT NULL,
	"downgraded_from" "claim_status",
	"origin" text NOT NULL,
	"reasoning" text NOT NULL,
	"verifier_model" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cms_publications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"refresh_run_id" uuid NOT NULL,
	"page_id" uuid NOT NULL,
	"adapter_type" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"revision_hash" text NOT NULL,
	"status" "publication_status" DEFAULT 'pending' NOT NULL,
	"external_ref" text,
	"payload" jsonb,
	"error" text,
	"published_at" timestamp with time zone,
	"rolled_back_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cms_publications_idempotency_key_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "eval_cases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"page_id" uuid,
	"refresh_run_id" uuid,
	"hunk_id" uuid,
	"kind" "eval_case_kind" NOT NULL,
	"source" text NOT NULL,
	"name" text NOT NULL,
	"input" jsonb NOT NULL,
	"expectation" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "eval_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"refresh_run_id" uuid,
	"eval_case_id" uuid,
	"judge_model" text NOT NULL,
	"rubric_version" text NOT NULL,
	"judge" jsonb NOT NULL,
	"overall_score" double precision NOT NULL,
	"deterministic_passed" boolean NOT NULL,
	"invariant_report" jsonb NOT NULL,
	"claim_summary" jsonb NOT NULL,
	"passed" boolean NOT NULL,
	"gate_reasons" jsonb NOT NULL,
	"cost_usd" double precision DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gsc_metrics" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"page_id" uuid NOT NULL,
	"url" text NOT NULL,
	"query" text NOT NULL,
	"date" date NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"ctr" double precision NOT NULL,
	"position" double precision NOT NULL,
	"source" "gsc_source" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "llm_cost_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid,
	"refresh_run_id" uuid,
	"run_step_id" uuid,
	"aeo_probe_run_id" uuid,
	"purpose" text NOT NULL,
	"provider" text NOT NULL,
	"engine" text NOT NULL,
	"model" text NOT NULL,
	"input_tokens" integer NOT NULL,
	"output_tokens" integer NOT NULL,
	"cache_read_tokens" integer DEFAULT 0 NOT NULL,
	"cache_write_tokens" integer DEFAULT 0 NOT NULL,
	"cost_usd" double precision NOT NULL,
	"cost_is_estimate" boolean NOT NULL,
	"latency_ms" integer NOT NULL,
	"success" boolean NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "page_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"page_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"markdown" text NOT NULL,
	"content_hash" text NOT NULL,
	"source" text NOT NULL,
	"refresh_run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"url" text NOT NULL,
	"path" text NOT NULL,
	"page_type" "page_type" NOT NULL,
	"title" text NOT NULL,
	"h1" text NOT NULL,
	"meta_description" text DEFAULT '' NOT NULL,
	"canonical_url" text NOT NULL,
	"published_at" timestamp with time zone,
	"modified_at" timestamp with time zone,
	"sitemap_lastmod" timestamp with time zone,
	"http_status" integer NOT NULL,
	"content_hash" text NOT NULL,
	"word_count" integer NOT NULL,
	"markdown" text NOT NULL,
	"sections" jsonb NOT NULL,
	"internal_links" jsonb NOT NULL,
	"external_links" jsonb NOT NULL,
	"locked" boolean DEFAULT false NOT NULL,
	"lock_reason" text,
	"locked_sections" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"raw_html_bytes" integer NOT NULL,
	"last_crawled_at" timestamp with time zone NOT NULL,
	"last_published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "proposed_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"source_hunk_id" uuid,
	"reason_code" "rejection_reason" NOT NULL,
	"rule_type" text NOT NULL,
	"rule_text" text NOT NULL,
	"status" "rule_status" DEFAULT 'pending' NOT NULL,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "refresh_hunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"refresh_run_id" uuid NOT NULL,
	"page_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"section_heading" text NOT NULL,
	"anchor" text NOT NULL,
	"change_type" "change_type" NOT NULL,
	"original_text" text NOT NULL,
	"proposed_text" text NOT NULL,
	"rationale" text NOT NULL,
	"evidence_signals" jsonb NOT NULL,
	"cited_urls" jsonb NOT NULL,
	"risk_level" "risk_level" NOT NULL,
	"invariants_passed" boolean NOT NULL,
	"invariant_violations" jsonb NOT NULL,
	"cannibalization" jsonb NOT NULL,
	"review_status" "hunk_review_status" DEFAULT 'pending' NOT NULL,
	"rejection_reason" "rejection_reason",
	"rejection_note" text,
	"edited_text" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "refresh_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"page_id" uuid NOT NULL,
	"state" "run_state" DEFAULT 'queued' NOT NULL,
	"trigger" text NOT NULL,
	"brand_profile_id" uuid,
	"priority_score" double precision,
	"priority_breakdown" jsonb,
	"base_content_hash" text,
	"revision_hash" text,
	"llm_provider" text,
	"draft_model" text,
	"auto_approvable" boolean,
	"total_cost_usd" double precision DEFAULT 0 NOT NULL,
	"error" text,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "run_steps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"refresh_run_id" uuid NOT NULL,
	"step" "run_state" NOT NULL,
	"status" "step_status" NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"input" jsonb,
	"output" jsonb,
	"error" text,
	"cost_usd" double precision DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"duration_ms" integer
);
--> statement-breakpoint
CREATE TABLE "workspaces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"site_url" text NOT NULL,
	"sitemap_url" text NOT NULL,
	"cooldown_days" integer DEFAULT 28 NOT NULL,
	"diff_budget" double precision DEFAULT 0.45 NOT NULL,
	"gsc_mode" "gsc_source" DEFAULT 'fixture_replay' NOT NULL,
	"gsc_refresh_token_enc" text,
	"gsc_token_expires_at" timestamp with time zone,
	"last_crawl_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspaces_site_url_unique" UNIQUE("site_url")
);
--> statement-breakpoint
ALTER TABLE "aeo_probe_runs" ADD CONSTRAINT "aeo_probe_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aeo_probe_runs" ADD CONSTRAINT "aeo_probe_runs_prompt_id_aeo_prompts_id_fk" FOREIGN KEY ("prompt_id") REFERENCES "public"."aeo_prompts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aeo_prompts" ADD CONSTRAINT "aeo_prompts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brand_facts" ADD CONSTRAINT "brand_facts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brand_facts" ADD CONSTRAINT "brand_facts_brand_profile_id_brand_profiles_id_fk" FOREIGN KEY ("brand_profile_id") REFERENCES "public"."brand_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brand_facts" ADD CONSTRAINT "brand_facts_source_page_id_pages_id_fk" FOREIGN KEY ("source_page_id") REFERENCES "public"."pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brand_profiles" ADD CONSTRAINT "brand_profiles_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_verifications" ADD CONSTRAINT "claim_verifications_refresh_run_id_refresh_runs_id_fk" FOREIGN KEY ("refresh_run_id") REFERENCES "public"."refresh_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_verifications" ADD CONSTRAINT "claim_verifications_hunk_id_refresh_hunks_id_fk" FOREIGN KEY ("hunk_id") REFERENCES "public"."refresh_hunks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_verifications" ADD CONSTRAINT "claim_verifications_fact_id_brand_facts_id_fk" FOREIGN KEY ("fact_id") REFERENCES "public"."brand_facts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_publications" ADD CONSTRAINT "cms_publications_refresh_run_id_refresh_runs_id_fk" FOREIGN KEY ("refresh_run_id") REFERENCES "public"."refresh_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cms_publications" ADD CONSTRAINT "cms_publications_page_id_pages_id_fk" FOREIGN KEY ("page_id") REFERENCES "public"."pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_cases" ADD CONSTRAINT "eval_cases_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_cases" ADD CONSTRAINT "eval_cases_page_id_pages_id_fk" FOREIGN KEY ("page_id") REFERENCES "public"."pages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_cases" ADD CONSTRAINT "eval_cases_refresh_run_id_refresh_runs_id_fk" FOREIGN KEY ("refresh_run_id") REFERENCES "public"."refresh_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_cases" ADD CONSTRAINT "eval_cases_hunk_id_refresh_hunks_id_fk" FOREIGN KEY ("hunk_id") REFERENCES "public"."refresh_hunks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_refresh_run_id_refresh_runs_id_fk" FOREIGN KEY ("refresh_run_id") REFERENCES "public"."refresh_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_eval_case_id_eval_cases_id_fk" FOREIGN KEY ("eval_case_id") REFERENCES "public"."eval_cases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_metrics" ADD CONSTRAINT "gsc_metrics_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_metrics" ADD CONSTRAINT "gsc_metrics_page_id_pages_id_fk" FOREIGN KEY ("page_id") REFERENCES "public"."pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_cost_ledger" ADD CONSTRAINT "llm_cost_ledger_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_cost_ledger" ADD CONSTRAINT "llm_cost_ledger_refresh_run_id_refresh_runs_id_fk" FOREIGN KEY ("refresh_run_id") REFERENCES "public"."refresh_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_cost_ledger" ADD CONSTRAINT "llm_cost_ledger_run_step_id_run_steps_id_fk" FOREIGN KEY ("run_step_id") REFERENCES "public"."run_steps"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_versions" ADD CONSTRAINT "page_versions_page_id_pages_id_fk" FOREIGN KEY ("page_id") REFERENCES "public"."pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pages" ADD CONSTRAINT "pages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposed_rules" ADD CONSTRAINT "proposed_rules_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refresh_hunks" ADD CONSTRAINT "refresh_hunks_refresh_run_id_refresh_runs_id_fk" FOREIGN KEY ("refresh_run_id") REFERENCES "public"."refresh_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refresh_hunks" ADD CONSTRAINT "refresh_hunks_page_id_pages_id_fk" FOREIGN KEY ("page_id") REFERENCES "public"."pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refresh_runs" ADD CONSTRAINT "refresh_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refresh_runs" ADD CONSTRAINT "refresh_runs_page_id_pages_id_fk" FOREIGN KEY ("page_id") REFERENCES "public"."pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refresh_runs" ADD CONSTRAINT "refresh_runs_brand_profile_id_brand_profiles_id_fk" FOREIGN KEY ("brand_profile_id") REFERENCES "public"."brand_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_steps" ADD CONSTRAINT "run_steps_refresh_run_id_refresh_runs_id_fk" FOREIGN KEY ("refresh_run_id") REFERENCES "public"."refresh_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "aeo_probe_runs_prompt_idx" ON "aeo_probe_runs" USING btree ("prompt_id","engine_slot");--> statement-breakpoint
CREATE UNIQUE INDEX "aeo_probe_runs_uq" ON "aeo_probe_runs" USING btree ("batch_id","prompt_id","engine_slot","run_index");--> statement-breakpoint
CREATE INDEX "brand_facts_ws_idx" ON "brand_facts" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "brand_facts_statement_trgm_idx" ON "brand_facts" USING gin ("statement" gin_trgm_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "brand_profiles_ws_version_uq" ON "brand_profiles" USING btree ("workspace_id","version");--> statement-breakpoint
CREATE INDEX "claim_verifications_run_idx" ON "claim_verifications" USING btree ("refresh_run_id");--> statement-breakpoint
CREATE INDEX "gsc_metrics_page_idx" ON "gsc_metrics" USING btree ("page_id","date");--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_metrics_uq" ON "gsc_metrics" USING btree ("page_id","query","date","source");--> statement-breakpoint
CREATE INDEX "llm_cost_ledger_run_idx" ON "llm_cost_ledger" USING btree ("refresh_run_id");--> statement-breakpoint
CREATE INDEX "llm_cost_ledger_purpose_idx" ON "llm_cost_ledger" USING btree ("workspace_id","purpose");--> statement-breakpoint
CREATE UNIQUE INDEX "page_versions_page_version_uq" ON "page_versions" USING btree ("page_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "pages_workspace_url_uq" ON "pages" USING btree ("workspace_id","url");--> statement-breakpoint
CREATE INDEX "pages_workspace_type_idx" ON "pages" USING btree ("workspace_id","page_type");--> statement-breakpoint
CREATE INDEX "pages_title_trgm_idx" ON "pages" USING gin ("title" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "pages_h1_trgm_idx" ON "pages" USING gin ("h1" gin_trgm_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "refresh_hunks_run_ordinal_uq" ON "refresh_hunks" USING btree ("refresh_run_id","ordinal");--> statement-breakpoint
CREATE INDEX "refresh_runs_page_state_idx" ON "refresh_runs" USING btree ("page_id","state");--> statement-breakpoint
CREATE INDEX "run_steps_run_idx" ON "run_steps" USING btree ("refresh_run_id","started_at");