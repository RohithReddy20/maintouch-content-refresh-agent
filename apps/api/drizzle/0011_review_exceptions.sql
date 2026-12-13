CREATE TABLE "review_exceptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"refresh_run_id" uuid NOT NULL,
	"hunk_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"wording" text NOT NULL,
	"reason" text NOT NULL,
	"concerns" jsonb NOT NULL,
	"fact_ids" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "review_exceptions" ADD CONSTRAINT "review_exceptions_refresh_run_id_refresh_runs_id_fk" FOREIGN KEY ("refresh_run_id") REFERENCES "public"."refresh_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_exceptions" ADD CONSTRAINT "review_exceptions_hunk_id_refresh_hunks_id_fk" FOREIGN KEY ("hunk_id") REFERENCES "public"."refresh_hunks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "review_exceptions_run_idx" ON "review_exceptions" USING btree ("refresh_run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "review_exceptions_active_uq" ON "review_exceptions" USING btree ("hunk_id") WHERE "review_exceptions"."superseded_at" is null;