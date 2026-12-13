ALTER TABLE "refresh_hunks" ADD COLUMN "review_version" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE "refresh_hunks" SET "review_version" = 1 WHERE "review_status" <> 'pending';
