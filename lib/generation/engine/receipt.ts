import "server-only"

import { and, eq } from "drizzle-orm"

import { getDb } from "@/lib/db/client"
import { engineTurns, stories } from "@/lib/db/schema"
import { resolveStoryModules } from "./modules/service"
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
  return db.transaction(async (tx) => {
    // Serialize the installation snapshot with a module writer already in flight.
    await tx
      .select({ id: stories.id })
      .from(stories)
      .where(eq(stories.id, storyId))
      .for("share")
    const inserted = await tx
      .insert(engineTurns)
      .values({ storyId, turnId })
      .onConflictDoNothing()
      .returning({ id: engineTurns.turnId })
    if (!inserted.length) return { duplicate: true } as const
    const modules = await resolveStoryModules(storyId, tx)
    return { duplicate: false, engine, modules } as const
  })
}
