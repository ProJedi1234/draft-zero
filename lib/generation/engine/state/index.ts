import "server-only"

import { and, desc, eq, isNull } from "drizzle-orm"

import type { DrizzleDb, DrizzleTx } from "@/lib/db/client"
import { readLiveLoreEntities } from "@/lib/db/lore"
import { engineStateEffects, stories, storyEntries } from "@/lib/db/schema"
import { fail, ok, parseInput } from "@/lib/services/result"
import {
  copyStateValue,
  decodeOps,
  encodeOps,
  identifier,
  stateOps,
  type OwnedStateOp,
  type StateAddress,
  type StateField,
  type StateValue,
} from "./ops"
import { readLiveEffects } from "./storage"

export type { StateAddress, StateField, StateOp, StateValue } from "./ops"

export class EngineStateConflict extends Error {}

const fieldKey = (
  { scope, key }: Pick<StateAddress, "scope" | "key">,
  moduleId: string
) => JSON.stringify([scope, scope === "module" ? moduleId : null, key])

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

function hasEntity(op: OwnedStateOp, entities: ReadonlyMap<string, string>) {
  const { address } = op.op
  return (
    address.scope !== "entity" ||
    (op.entityIncarnation !== undefined &&
      entities.get(address.entityId) === op.entityIncarnation)
  )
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
  const declarations = new Map<string, StateField>()
  for (const field of fields) {
    identifier.parse(field.moduleId)
    identifier.parse(field.key)
    const key = fieldKey(field, field.moduleId)
    if (declarations.has(key)) throw new Error("Duplicate engine state field.")
    declarations.set(key, { ...field })
  }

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
  let pending: OwnedStateOp[] = []
  let sealed = false

  const ownerOf = (address: StateAddress, moduleId: string) =>
    declarations.get(fieldKey(address, moduleId))

  return {
    forModule(moduleId: string) {
      return {
        read() {
          const cells = new Map<
            string,
            { address: StateAddress; value: StateValue }
          >()
          for (const owned of [...base, ...pending]) {
            const { moduleId: writer, op } = owned
            const { address } = op
            if (address.scope === "module" && writer !== moduleId) continue
            if (ownerOf(address, writer)?.moduleId !== writer) continue
            if (!hasEntity(owned, entities)) continue
            const key = JSON.stringify(address)
            if (op.type === "delete") cells.delete(key)
            else cells.set(key, { address, value: op.value })
          }
          return structuredClone([...cells.values()])
        },

        stage(input: unknown) {
          if (sealed) return fail("conflict", "This state run is sealed.")
          const parsed = parseInput(stateOps, input)
          if (!parsed.ok) return parsed
          const next = [...pending]
          for (const op of parsed.data) {
            const { address } = op
            const field = ownerOf(address, moduleId)
            if (field?.moduleId !== moduleId)
              return fail(
                "invalid",
                "This module does not own the state field."
              )
            const entityIncarnation =
              address.scope === "entity"
                ? entities.get(address.entityId)
                : undefined
            if (address.scope === "entity" && entityIncarnation === undefined)
              return fail(
                "invalid",
                "The state entity is outside the live lore."
              )
            let validated = op
            if (op.type === "set") {
              const parsed = field.schema.safeParse(op.value)
              const value = parsed.success
                ? copyStateValue(parsed.data)
                : undefined
              if (value === undefined)
                return fail(
                  "invalid",
                  "The state value does not match its field schema."
                )
              validated = { ...op, value }
            }
            next.push({ moduleId, op: validated, entityIncarnation })
          }
          const json = encodeOps(next)
          if (json === null)
            return fail("invalid", "The run exceeds its state budget.")
          pending = decodeOps(json)
          return ok(null)
        },
      }
    },

    async commit(
      tx: DrizzleTx,
      anchor: { entryId: string; variantGroupId: string }
    ) {
      sealed = true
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

      if (pending.length > 0) {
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
