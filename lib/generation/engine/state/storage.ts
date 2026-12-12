import "server-only"

import { and, asc, eq, isNull, lt, ne } from "drizzle-orm"

import type { DrizzleTx } from "@/lib/db/client"
import { engineStateEffects, storyEntries } from "@/lib/db/schema"
import { decodeOps, type OwnedStateOp } from "./ops"

export function readLiveEffects(
  tx: DrizzleTx,
  storyId: string,
  beforePosition?: number
) {
  return tx
    .select({
      runId: engineStateEffects.runId,
      entryId: engineStateEffects.entryId,
      opsJson: engineStateEffects.opsJson,
    })
    .from(engineStateEffects)
    .innerJoin(
      storyEntries,
      and(
        eq(storyEntries.id, engineStateEffects.entryId),
        eq(storyEntries.storyId, engineStateEffects.storyId),
        eq(storyEntries.variantGroupId, engineStateEffects.variantGroupId)
      )
    )
    .where(
      and(
        eq(engineStateEffects.storyId, storyId),
        eq(storyEntries.isActive, true),
        isNull(storyEntries.deletedAt),
        ne(engineStateEffects.opsJson, "[]"),
        beforePosition === undefined
          ? undefined
          : lt(storyEntries.position, beforePosition)
      )
    )
    .orderBy(asc(storyEntries.position))
}

export async function copyEngineState(
  tx: DrizzleTx,
  {
    sourceId,
    copyId,
    entryIds,
    entityCopies,
  }: {
    sourceId: string
    copyId: string
    entryIds: ReadonlyMap<string, string>
    entityCopies: ReadonlyMap<string, { id: string; incarnation: string }>
  }
) {
  const effects = await readLiveEffects(tx, sourceId)
  const rows = effects.flatMap((effect) => {
    const entryId = entryIds.get(effect.entryId)
    if (entryId === undefined) return []
    const ops = decodeOps(effect.opsJson).flatMap((owned): OwnedStateOp[] => {
      const { address } = owned.op
      if (address.scope !== "entity") return [owned]
      const copy =
        owned.entityIncarnation === undefined
          ? undefined
          : entityCopies.get(owned.entityIncarnation)
      return copy === undefined
        ? []
        : [
            {
              ...owned,
              entityIncarnation: copy.incarnation,
              op: { ...owned.op, address: { ...address, entityId: copy.id } },
            },
          ]
    })
    return ops.length === 0
      ? []
      : [
          {
            storyId: copyId,
            runId: entryId,
            entryId,
            variantGroupId: entryId,
            opsJson: JSON.stringify(ops),
          },
        ]
  })
  for (let start = 0; start < rows.length; start += 1000) {
    await tx.insert(engineStateEffects).values(rows.slice(start, start + 1000))
  }
}
