// Generation travels over HTTP while passage edits use Next's action queue.
// Keep the manuscript locked until earlier writes finish, even if an
// optimistic removal unmounts the component that started the write.
const pending = new Map<string, number>()
const listeners = new Set<() => void>()

export function subscribeManuscriptWrites(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function manuscriptWritePending(storyId: string) {
  return pending.has(storyId)
}

export async function trackManuscriptWrite<T>(
  storyId: string,
  write: Promise<T>
): Promise<T> {
  pending.set(storyId, (pending.get(storyId) ?? 0) + 1)
  for (const listener of listeners) listener()
  try {
    return await write
  } finally {
    const remaining = pending.get(storyId)! - 1
    if (remaining) pending.set(storyId, remaining)
    else pending.delete(storyId)
    for (const listener of listeners) listener()
  }
}
