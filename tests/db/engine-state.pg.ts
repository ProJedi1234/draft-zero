import { afterAll, beforeAll, expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { z } from "zod"

import type { DrizzleTx } from "@/lib/db/client"
import type {
  StateAddress,
  StateField,
  StateValue,
} from "@/lib/generation/engine/state"
import { closeDb, getDb, migrateOnce } from "./harness"

const { EngineStateConflict, openEngineStateRun } =
  await import("@/lib/generation/engine/state")
const { engineStateEffects, lorebookEntries, storyEntries } =
  await import("@/lib/db/schema")
const { recordOp } = await import("@/lib/db/journal")
const { NO_ORIGIN } = await import("@/lib/services/context")
const { deleteEntry, rewindToEntry } = await import("@/lib/services/entries")
const { redoStoryOp, selectVariantByOffset, undoStoryOp } =
  await import("@/lib/services/history")
const { createStory, deleteStory, duplicateStory } =
  await import("@/lib/services/stories")

beforeAll(migrateOnce)
afterAll(closeDb)

const db = await getDb()
const now = "2026-12-12T00:00:00Z"
const clock = { scope: "story", key: "clock" } as const
const scratch = { scope: "module", key: "scratch" } as const
const entity = (entityId: string) => ({
  scope: "entity" as const,
  key: "trust",
  entityId,
})
const set = (address: StateAddress, value: StateValue) => ({
  type: "set",
  address,
  value,
})
const fields: StateField[] = [
  { ...clock, moduleId: "world", schema: z.number().int().min(0) },
  {
    ...scratch,
    moduleId: "world",
    schema: z.union([
      z.string(),
      z
        .custom<{ secret: string[] }>(
          (value) =>
            value !== null &&
            typeof value === "object" &&
            Object.getPrototypeOf(value) === Object.prototype &&
            Object.hasOwn(value, "secret")
        )
        .transform((value) =>
          Object.defineProperty(value, "toJSON", {
            value: () => "unexpected schema output",
          })
        ),
    ]),
  },
  { ...scratch, moduleId: "game", schema: z.json() },
  { scope: "entity", key: "trust", moduleId: "world", schema: z.boolean() },
]

async function story() {
  const result = await createStory({ title: "State fixture" }, NO_ORIGIN)
  if (!result.ok) throw new Error(result.error)
  return result.data.id
}

async function lore(
  storyId: string,
  {
    id = crypto.randomUUID(),
    anchorEntryId,
  }: { id?: string; anchorEntryId?: string } = {}
) {
  await db.insert(lorebookEntries).values({
    id,
    storyId,
    name: "The keeper",
    category: "character",
    keysJson: "[]",
    anchorEntryId,
    origin: anchorEntryId === undefined ? "writer" : "auto",
    createdAt: now,
    updatedAt: now,
  })
  return id
}

function open(
  storyId: string,
  runId = crypto.randomUUID(),
  retryVariantGroupId?: string
) {
  return openEngineStateRun(db, { storyId, fields, runId, retryVariantGroupId })
}

async function read(storyId: string, moduleId = "world") {
  return (await open(storyId)).forModule(moduleId).read()
}

function take(storyId: string, position: number, variantGroupId?: string) {
  const entryId = crypto.randomUUID()
  return {
    storyId,
    position,
    entryId,
    variantGroupId: variantGroupId ?? entryId,
  }
}

async function insertTake(
  tx: DrizzleTx,
  row: ReturnType<typeof take>,
  previousEntryId?: string
) {
  const { entryId: id, storyId, position, variantGroupId } = row
  if (previousEntryId)
    await tx
      .update(storyEntries)
      .set({ isActive: false })
      .where(eq(storyEntries.id, previousEntryId))
  await tx.insert(storyEntries).values({
    id,
    storyId,
    position,
    variantGroupId,
    variantIndex: previousEntryId ? 1 : 0,
    source: "generated",
    text: "The bell rang.",
    createdAt: now,
  })
}

type Run = Awaited<ReturnType<typeof open>>
async function publish(
  run: Run,
  row: ReturnType<typeof take>,
  previousEntryId?: string
) {
  return db.transaction(async (tx) => {
    await insertTake(tx, row, previousEntryId)
    const committed = await run.commit(tx, {
      entryId: row.entryId,
      variantGroupId: row.variantGroupId,
    })
    await recordOp(
      tx,
      row.storyId,
      previousEntryId
        ? {
            kind: "retry",
            variantGroupId: row.variantGroupId,
            previousEntryId,
            newEntryId: row.entryId,
          }
        : { kind: "turn", userEntryId: null, generatedEntryId: row.entryId }
    )
    return committed
  })
}

test("validates whole batches, isolates owners and entities, and bounds staged JSON", async () => {
  const storyId = await story()
  const foreignStoryId = await story()
  const own = await lore(storyId)
  const foreign = await lore(foreignStoryId)
  const row = take(storyId, 0)
  const run = await open(storyId, row.entryId)
  const world = run.forModule("world")
  const game = run.forModule("game")

  expect(
    world.stage([set(clock, 4), set(entity(foreign), true)])
  ).toMatchObject({ ok: false, code: "invalid" })
  expect(world.stage([set(clock, -1)])).toMatchObject({
    ok: false,
    code: "invalid",
  })
  expect(game.stage([set(clock, 4)])).toMatchObject({
    ok: false,
    code: "invalid",
  })
  expect(game.stage([set(scratch, NaN)])).toMatchObject({
    ok: false,
    code: "invalid",
  })
  const cyclic: StateValue[] = []
  cyclic.push(cyclic)
  expect(game.stage([set(scratch, cyclic)])).toMatchObject({
    ok: false,
    code: "invalid",
  })
  expect(game.stage([set(scratch, "é".repeat(18_000))])).toMatchObject({
    ok: false,
    code: "invalid",
  })
  expect(world.read()).toEqual([])

  const value = Object.defineProperty({ secret: ["first"] }, "toJSON", {
    value: () => "unexpected",
  })
  expect(
    world.stage([set(clock, 4), set(scratch, value), set(entity(own), true)]).ok
  ).toBe(true)
  value.secret.push("mutated")
  expect(game.stage([set(scratch, "other module")]).ok).toBe(true)
  expect(game.read()).toEqual([
    { address: clock, value: 4 },
    { address: entity(own), value: true },
    { address: scratch, value: "other module" },
  ])
  expect(
    world.stage(Array.from({ length: 61 }, () => set(clock, 5)))
  ).toMatchObject({ ok: false, code: "invalid" })
  const exposed = world.read()
  exposed[0].value = 6
  expect(world.read()).toEqual([
    { address: clock, value: 4 },
    { address: scratch, value: { secret: ["first"] } },
    { address: entity(own), value: true },
  ])
  expect(await read(storyId)).toEqual([])
  await publish(run, row)
  expect(await read(storyId)).toEqual(world.read())
  expect(await read(foreignStoryId)).toEqual([])
})

test("rolls effects and prose back together, then commits once under concurrent replay", async () => {
  const storyId = await story()
  const row = take(storyId, 0)
  const run = await open(storyId, row.entryId)
  expect(run.forModule("world").stage([set(clock, 2)]).ok).toBe(true)
  const abort = new Error("abort publication")
  await expect(
    db.transaction(async (tx) => {
      await insertTake(tx, row)
      expect(
        await run.commit(tx, {
          entryId: row.entryId,
          variantGroupId: row.variantGroupId,
        })
      ).toBe("committed")
      expect(await read(storyId)).toEqual([])
      throw abort
    })
  ).rejects.toBe(abort)
  expect(
    await db
      .select()
      .from(storyEntries)
      .where(eq(storyEntries.storyId, storyId))
  ).toEqual([])
  expect(
    await db
      .select()
      .from(engineStateEffects)
      .where(eq(engineStateEffects.storyId, storyId))
  ).toEqual([])
  expect(run.forModule("world").stage([set(clock, 9)])).toMatchObject({
    ok: false,
    code: "conflict",
  })

  expect(await publish(run, row)).toBe("committed")
  const replay = await open(storyId, row.entryId)
  expect(replay.forModule("world").stage([set(clock, 9)]).ok).toBe(true)
  const anchor = { entryId: row.entryId, variantGroupId: row.variantGroupId }
  expect(
    await Promise.all([
      db.transaction((tx) => run.commit(tx, anchor)),
      db.transaction((tx) => replay.commit(tx, anchor)),
    ])
  ).toEqual(["already-committed", "already-committed"])

  const foreign = take(await story(), 0)
  await db.transaction((tx) => insertTake(tx, foreign))
  const mismatched = await open(storyId)
  await expect(
    db.transaction((tx) =>
      mismatched.commit(tx, {
        entryId: foreign.entryId,
        variantGroupId: foreign.variantGroupId,
      })
    )
  ).rejects.toThrow(EngineStateConflict)
  expect(await read(storyId)).toEqual([{ address: clock, value: 2 }])
})

test("serializes racing publications and rejects effects staged against stale state", async () => {
  const storyId = await story()
  const firstRow = take(storyId, 0)
  const secondRow = take(storyId, 1)
  const reader = await open(storyId)
  expect(reader.forModule("world").read()).toEqual([])
  const [first, second] = await Promise.all([
    open(storyId, firstRow.entryId),
    open(storyId, secondRow.entryId),
  ])
  expect(first.forModule("world").stage([set(clock, 1)]).ok).toBe(true)
  expect(second.forModule("world").stage([set(clock, 2)]).ok).toBe(true)

  const locked = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const firstWrite = db.transaction(async (tx) => {
    try {
      await insertTake(tx, firstRow)
      await first.commit(tx, {
        entryId: firstRow.entryId,
        variantGroupId: firstRow.variantGroupId,
      })
    } finally {
      locked.resolve()
    }
    await entered.promise
  })
  const secondWrite = db.transaction(async (tx) => {
    await locked.promise
    try {
      await insertTake(tx, secondRow)
    } finally {
      entered.resolve()
    }
    return second.commit(tx, {
      entryId: secondRow.entryId,
      variantGroupId: secondRow.variantGroupId,
    })
  })
  const [firstResult, secondResult] = await Promise.allSettled([
    firstWrite,
    secondWrite,
  ])
  expect(firstResult.status).toBe("fulfilled")
  expect(secondResult).toMatchObject({
    status: "rejected",
    reason: new EngineStateConflict("Live state changed during this run."),
  })
  expect(
    await db
      .select({ id: storyEntries.id })
      .from(storyEntries)
      .where(eq(storyEntries.storyId, storyId))
  ).toEqual([{ id: firstRow.entryId }])
  expect(await read(storyId)).toEqual([{ address: clock, value: 1 }])
  await expect(publish(reader, secondRow)).rejects.toThrow(EngineStateConflict)
  const fresh = await open(storyId, secondRow.entryId)
  expect(fresh.forModule("world").stage([set(clock, 2)]).ok).toBe(true)
  expect(await publish(fresh, secondRow)).toBe("committed")
  expect(await read(storyId)).toEqual([{ address: clock, value: 2 }])
})

test("a recreated lore ID cannot inherit stale state or accept an in-flight write", async () => {
  const storyId = await story()
  const keeper = await lore(storyId)
  const row = take(storyId, 0)
  const run = await open(storyId, row.entryId)
  expect(run.forModule("world").stage([set(entity(keeper), true)]).ok).toBe(
    true
  )
  await publish(run, row)
  const next = take(storyId, 1)
  const inFlight = await open(storyId, next.entryId)
  expect(
    inFlight.forModule("world").stage([set(entity(keeper), false)]).ok
  ).toBe(true)

  await db.delete(lorebookEntries).where(eq(lorebookEntries.id, keeper))
  await lore(storyId, { id: keeper })
  expect(await read(storyId)).toEqual([])
  await expect(publish(inFlight, next)).rejects.toThrow(
    "Live state entities changed during this run."
  )
  const copy = await duplicateStory({ id: storyId }, NO_ORIGIN)
  if (!copy.ok) throw new Error(copy.error)
  expect(await read(copy.data.id)).toEqual([])

  await db.delete(storyEntries).where(eq(storyEntries.id, row.entryId))
  expect(
    await db
      .select()
      .from(engineStateEffects)
      .where(eq(engineStateEffects.storyId, storyId))
  ).toEqual([])
  expect(await read(storyId)).toEqual([])
})

test("entity state follows live lore and a retry excludes cards discovered in its slot", async () => {
  const storyId = await story()
  const creator = take(storyId, 0)
  await publish(await open(storyId, creator.entryId), creator)
  const keeper = await lore(storyId, { anchorEntryId: creator.entryId })
  const dialogue = take(storyId, 1)
  const turn = await open(storyId, dialogue.entryId)
  expect(turn.forModule("world").stage([set(entity(keeper), true)]).ok).toBe(
    true
  )
  await publish(turn, dialogue)
  const newCard = await lore(storyId, { anchorEntryId: dialogue.entryId })
  const retry = await open(
    storyId,
    crypto.randomUUID(),
    dialogue.variantGroupId
  )
  expect(
    retry.forModule("world").stage([set(entity(newCard), true)])
  ).toMatchObject({ ok: false, code: "invalid" })
  expect(await read(storyId)).toEqual([
    { address: entity(keeper), value: true },
  ])

  expect(
    (await deleteEntry({ storyId, entryId: creator.entryId }, NO_ORIGIN)).ok
  ).toBe(true)
  expect(await read(storyId)).toEqual([])
  const copy = await duplicateStory({ id: storyId }, NO_ORIGIN)
  if (!copy.ok) throw new Error(copy.error)
  expect(await read(copy.data.id)).toEqual([])
  expect((await undoStoryOp({ storyId }, NO_ORIGIN)).ok).toBe(true)
  expect(await read(storyId)).toEqual([
    { address: entity(keeper), value: true },
  ])
})

test("a continuation prevents a retry from replacing an earlier state baseline", async () => {
  const storyId = await story()
  const first = take(storyId, 0)
  await publish(await open(storyId, first.entryId), first)
  const alternate = take(storyId, 0, first.variantGroupId)
  const retry = await open(storyId, alternate.entryId, first.variantGroupId)
  const next = take(storyId, 1)
  await publish(await open(storyId, next.entryId), next)
  await expect(
    open(storyId, crypto.randomUUID(), first.variantGroupId)
  ).rejects.toThrow("Only the newest live passage can be retried.")
  await expect(publish(retry, alternate, first.entryId)).rejects.toThrow(
    "Only the newest live passage can be retried."
  )
})

test("resolves retries, alternate takes, rewind, undo, story copies, and deletion", async () => {
  const storyId = await story()
  const keeper = await lore(storyId)
  const opening = take(storyId, 0)
  const original = take(storyId, 1)
  const alternate = take(storyId, 1, original.variantGroupId)
  const prefix = await open(storyId, opening.entryId)
  expect(
    prefix.forModule("world").stage([set(clock, 1), set(entity(keeper), true)])
      .ok
  ).toBe(true)
  await publish(prefix, opening)
  const initial = await open(storyId, original.entryId)
  expect(
    initial.forModule("world").stage([set(clock, 2), set(scratch, "original")])
      .ok
  ).toBe(true)
  await publish(initial, original)
  const retry = await open(storyId, alternate.entryId, original.variantGroupId)
  expect(retry.forModule("world").read()).toEqual(
    prefix.forModule("world").read()
  )
  expect(
    retry
      .forModule("world")
      .stage([{ type: "delete", address: clock }, set(scratch, "retry")]).ok
  ).toBe(true)
  await publish(retry, alternate, original.entryId)
  expect(await read(storyId)).toEqual([
    { address: entity(keeper), value: true },
    { address: scratch, value: "retry" },
  ])

  expect((await undoStoryOp({ storyId }, NO_ORIGIN)).ok).toBe(true)
  expect(await read(storyId)).toEqual(initial.forModule("world").read())
  expect((await redoStoryOp({ storyId }, NO_ORIGIN)).ok).toBe(true)
  expect(await read(storyId)).toEqual(retry.forModule("world").read())
  expect(
    (
      await selectVariantByOffset(
        { storyId, entryId: alternate.entryId, offset: -1 },
        NO_ORIGIN
      )
    ).ok
  ).toBe(true)
  expect(await read(storyId)).toEqual(initial.forModule("world").read())
  expect(
    (await rewindToEntry({ storyId, entryId: opening.entryId }, NO_ORIGIN)).ok
  ).toBe(true)
  expect(await read(storyId)).toEqual(prefix.forModule("world").read())
  expect((await undoStoryOp({ storyId }, NO_ORIGIN)).ok).toBe(true)

  const copied = await duplicateStory({ id: storyId }, NO_ORIGIN)
  if (!copied.ok) throw new Error(copied.error)
  const copyId = copied.data.id
  const [card] = await db
    .select({ id: lorebookEntries.id })
    .from(lorebookEntries)
    .where(eq(lorebookEntries.storyId, copyId))
  expect(card.id).not.toBe(keeper)
  expect(await read(copyId)).toEqual([
    { address: clock, value: 2 },
    { address: entity(card.id), value: true },
    { address: scratch, value: "original" },
  ])
  const openingCopy = await duplicateStory(
    { id: storyId, scope: "opening" },
    NO_ORIGIN
  )
  if (!openingCopy.ok) throw new Error(openingCopy.error)
  expect(await read(openingCopy.data.id)).toEqual([])

  expect((await deleteStory({ id: storyId }, NO_ORIGIN)).ok).toBe(true)
  expect(
    await db
      .select()
      .from(engineStateEffects)
      .where(eq(engineStateEffects.storyId, storyId))
  ).toEqual([])
  expect(await read(copyId)).toHaveLength(3)
})

test("a rejected publication rolls the new take and its journal back together", async () => {
  const { persistGeneratedEntry } = await import("@/lib/db/entry-writes")
  const { storyOps } = await import("@/lib/db/schema")
  const storyId = await story()
  const first = await persistGeneratedEntry(storyId, "First take")
  if (!first.ok) throw new Error(first.error)
  const entry = first.data.entry
  const rejected = async (tx: DrizzleTx, anchor: { entryId: string }) => {
    const [inserted] = await tx
      .select()
      .from(storyEntries)
      .where(eq(storyEntries.id, anchor.entryId))
    expect(inserted?.isActive).toBe(true)
    const journal = await tx
      .select()
      .from(storyOps)
      .where(eq(storyOps.storyId, storyId))
    expect(journal).toHaveLength(2)
    throw new EngineStateConflict("Live state changed during this run.")
  }
  for (const variantGroupId of [undefined, entry.variantGroupId]) {
    await expect(
      persistGeneratedEntry(storyId, "Unpublished take", {
        variantGroupId,
        commitEffects: rejected,
      })
    ).rejects.toThrow(EngineStateConflict)
    const entries = await db
      .select()
      .from(storyEntries)
      .where(eq(storyEntries.storyId, storyId))
    expect(entries.map((e) => [e.id, e.isActive])).toEqual([[entry.id, true]])
    expect(
      await db.select().from(storyOps).where(eq(storyOps.storyId, storyId))
    ).toHaveLength(1)
  }
})
