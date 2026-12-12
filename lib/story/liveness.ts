export interface LiveEntry {
  id: string
  position: number
  isActive: boolean
  deletedAt: string | null
}

export function liveEntries<T extends LiveEntry>(entries: readonly T[]): T[] {
  return entries.filter((entry) => entry.isActive && entry.deletedAt === null)
}

export function livePrefix<T extends LiveEntry>(
  entries: readonly T[],
  beforePosition: number
): T[] {
  return liveEntries(entries)
    .filter((entry) => entry.position < beforePosition)
    .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
}
