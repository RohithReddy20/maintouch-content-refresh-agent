ALTER TYPE "public"."run_state" ADD VALUE 'no_changes';--> statement-breakpoint
ALTER TABLE "refresh_runs" ADD COLUMN "no_change_reason" text;