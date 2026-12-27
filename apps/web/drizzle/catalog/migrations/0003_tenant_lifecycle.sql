ALTER TYPE "public"."provisioning_status" ADD VALUE 'held';--> statement-breakpoint
ALTER TYPE "public"."provisioning_status" ADD VALUE 'refused';--> statement-breakpoint
ALTER TYPE "public"."provisioning_status" ADD VALUE 'pending_deletion';--> statement-breakpoint
ALTER TYPE "public"."provisioning_status" ADD VALUE 'deleted';--> statement-breakpoint
ALTER TABLE "tenant_projects" ALTER COLUMN "neon_project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_projects" ALTER COLUMN "encrypted_connection_string" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_projects" ADD COLUMN "created_by_user_id" text;--> statement-breakpoint
ALTER TABLE "tenant_projects" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_projects" ADD COLUMN "lease_token" text;--> statement-breakpoint
ALTER TABLE "tenant_projects" ADD COLUMN "lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenant_projects" ADD COLUMN "last_error" text;--> statement-breakpoint
ALTER TABLE "tenant_projects" ADD COLUMN "held_reason" text;--> statement-breakpoint
ALTER TABLE "tenant_projects" ADD COLUMN "next_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenant_projects" ADD COLUMN "status_changed_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_projects" ADD COLUMN "restore_paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenant_projects" ADD COLUMN "delete_after" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "tenant_projects_created_by_user_id_idx" ON "tenant_projects" USING btree ("created_by_user_id");--> statement-breakpoint
ALTER TABLE "tenant_projects" ADD CONSTRAINT "tenant_projects_active_has_database" CHECK ("tenant_projects"."status" <> 'active' or ("tenant_projects"."neon_project_id" is not null and "tenant_projects"."encrypted_connection_string" is not null));