import type { NewLorebookEntry } from "@/lib/types"

export type TextPatch = Partial<
  Pick<NewLorebookEntry, "name" | "keys" | "content">
>
type PendingEdits = Partial<Record<keyof TextPatch, TextPatch>>

// A remote undo can unmount the editor before a rejected save returns.
const drafts = new Map<string, PendingEdits>()
const listeners = new Set<() => void>()
const empty: PendingEdits = {}

export function subscribeEdits(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function readEdits(id?: string) {
  return id ? (drafts.get(id) ?? empty) : empty
}

export function canRetryEdits(edits: PendingEdits) {
  return Boolean(edits.content || edits.keys || edits.name?.name?.trim())
}

function publish(id: string, edits: PendingEdits) {
  if (Object.keys(edits).length) drafts.set(id, edits)
  else drafts.delete(id)
  for (const listener of listeners) listener()
}

export function discardEdits(id: string) {
  publish(id, empty)
}

// A rollback and a remote update look identical in the optimistic store.
// Only the acknowledgement for the exact patch can release a field.
export function updateEdits(
  id: string,
  patch: TextPatch,
  state: "pending" | "saved",
  fields = patch
) {
  const next = { ...readEdits(id) }
  for (const field of ["name", "keys", "content"] as const) {
    if (fields[field] === undefined) continue
    if (state === "pending") next[field] = patch
    else if (next[field] === patch) delete next[field]
  }
  publish(id, next)
}
