CREATE TABLE "engine_turns" (
	"story_id" text NOT NULL,
	"turn_id" text NOT NULL,
	CONSTRAINT "engine_turns_story_id_turn_id_pk" PRIMARY KEY("story_id","turn_id")
);
--> statement-breakpoint
ALTER TABLE "engine_turns" ADD CONSTRAINT "engine_turns_story_id_stories_id_fk" FOREIGN KEY ("story_id") REFERENCES "public"."stories"("id") ON DELETE cascade ON UPDATE no action;