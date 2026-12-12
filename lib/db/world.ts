import { and, eq, lte } from "drizzle-orm"

import type { DrizzleDb, DrizzleTx } from "@/lib/db/client"
import { readCards, withCardSnapshot } from "@/lib/db/lore"
import { storyEntries, worldPatches } from "@/lib/db/schema"
import { foldCards } from "@/lib/lore/fold"
import { worldOp } from "@/lib/services/world.schema"
import { foldWorld, type WorldPatch } from "@/lib/world/fold"

export async function readWorldData(
  db: DrizzleDb | DrizzleTx,
  storyId: string,
  throughPosition?: number
) {
  return withCardSnapshot(db, (tx) =>
    readWorldSnapshot(tx, storyId, throughPosition)
  )
}

async function readWorldSnapshot(
  db: DrizzleTx,
  storyId: string,
  throughPosition?: number
) {
  const entries = await db
    .select({
      id: storyEntries.id,
      position: storyEntries.position,
      variantGroupId: storyEntries.variantGroupId,
      isActive: storyEntries.isActive,
      deletedAt: storyEntries.deletedAt,
      source: storyEntries.source,
    })
    .from(storyEntries)
    .where(
      and(
        eq(storyEntries.storyId, storyId),
        throughPosition === undefined
          ? undefined
          : lte(storyEntries.position, throughPosition)
      )
    )
  const cards = await readCards(db, storyId)
  const lore =
    throughPosition === undefined
      ? cards.cards
      : foldCards(cards.rows, cards.revisions, entries, cards.storyVersion)
  const rows = await db
    .select()
    .from(worldPatches)
    .where(eq(worldPatches.storyId, storyId))
  const patches: WorldPatch[] = []
  for (const row of rows) {
    let ops: unknown
    try {
      ops = JSON.parse(row.opsJson)
    } catch {
      console.error("[world] invalid patch JSON", row.id)
      continue
    }
    const parsed = worldOp.array().safeParse(ops)
    if (!parsed.success) {
      console.error("[world] invalid patch ops", row.id)
      continue
    }
    patches.push({ ...row, ops: parsed.data })
  }
  return {
    entries,
    lore,
    patches,
    state: foldWorld(storyId, entries, lore, patches),
  }
}
