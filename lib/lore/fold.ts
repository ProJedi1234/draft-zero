import { liveEntries, type LiveEntry } from "@/lib/story/liveness"
import type { LorebookEntry } from "@/lib/types"

export type CardRow = LorebookEntry

export interface LoreRevision {
  id: string
  loreEntryId: string
  entryId: string
  name: string
  keys: string[]
  content: string
  createdAt: string
}

export function foldCards(
  rows: readonly CardRow[],
  revisions: readonly LoreRevision[],
  entries: readonly LiveEntry[],
  storyVersion: string
): LorebookEntry[] {
  const positions = new Map(entries.map((entry) => [entry.id, entry.position]))
  const live = new Map(
    liveEntries(entries).map((entry) => [entry.id, entry.position])
  )
  const revised = new Set<string>()
  const newest = new Map<string, { revision: LoreRevision; position: number }>()
  for (const revision of revisions) {
    const { loreEntryId, entryId, createdAt, id } = revision
    revised.add(loreEntryId)
    const position = live.get(entryId)
    if (position === undefined) continue

    const current = newest.get(loreEntryId)
    if (
      !current ||
      (position - current.position ||
        createdAt.localeCompare(current.revision.createdAt) ||
        id.localeCompare(current.revision.id)) > 0
    ) {
      newest.set(loreEntryId, { revision, position })
    }
  }

  const cards: LorebookEntry[] = []
  for (const row of rows) {
    const revision = newest.get(row.id)?.revision
    const anchorId = row.anchorEntryId
    const auto = row.origin === "auto"
    if (auto && !revision && (anchorId == null || !live.has(anchorId))) continue
    if (!auto && !revised.has(row.id)) {
      cards.push(row)
      continue
    }

    cards.push({
      ...row,
      name: revision?.name ?? row.name,
      keys: revision?.keys ?? row.keys,
      content: revision?.content ?? row.content,
      anchorPosition:
        anchorId == null ? null : (positions.get(anchorId) ?? null),
      updatedAt: row.updatedAt > storyVersion ? row.updatedAt : storyVersion,
    })
  }
  return cards.sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
  )
}
