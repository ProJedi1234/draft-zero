CREATE TABLE "lore_dismissals" (
	"id" text PRIMARY KEY NOT NULL,
	"story_id" text NOT NULL,
	"names_json" text NOT NULL,
	"keys_json" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lore_passes" (
	"id" text PRIMARY KEY NOT NULL,
	"story_id" text NOT NULL,
	"entry_id" text NOT NULL,
	"candidates_json" text NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "lore_passes_entry_id_unique" UNIQUE("entry_id")
);
--> statement-breakpoint
CREATE TABLE "lore_revisions" (
	"id" text PRIMARY KEY NOT NULL,
	"story_id" text NOT NULL,
	"lore_entry_id" text NOT NULL,
	"entry_id" text NOT NULL,
	"name" text NOT NULL,
	"keys_json" text NOT NULL,
	"content" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app_settings" ADD COLUMN "cards_passages_between_updates" integer DEFAULT 4 NOT NULL;--> statement-breakpoint
ALTER TABLE "app_settings" ADD COLUMN "cards_model_id" text;--> statement-breakpoint
ALTER TABLE "app_settings" ADD COLUMN "cards_thinking" text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "app_settings" ADD COLUMN "cards_provider_tag" text;--> statement-breakpoint
ALTER TABLE "app_settings" ADD COLUMN "cards_zdr" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app_settings" ADD COLUMN "cards_default_instructions" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "app_settings" ADD COLUMN "cards_disabled_categories_json" text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "lorebook_entries" ADD COLUMN "origin" text DEFAULT 'writer' NOT NULL;--> statement-breakpoint
ALTER TABLE "lorebook_entries" ADD COLUMN "auto_update" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "lorebook_entries" ADD COLUMN "anchor_entry_id" text;--> statement-breakpoint
ALTER TABLE "lorebook_entries" ADD COLUMN "whole_word" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "stories" ADD COLUMN "cards_since_position" integer;--> statement-breakpoint
ALTER TABLE "lore_dismissals" ADD CONSTRAINT "lore_dismissals_story_id_stories_id_fk" FOREIGN KEY ("story_id") REFERENCES "public"."stories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lore_passes" ADD CONSTRAINT "lore_passes_story_id_stories_id_fk" FOREIGN KEY ("story_id") REFERENCES "public"."stories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lore_passes" ADD CONSTRAINT "lore_passes_entry_id_story_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."story_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lore_revisions" ADD CONSTRAINT "lore_revisions_story_id_stories_id_fk" FOREIGN KEY ("story_id") REFERENCES "public"."stories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lore_revisions" ADD CONSTRAINT "lore_revisions_lore_entry_id_lorebook_entries_id_fk" FOREIGN KEY ("lore_entry_id") REFERENCES "public"."lorebook_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lore_revisions" ADD CONSTRAINT "lore_revisions_entry_id_story_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."story_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lore_dismissals_story_id_idx" ON "lore_dismissals" USING btree ("story_id");--> statement-breakpoint
CREATE INDEX "lore_passes_story_id_idx" ON "lore_passes" USING btree ("story_id");--> statement-breakpoint
CREATE INDEX "lore_revisions_story_id_idx" ON "lore_revisions" USING btree ("story_id");--> statement-breakpoint
CREATE UNIQUE INDEX "lore_revisions_lore_entry_id_entry_id_idx" ON "lore_revisions" USING btree ("lore_entry_id","entry_id");--> statement-breakpoint
ALTER TABLE "lorebook_entries" ADD CONSTRAINT "lorebook_entries_anchor_entry_id_story_entries_id_fk" FOREIGN KEY ("anchor_entry_id") REFERENCES "public"."story_entries"("id") ON DELETE set null ON UPDATE no action;