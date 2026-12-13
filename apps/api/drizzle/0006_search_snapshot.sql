ALTER TABLE "workspaces" ADD COLUMN "gsc_batch_id" uuid;
--> statement-breakpoint
ALTER TABLE "gsc_metrics" ADD COLUMN "batch_id" uuid;
