import type { LoreRevisionRow } from "@/lib/db/schema"

export function copyLoreRevisions(
  revisions: readonly LoreRevisionRow[],
  storyId: string,
  entryIds: ReadonlyMap<string, string>,
  loreIds: ReadonlyMap<string, string>
): LoreRevisionRow[] {
  // Preserve the id tie-break when two copied revisions have the same time.
  const batch = crypto.randomUUID()
  return [...revisions]
    .sort((a, b) => a.id.localeCompare(b.id))
    .flatMap((revision, index) => {
      const entryId = entryIds.get(revision.entryId)
      const loreEntryId = loreIds.get(revision.loreEntryId)
      if (entryId === undefined || loreEntryId === undefined) return []
      return [
        {
          ...revision,
          id: `${batch}-${String(index).padStart(8, "0")}`,
          storyId,
          entryId,
          loreEntryId,
        },
      ]
    })
}
