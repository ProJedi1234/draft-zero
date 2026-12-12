import "server-only"

import { and, desc, eq, isNull } from "drizzle-orm"

import type { DrizzleDb, DrizzleTx } from "@/lib/db/client"
import { readLiveLoreEntities } from "@/lib/db/lore"
import { engineStateEffects, stories, storyEntries } from "@/lib/db/schema"
import { decodeOps, type StateField } from "./ops"
import { createStateOverlay, hasEntity, stateDeclarations } from "./overlay"
import { readLiveEffects } from "./storage"

export type { StateAddress, StateField, StateOp, StateValue } from "./ops"
export type {
  EngineStateTransaction,
  EngineStateView,
  StateCell,
} from "./overlay"

export class EngineStateConflict extends Error {}

export type EngineStateRun = Awaited<ReturnType<typeof openEngineStateRun>>

async function liveTail(tx: DrizzleTx, storyId: string) {
  const [tail] = await tx
    .select({
      position: storyEntries.position,
      variantGroupId: storyEntries.variantGroupId,
    })
    .from(storyEntries)
    .where(
      and(
        eq(storyEntries.storyId, storyId),
        eq(storyEntries.isActive, true),
        isNull(storyEntries.deletedAt)
      )
    )
    .orderBy(desc(storyEntries.position))
    .limit(1)
  return tail
}

export async function openEngineStateRun(
  db: DrizzleDb,
  {
    storyId,
    runId,
    retryVariantGroupId,
    fields,
  }: {
    storyId: string
    runId: string
    retryVariantGroupId?: string
    fields: readonly StateField[]
  }
) {
  // Throws on a bad or duplicate field before any read.
  stateDeclarations(fields)

  const { prefix, entities, retryPosition } = await db.transaction(
    async (tx) => {
      let retryPosition: number | undefined
      if (retryVariantGroupId !== undefined) {
        const tail = await liveTail(tx, storyId)
        if (tail?.variantGroupId !== retryVariantGroupId)
          throw new EngineStateConflict(
            "Only the newest live passage can be retried."
          )
        retryPosition = tail.position
      }
      const prefix = await readLiveEffects(tx, storyId, retryPosition)
      const entities = await readLiveLoreEntities(tx, storyId, retryPosition)
      return { prefix, entities, retryPosition }
    },
    { isolationLevel: "repeatable read", accessMode: "read only" }
  )

  const base = prefix.flatMap((row) => decodeOps(row.opsJson))
  const overlay = createStateOverlay({ fields, base, entities })

  return {
    forModule: overlay.forModule,
    begin: overlay.begin,

    async commit(
      tx: DrizzleTx,
      anchor: { entryId: string; variantGroupId: string }
    ) {
      overlay.seal()
      const pending = overlay.pending()
      const [story] = await tx
        .select({ id: stories.id })
        .from(stories)
        .where(eq(stories.id, storyId))
        .for("no key update")
      if (!story) throw new EngineStateConflict("The story no longer exists.")

      const [previous] = await tx
        .select()
        .from(engineStateEffects)
        .where(
          and(
            eq(engineStateEffects.storyId, storyId),
            eq(engineStateEffects.runId, runId)
          )
        )
      if (previous) {
        if (
          previous.entryId !== anchor.entryId ||
          previous.variantGroupId !== anchor.variantGroupId
        )
          throw new EngineStateConflict(
            "This state run already belongs to another passage."
          )
        return "already-committed" as const
      }

      const [entry] = await tx
        .select()
        .from(storyEntries)
        .where(
          and(
            eq(storyEntries.storyId, storyId),
            eq(storyEntries.id, anchor.entryId)
          )
        )
      if (
        !entry ||
        entry.source !== "generated" ||
        !entry.isActive ||
        entry.deletedAt !== null ||
        entry.variantGroupId !== anchor.variantGroupId ||
        entry.variantGroupId !== (retryVariantGroupId ?? entry.id) ||
        (retryPosition !== undefined && entry.position !== retryPosition)
      )
        throw new EngineStateConflict(
          "The state run needs its live generated passage."
        )
      if (
        retryPosition !== undefined &&
        (await liveTail(tx, storyId))?.variantGroupId !== retryVariantGroupId
      )
        throw new EngineStateConflict(
          "Only the newest live passage can be retried."
        )

      // Narration can depend on a read-only prerequisite. Validate its snapshot too.
      if (fields.length > 0) {
        const current = await readLiveEffects(tx, storyId, entry.position)
        if (
          current.length !== prefix.length ||
          current.some(
            (row, i) =>
              row.runId !== prefix[i]?.runId ||
              row.entryId !== prefix[i]?.entryId
          )
        )
          throw new EngineStateConflict("Live state changed during this run.")

        const currentEntities = await readLiveLoreEntities(
          tx,
          storyId,
          entry.position
        )
        for (const owned of [...base, ...pending]) {
          if (hasEntity(owned, entities) !== hasEntity(owned, currentEntities))
            throw new EngineStateConflict(
              "Live state entities changed during this run."
            )
        }
      }

      const inserted = await tx
        .insert(engineStateEffects)
        .values({ storyId, runId, ...anchor, opsJson: JSON.stringify(pending) })
        .onConflictDoNothing()
        .returning({ runId: engineStateEffects.runId })
      if (inserted.length === 0)
        throw new EngineStateConflict(
          "The passage already belongs to another state run."
        )
      return "committed" as const
    },
  }
}
