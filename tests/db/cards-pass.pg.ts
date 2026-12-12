import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"
import { eq } from "drizzle-orm"

import { closeDb, getDb, migrateOnce, truncateAll } from "./harness"

const { persistGeneratedEntry } = await import("@/lib/db/entry-writes")
const { readCards } = await import("@/lib/db/lore")
const { getAppSettings } = await import("@/lib/db/queries")
const { appSettings, lorePasses, storyEntries } =
  await import("@/lib/db/schema")
const { liveCardsIo, resetCardsBreaker, runCardsStep } =
  await import("@/lib/generation/cards")
const { runPostTurnForStory } = await import("@/lib/generation/post-turn")
const { liveWorldIo } = await import("@/lib/generation/world")
const { NO_ORIGIN } = await import("@/lib/services/context")
const { deleteEntry } = await import("@/lib/services/entries")
const { createStory, updateStoryMeta } = await import("@/lib/services/stories")
const { subscribeBus } = await import("@/lib/sync/bus")

let storyId: string

beforeAll(migrateOnce)
afterAll(closeDb)
beforeEach(async () => {
  await truncateAll()
  resetCardsBreaker()
  const created = await createStory({ title: "Harbor watch" }, NO_ORIGIN)
  if (!created.ok) throw new Error(created.error)
  storyId = created.data.id
  const enabled = await updateStoryMeta(
    {
      id: storyId,
      patch: {
        features: { cards: { enabled: true }, world: { enabled: true } },
      },
    },
    NO_ORIGIN
  )
  if (!enabled.ok) throw new Error(enabled.error)
  await getAppSettings()
  await (
    await getDb()
  )
    .update(appSettings)
    .set({
      cardsModelId: "ollama:cards-test",
      cardsPassagesBetweenUpdates: 2,
    })
    .where(eq(appSettings.id, 1))
})

async function narrate(text: string) {
  const result = await persistGeneratedEntry(storyId, text, {})
  if (!result.ok) throw new Error(result.error)
  return result.data.entry
}

function complete(ops: unknown[]) {
  return {
    text: JSON.stringify({ ops }),
    truncated: false,
    generationId: null,
    usage: null,
  }
}

function create(name: string, passage = 1) {
  return {
    type: "create",
    passage,
    name,
    category: "character",
    keys: [name],
    content: `${name} keeps the harbor watch.`,
  }
}

test("the pass commits its card, marker and version before publishing, and revisions follow the live take", async () => {
  const db = await getDb()
  const first = await narrate("Elena greets you at the harbor.")
  const latest = await narrate("The gate opens.")
  const observed: Promise<Awaited<ReturnType<typeof readCards>>>[] = []
  const unsubscribe = subscribeBus((event) => {
    if (
      event.kind === "entity" &&
      event.entity === "lorebook-entry" &&
      event.storyId === storyId
    )
      observed.push(readCards(db, storyId))
  })
  const cards = {
    ...liveCardsIo,
    complete: async () => complete([create("Elena")]),
  }
  try {
    await runCardsStep(storyId, first.id, cards)
    expect(await db.select().from(lorePasses)).toEqual([])
    await runCardsStep(storyId, latest.id, cards)
    const [published] = await Promise.all(observed)
    const [elena] = published.cards
    expect(elena).toMatchObject({
      name: "Elena",
      origin: "auto",
      npc: true,
      wholeWord: true,
      autoUpdate: true,
      anchorEntryId: first.id,
      anchorPosition: first.position,
      priority: 40,
      updatedAt: published.storyVersion,
    })
    expect(await db.select().from(lorePasses)).toMatchObject([
      { entryId: latest.id },
    ])

    await narrate("You talk to Elena.")
    const revised = await narrate("You follow Elena to the gate.")
    cards.complete = async () =>
      complete([
        {
          type: "update",
          loreEntryId: elena.id,
          passage: 2,
          content: "Elena closes the harbor gate at dusk.",
        },
      ])
    await runCardsStep(storyId, revised.id, cards)
    const updated = await readCards(db, storyId)
    expect(updated.revisions).toMatchObject([
      { entryId: revised.id, name: "Elena", keys: ["Elena"] },
    ])
    expect(updated.cards[0].content).toContain("at dusk")

    const deleted = await deleteEntry(
      { storyId, entryId: revised.id },
      NO_ORIGIN
    )
    expect(deleted.ok).toBe(true)
    const folded = await readCards(db, storyId)
    expect(folded.cards[0].content).toBe(elena.content)
    expect(folded.cards[0].updatedAt > updated.cards[0].updatedAt).toBe(true)
  } finally {
    unsubscribe()
    await Promise.all(observed)
  }
})

test("a prose edit stales the answer, while a new passage does not change its prefix hash", async () => {
  const db = await getDb()
  const first = await narrate("We meet Elena in the harbor.")
  const requests: string[] = []
  const cards: typeof liveCardsIo = {
    ...liveCardsIo,
    async complete(request) {
      requests.push(request.user)
      if (requests.length === 1) {
        await db
          .update(storyEntries)
          .set({ text: "We meet Wren in the harbor." })
          .where(eq(storyEntries.id, first.id))
        return complete([create("Elena")])
      }
      await narrate("We meet Jorah by the keep.")
      return complete([create("Wren")])
    },
  }
  const world = { ...liveWorldIo, getStory: async () => null }
  await runPostTurnForStory(storyId, first.id, { cards, world })
  expect(requests).toHaveLength(2)
  expect(requests[0]).toContain("Elena")
  expect(requests[1]).toContain("Wren")
  expect((await readCards(db, storyId)).cards.map(({ name }) => name)).toEqual([
    "Wren",
  ])
  expect(await db.select().from(lorePasses)).toMatchObject([
    { entryId: first.id },
  ])
})

test("a no-op marker suppresses offered names until its take is replaced", async () => {
  const db = await getDb()
  const introduced = await narrate("We meet Wren by the gate.")
  const calls: string[] = []
  const cards = {
    ...liveCardsIo,
    complete: async ({ user }: Parameters<typeof liveCardsIo.complete>[0]) => {
      calls.push(user)
      return complete([])
    },
  }
  await runCardsStep(storyId, introduced.id, cards)
  await runCardsStep(storyId, introduced.id, cards)
  const next = await narrate("We tell Wren about the gate.")
  await runCardsStep(storyId, next.id, cards)
  expect(calls).toHaveLength(1)
  expect(await db.select().from(lorePasses)).toMatchObject([
    { entryId: introduced.id, candidatesJson: '["Wren"]' },
  ])
  const retry = await persistGeneratedEntry(
    storyId,
    "We see Wren in the harbor.",
    {
      variantGroupId: introduced.variantGroupId,
    }
  )
  if (!retry.ok) throw new Error(retry.error)
  await runCardsStep(storyId, retry.data.entry.id, cards)
  expect(calls).toHaveLength(2)
  expect((await readCards(db, storyId)).cards).toEqual([])
})

test("the first automatic revision advances past the writer's card clock", async () => {
  const db = await getDb()
  const { lorebookEntries } = await import("@/lib/db/schema")
  const ahead = new Date(Date.now() + 60_000).toISOString()
  await db.insert(lorebookEntries).values({
    id: "keeper",
    storyId,
    name: "Mara",
    category: "character",
    content: "Keeper.",
    keysJson: '["Mara"]',
    autoUpdate: true,
    createdAt: ahead,
    updatedAt: ahead,
  })
  await narrate("You visit Mara.")
  const next = await narrate("Mara remembers her charts.")
  await runCardsStep(storyId, next.id, {
    ...liveCardsIo,
    complete: async () =>
      complete([
        {
          type: "update",
          loreEntryId: "keeper",
          content: "Keeper and cartographer.",
        },
      ]),
  })
  const { cards, storyVersion } = await readCards(db, storyId)
  expect(storyVersion > ahead).toBe(true)
  expect(cards[0]).toMatchObject({
    origin: "writer",
    updatedAt: storyVersion,
    content: "Keeper and cartographer.",
  })
})
