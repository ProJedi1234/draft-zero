import { expect, test } from "bun:test"

import { toLorebookEntry } from "@/lib/db/mappers"
import type { LorebookEntryRow } from "@/lib/db/schema"
import { foldCards, type LoreRevision } from "@/lib/lore/fold"

const baseVersion = "2026-09-01T00:00:00.000Z"
const storyVersion = "2026-09-01T00:00:00.010Z"

function row(name: string, overrides: Partial<LorebookEntryRow> = {}) {
  return {
    id: name.toLowerCase(),
    storyId: "story",
    stateIncarnation: crypto.randomUUID(),
    name,
    category: "character",
    keysJson: JSON.stringify([name]),
    content: "The original.",
    npc: false,
    origin: "writer",
    autoUpdate: false,
    wholeWord: false,
    anchorEntryId: null,
    enabled: true,
    alwaysActive: false,
    priority: 50,
    createdAt: baseVersion,
    updatedAt: baseVersion,
    ...overrides,
  } satisfies LorebookEntryRow
}

test("any subset of unrevisioned writer rows folds to its mapped entries in name order", () => {
  const rows = [
    row("Arboretum", { category: "legacy", keysJson: "invalid JSON" }),
    row("Blackthorn", { autoUpdate: true, npc: true, wholeWord: true }),
    row("Cedar", { enabled: false }),
    row("Driftwood", { alwaysActive: true, priority: 30 }),
    row("Evergreen", { updatedAt: storyVersion }),
  ]
  for (let mask = 0; mask < 1 << rows.length; mask++) {
    const selected = rows.filter((_, index) => mask & (1 << index))
    const expected = selected.map(toLorebookEntry)
    expect(foldCards([...expected].reverse(), [], [], storyVersion)).toEqual(
      expected
    )
  }
})

test("the newest live snapshot wins by position, timestamp and id", () => {
  const card = toLorebookEntry(
    row("Vell", {
      origin: "auto",
      anchorEntryId: "opening",
      wholeWord: true,
    })
  )
  const revisions: LoreRevision[] = [
    { id: "early", entryId: "earlier", createdAt: storyVersion },
    { id: "old", entryId: "same-1", createdAt: baseVersion },
    { id: "a", entryId: "same-2", createdAt: storyVersion },
    { id: "b", entryId: "same-3", createdAt: storyVersion },
    { id: "inactive", entryId: "inactive", createdAt: storyVersion },
  ].map((rev) => ({
    ...rev,
    loreEntryId: card.id,
    name: rev.id,
    keys: [rev.id],
    content: rev.id,
  }))
  const entries = [
    { id: "opening", position: 1, isActive: true, deletedAt: storyVersion },
    { id: "earlier", position: 2, isActive: true, deletedAt: null },
    { id: "same-1", position: 3, isActive: true, deletedAt: null },
    { id: "same-2", position: 3, isActive: true, deletedAt: null },
    { id: "same-3", position: 3, isActive: true, deletedAt: null },
    { id: "inactive", position: 4, isActive: false, deletedAt: null },
  ]
  expect(foldCards([card], revisions, entries, storyVersion)).toMatchObject([
    {
      id: card.id,
      name: "b",
      content: "b",
      keys: ["b"],
      wholeWord: true,
      anchorPosition: 1,
    },
  ])
  expect(
    foldCards([card], revisions, entries.slice(0, 1), storyVersion)
  ).toEqual([])
})
