ALTER TABLE "workspaces" ADD COLUMN "daily_call_limit" integer;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "call_day" date;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "daily_calls" integer DEFAULT 0 NOT NULL;