import "server-only"

import { and, eq } from "drizzle-orm"

import { getDb } from "@/lib/db/client"
import { engineTurns, stories } from "@/lib/db/schema"
import { parseStoryFeatures } from "@/lib/world/features"

/** Snapshot activation before either the player's action or any provider call. */
export async function claimEngineTurn(storyId: string, turnId: string) {
  const db = await getDb()
  const [story] = await db
    .select({ features: stories.featuresJson, receipt: engineTurns.turnId })
    .from(stories)
    .leftJoin(
      engineTurns,
      and(eq(engineTurns.storyId, stories.id), eq(engineTurns.turnId, turnId))
    )
    .where(eq(stories.id, storyId))
  if (story?.receipt != null) return { duplicate: true } as const
  const engine = parseStoryFeatures(story?.features ?? null).engine
  if (!engine?.enabled) return { duplicate: false, engine: null } as const
  const inserted = await db
    .insert(engineTurns)
    .values({ storyId, turnId })
    .onConflictDoNothing()
    .returning({ id: engineTurns.turnId })
  return { duplicate: inserted.length === 0, engine } as const
}
