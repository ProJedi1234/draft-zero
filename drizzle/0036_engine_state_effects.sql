CREATE TABLE "engine_state_effects" (
	"story_id" text NOT NULL,
	"run_id" text NOT NULL,
	"entry_id" text NOT NULL,
	"variant_group_id" text NOT NULL,
	"ops_json" text NOT NULL,
	CONSTRAINT "engine_state_effects_story_id_run_id_pk" PRIMARY KEY("story_id","run_id")
);
--> statement-breakpoint
ALTER TABLE "lorebook_entries" ADD COLUMN "state_incarnation" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "engine_state_effects" ADD CONSTRAINT "engine_state_effects_story_id_stories_id_fk" FOREIGN KEY ("story_id") REFERENCES "public"."stories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "engine_state_effects" ADD CONSTRAINT "engine_state_effects_entry_id_story_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."story_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "engine_state_effects_entry_idx" ON "engine_state_effects" USING btree ("entry_id");