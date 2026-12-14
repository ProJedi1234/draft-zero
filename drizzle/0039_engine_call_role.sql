ALTER TABLE "generation_calls" ADD COLUMN "role" text;--> statement-breakpoint
ALTER TABLE "generation_calls" ADD COLUMN "run_id" text;--> statement-breakpoint
-- Before 0039 an agent round was the only take-kind row with a subject slot.
UPDATE "generation_calls" SET "role" = 'agent' WHERE "request_kind" IN ('generate', 'continue', 'retry') AND "subject_group_id" IS NOT NULL;
