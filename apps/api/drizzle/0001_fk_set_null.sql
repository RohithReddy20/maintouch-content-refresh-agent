ALTER TABLE "claim_verifications" DROP CONSTRAINT "claim_verifications_fact_id_brand_facts_id_fk";
--> statement-breakpoint
ALTER TABLE "refresh_runs" DROP CONSTRAINT "refresh_runs_brand_profile_id_brand_profiles_id_fk";
--> statement-breakpoint
ALTER TABLE "claim_verifications" ADD CONSTRAINT "claim_verifications_fact_id_brand_facts_id_fk" FOREIGN KEY ("fact_id") REFERENCES "public"."brand_facts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refresh_runs" ADD CONSTRAINT "refresh_runs_brand_profile_id_brand_profiles_id_fk" FOREIGN KEY ("brand_profile_id") REFERENCES "public"."brand_profiles"("id") ON DELETE set null ON UPDATE no action;