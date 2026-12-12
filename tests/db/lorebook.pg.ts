import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test"
import { eq } from "drizzle-orm"

import { closeDb, getDb, migrateOnce, truncateAll } from "./harness"

const { NO_ORIGIN } = await import("@/lib/services/context")
const { createLorebookEntry, deleteLorebookEntry, updateLorebookEntry } =
  await import("@/lib/services/lorebook")
const { createStory, duplicateStory, updateStoryMeta } =
  await import("@/lib/services/stories")
const { deleteEntry, loadEntryContext } = await import("@/lib/services/entries")
const { undoStoryOp, redoStoryOp } = await import("@/lib/services/history")
const { persistGeneratedEntry } = await import("@/lib/db/entry-writes")
const { readWorldData } = await import("@/lib/db/world")
const {
  escapeLikeNeedle,
  getStory,
  getLorebookEntry,
  listLorebookEntries,
  searchLorebookContent,
} = await import("@/lib/db/queries")
const {
  lorebookEntries,
  loreDismissals,
  lorePasses,
  loreRevisions,
  stories,
  storyEntries,
} = await import("@/lib/db/schema")
const { startGeneration } = await import("@/lib/services/generation")
const generation = await import("@/lib/generation/live")

let storyId: string
const fixtureTime = "2026-09-23T00:00:00.000Z"

function resultOf<T>(
  result: { ok: true; data: T } | { ok: false; error: string }
): T {
  if (!result.ok) throw new Error(result.error)
  return result.data
}

async function passage(text: string, variantGroupId?: string) {
  return resultOf(
    await persistGeneratedEntry(storyId, text, { variantGroupId })
  ).entry
}

async function autoCard(name: string, anchorEntryId: string, content: string) {
  const id = crypto.randomUUID()
  await (await getDb()).insert(lorebookEntries).values({
    id,
    storyId,
    name,
    anchorEntryId,
    content,
    category: "character",
    keysJson: JSON.stringify([name]),
    origin: "auto",
    autoUpdate: true,
    wholeWord: true,
    alwaysActive: true,
    npc: true,
    createdAt: fixtureTime,
    updatedAt: fixtureTime,
  })
  return id
}

async function revise(
  loreEntryId: string,
  entryId: string,
  name: string,
  content: string
) {
  await (await getDb()).insert(loreRevisions).values({
    id: crypto.randomUUID(),
    storyId,
    loreEntryId,
    entryId,
    name,
    content,
    keysJson: JSON.stringify([name]),
    createdAt: fixtureTime,
  })
}

beforeAll(migrateOnce)
afterAll(closeDb)

beforeEach(async () => {
  await truncateAll()
  const created = await createStory({ title: "Harbour" }, NO_ORIGIN)
  if (!created.ok) throw new Error(created.error)
  storyId = created.data.id
})

describe("createLorebookEntry", () => {
  test("a story that does not exist is not_found, not a thrown FK error", async () => {
    const result = await createLorebookEntry(
      { storyId: crypto.randomUUID(), name: "Gull" },
      NO_ORIGIN
    )
    expect(result).toEqual({
      ok: false,
      code: "not_found",
      error: "Story not found.",
    })
  })

  test("a fractional priority is refused before it reaches the integer column", async () => {
    const created = await createLorebookEntry(
      { storyId, name: "Gull" },
      NO_ORIGIN
    )
    if (!created.ok) throw new Error(created.error)
    const result = await updateLorebookEntry(
      { id: created.data.record.id, patch: { priority: 50.5 } },
      NO_ORIGIN
    )
    expect(result).toMatchObject({ ok: false, code: "invalid" })
  })
})

test("windowed story, lookup, search and undo/redo agree on the folded take", async () => {
  const opening = await passage("Vell steps onto the quay.")
  const id = await autoCard("Vell", opening.id, "An obscure origins token.")
  const db = await getDb()
  await db.insert(storyEntries).values(
    Array.from({ length: 51 }, (_, index) => {
      const id = crypto.randomUUID()
      return {
        id,
        storyId,
        position: index + 1,
        variantGroupId: id,
        source: "user" as const,
        text: "Waiting on the quay. ".repeat(200),
        createdAt: fixtureTime,
      }
    })
  )
  const windowed = await getStory(storyId)
  expect(windowed?.entries.some((entry) => entry.id === opening.id)).toBe(false)
  expect(windowed?.activeLorebookEntryIds).toEqual([id])

  const revised = await passage("Vell is appointed harbourmaster.")
  await revise(id, revised.id, "Captain Vell", "A brass watch, 100% original.")
  const discovered = await autoCard("Gull", revised.id, "A sighting.")

  const current = (await listLorebookEntries(storyId))[0]
  expect(current).toMatchObject({
    id,
    name: "Captain Vell",
    anchorPosition: opening.position,
  })
  expect((await getStory(storyId))?.activeLorebookEntryIds).toContain(
    discovered
  )
  expect(await searchLorebookContent("obscure", storyId)).toEqual([])
  expect(await searchLorebookContent(escapeLikeNeedle("100%"))).toMatchObject([
    { storyId, id, name: "Captain Vell" },
  ])

  resultOf(await undoStoryOp({ storyId }, NO_ORIGIN))
  expect(await getLorebookEntry(discovered)).toBeNull()
  expect((await getStory(storyId))?.activeLorebookEntryIds).toEqual([id])
  expect(await searchLorebookContent("sighting")).toEqual([])
  const rolledBack = await getLorebookEntry(id)
  expect(rolledBack).toMatchObject({
    name: "Vell",
    content: "An obscure origins token.",
  })
  expect(rolledBack!.updatedAt > current.updatedAt).toBe(true)

  resultOf(await redoStoryOp({ storyId }, NO_ORIGIN))
  expect(await getLorebookEntry(discovered)).toMatchObject({ name: "Gull" })
  expect((await getLorebookEntry(id))!.updatedAt > rolledBack!.updatedAt).toBe(
    true
  )
})

test("hidden search candidates cannot fill the result cap", async () => {
  const abandoned = await passage("A dismissed take.")
  resultOf(await deleteEntry({ storyId, entryId: abandoned.id }, NO_ORIGIN))
  const db = await getDb()
  await db.insert(lorebookEntries).values(
    Array.from({ length: 500 }, (_, index) => ({
      id: crypto.randomUUID(),
      storyId,
      name: `Absent card ${index}`,
      content: "A match.",
      category: "concept",
      keysJson: "[]",
      origin: "auto" as const,
      anchorEntryId: abandoned.id,
      createdAt: fixtureTime,
      updatedAt: fixtureTime,
    }))
  )
  const visible = resultOf(
    await createLorebookEntry(
      {
        storyId,
        name: "Visible card",
        content: "A match.",
      },
      NO_ORIGIN
    )
  ).record
  expect(await searchLorebookContent("match", storyId)).toMatchObject([
    { id: visible.id },
  ])
})

test("passage context and retry omit the current slot's cards and revisions", async () => {
  const opening = await passage("Vell reaches the harbour.")
  const id = await autoCard("Vell", opening.id, "A newcomer.")
  const next = await passage("At the docks, Gull greets Vell.")
  const gull = await autoCard("Gull", next.id, "A dockhand.")
  await revise(id, next.id, "Vell", "A local guide.")
  resultOf(
    await updateStoryMeta(
      {
        id: storyId,
        patch: { features: { world: { enabled: true } } },
      },
      NO_ORIGIN
    )
  )

  const db = await getDb()
  expect(
    (await readWorldData(db, storyId, opening.position)).state.npcs.map(
      (npc) => npc.loreEntryId
    )
  ).toEqual([id])
  expect(
    (await readWorldData(db, storyId, next.position)).state.npcs.map(
      (npc) => npc.loreEntryId
    )
  ).toEqual([gull, id])

  const before = resultOf(
    await loadEntryContext({ storyId, entryId: next.id }, NO_ORIGIN)
  )
  expect(before?.context.lore.map(({ content }) => content)).toEqual([
    "A newcomer.",
  ])

  const launch = spyOn(generation, "launchRun").mockReturnValue({
    runId: "retry-fixture",
  })
  try {
    resultOf(
      await startGeneration(
        {
          storyId,
          variantGroupId: next.variantGroupId,
          requestKind: "retry",
        },
        NO_ORIGIN
      )
    )
    const launched = launch.mock.calls[0][0]
    if (!("context" in launched)) throw new Error("Unexpected queued catch-up")
    expect(launched.context.lore.map(({ content }) => content)).toEqual([
      "A newcomer.",
    ])
    expect(launched.context.world?.join("\n")).not.toContain("Gull")
  } finally {
    launch.mockRestore()
  }
})

test("switching updates off preserves visibility and adopting clears every revision", async () => {
  const opening = await passage("Vell steps onto the quay.")
  const id = await autoCard("Vell", opening.id, "A newcomer.")
  const superseded = await passage("Vell offers to help.")
  await revise(id, superseded.id, "Vell", "An unused take.")
  const retained = await passage(
    "Vell reveals a secret.",
    superseded.variantGroupId
  )
  await revise(id, retained.id, "Captain Vell", "A captain.")
  resultOf(await deleteEntry({ storyId, entryId: opening.id }, NO_ORIGIN))

  const stable = resultOf(
    await updateLorebookEntry(
      {
        id,
        patch: { autoUpdate: false, name: "Captain Vell" },
      },
      NO_ORIGIN
    )
  ).record
  expect(stable).toMatchObject({
    origin: "auto",
    anchorEntryId: opening.id,
    autoUpdate: false,
    content: "A captain.",
  })
  const db = await getDb()
  expect(
    await db
      .select()
      .from(loreRevisions)
      .where(eq(loreRevisions.loreEntryId, id))
  ).toMatchObject([{ entryId: retained.id, content: "A captain." }])

  resultOf(
    await updateLorebookEntry({ id, patch: { autoUpdate: true } }, NO_ORIGIN)
  )
  await revise(id, superseded.id, "Vell", "May return on redo.")
  const adopted = resultOf(
    await updateLorebookEntry(
      {
        id,
        patch: { category: "faction" },
      },
      NO_ORIGIN
    )
  ).record
  expect(adopted).toMatchObject({
    origin: "writer",
    anchorEntryId: null,
    autoUpdate: true,
    content: "A captain.",
  })
  expect(adopted.updatedAt > stable.updatedAt).toBe(true)
  expect(
    await db
      .select()
      .from(loreRevisions)
      .where(eq(loreRevisions.loreEntryId, id))
  ).toEqual([])
})

test("deleting a card dismisses all its names and removes hidden take twins", async () => {
  const opening = await passage("Vell is introduced.")
  const first = await passage("Vell takes a stroll.")
  const active = await passage("Gull approaches Vell.", first.variantGroupId)
  const id = await autoCard("Vell", opening.id, "A newcomer.")
  await revise(id, active.id, "Captain Vell", "A captain.")
  const hidden = await autoCard("The sailor", first.id, "A forgotten take.")
  await revise(hidden, first.id, "Captain Vell", "An alias.")
  const unrelated = await autoCard("Gull", first.id, "Unrelated.")

  expect(
    await updateLorebookEntry({ id: hidden, patch: { npc: false } }, NO_ORIGIN)
  ).toMatchObject({ ok: false, code: "not_found" })
  const { version } = resultOf(await deleteLorebookEntry({ id }, NO_ORIGIN))
  const db = await getDb()
  expect(
    await db.select({ id: lorebookEntries.id }).from(lorebookEntries)
  ).toEqual([{ id: unrelated }])
  expect(await db.select().from(loreDismissals)).toMatchObject([
    {
      storyId,
      namesJson: '["Captain Vell","Vell"]',
      keysJson: '["Captain Vell"]',
      createdAt: version,
    },
  ])
  resultOf(await deleteLorebookEntry({ id: unrelated }, NO_ORIGIN))

  const created = resultOf(
    await createLorebookEntry({ storyId, name: "vell" }, NO_ORIGIN)
  )
  expect(created.record).toMatchObject({
    origin: "writer",
    autoUpdate: false,
    wholeWord: false,
  })
  expect(
    await db.select({ names: loreDismissals.namesJson }).from(loreDismissals)
  ).toEqual([{ names: '["Gull"]' }])
})

test("copies remap reachable card history, dismissals and the enable position", async () => {
  const abandoned = await passage("Disregard this passage.")
  const opening = await passage("Vell is introduced.")
  resultOf(await deleteEntry({ storyId, entryId: abandoned.id }, NO_ORIGIN))
  resultOf(
    await updateStoryMeta(
      {
        id: storyId,
        patch: {
          features: { cards: { enabled: true, instructions: "Keep names." } },
        },
      },
      NO_ORIGIN
    )
  )
  const next = await passage("Vell commands a ship.")
  const retained = await autoCard(
    "Vell",
    abandoned.id,
    "No longer the opening."
  )
  await revise(retained, next.id, "Captain Vell", "A captain.")
  const leftBehind = await autoCard("Gull", abandoned.id, "No live anchor.")
  const writer = resultOf(
    await createLorebookEntry(
      {
        storyId,
        name: "Harbour",
        content: "A city.",
        autoUpdate: true,
      },
      NO_ORIGIN
    )
  ).record
  await revise(writer.id, next.id, "Port", "A city with a ship.")
  const dismissal = resultOf(
    await createLorebookEntry({ storyId, name: "Old Dock" }, NO_ORIGIN)
  ).record
  resultOf(await deleteLorebookEntry({ id: dismissal.id }, NO_ORIGIN))
  resultOf(
    await updateStoryMeta(
      {
        id: storyId,
        patch: { features: { cards: { instructions: "Keep places." } } },
      },
      NO_ORIGIN
    )
  )

  const db = await getDb()
  const original = await db.query.stories.findFirst({
    where: eq(stories.id, storyId),
  })
  expect(original?.cardsSincePosition).toBe(opening.position)
  await db.insert(lorePasses).values({
    storyId,
    id: crypto.randomUUID(),
    entryId: next.id,
    candidatesJson: '["Vell"]',
    createdAt: fixtureTime,
  })

  const full = resultOf(await duplicateStory({ id: storyId }, NO_ORIGIN))
  const fullCards = await listLorebookEntries(full.id)
  expect(fullCards).toMatchObject([
    { name: "Captain Vell", origin: "auto", anchorEntryId: null },
    { name: "Port", origin: "writer", autoUpdate: true },
  ])
  expect(fullCards.map(({ id }) => id)).not.toContain(leftBehind)
  const fullRow = await db.query.stories.findFirst({
    where: eq(stories.id, full.id),
  })
  expect(fullRow?.cardsSincePosition).toBe(0)
  const [marker] = await db
    .select()
    .from(lorePasses)
    .where(eq(lorePasses.storyId, full.id))
  expect(marker.entryId).not.toBe(next.id)
  expect(
    await db
      .select()
      .from(loreDismissals)
      .where(eq(loreDismissals.storyId, full.id))
  ).toMatchObject([{ namesJson: '["Old Dock"]' }])

  const firstOnly = resultOf(
    await duplicateStory({ id: storyId, scope: "opening" }, NO_ORIGIN)
  )
  expect(await listLorebookEntries(firstOnly.id)).toMatchObject([
    { name: "Harbour", content: "A city.", autoUpdate: true },
  ])
  expect(
    await db
      .select()
      .from(lorePasses)
      .where(eq(lorePasses.storyId, firstOnly.id))
  ).toEqual([])
})
