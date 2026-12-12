CREATE TABLE "story_modules" (
	"story_id" text NOT NULL,
	"module_id" text NOT NULL,
	"version" text NOT NULL,
	"manifest_json" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"installed_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "story_modules_story_id_module_id_pk" PRIMARY KEY("story_id","module_id")
);
--> statement-breakpoint
ALTER TABLE "story_modules" ADD CONSTRAINT "story_modules_story_id_stories_id_fk" FOREIGN KEY ("story_id") REFERENCES "public"."stories"("id") ON DELETE cascade ON UPDATE no action;