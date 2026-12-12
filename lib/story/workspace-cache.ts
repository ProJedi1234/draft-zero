"use client"

// lib/story/workspace-cache.ts — Opened stories, kept in memory and on disk.
//
// The point of the whole exercise: a story already opened repaints from here
// with no network at all, and the fetch that follows is a correction nobody
// waits for. Backed by IndexedDB so that survives a reload, a relaunch, or iOS
// evicting a backgrounded tab — without it the app is only fast while its tab
// stays alive, which is not what a local-first app feels like.
//
// A stale manuscript painted from disk is fine and is the whole trick: the
// refetch that follows replaces anything the server disagrees with, exactly as
// the story rows already work.

import {
  type PersistedWorkspace,
  type StorePersistence,
} from "@/lib/store/persistence"
import { clientStore } from "@/lib/store/store"
import type { ComposerDraft } from "@/lib/types"
import type { StoryWorkspacePayload } from "@/lib/story/workspace-payload"

/**
 * How many manuscripts are held, in memory and on disk.
 *
 * Matched to the sidebar's own window (components/sidebar/story-list.tsx
 * WINDOW, and STORY_PAGE_SIZE behind it): the stories a reader can reach
 * without asking for more are the stories worth having ready. Story ROWS are
 * not bounded this way — they are a few hundred bytes each and the sidebar
 * searches them in memory — but a manuscript is tens of kilobytes, so a
 * library of hundreds of stories would otherwise grow this without limit.
 */
export const WORKSPACE_CACHE_LIMIT = 20

const cache = new Map<string, StoryWorkspacePayload>()
interface WorkspaceRead {
  revision: string
  request: Promise<FetchOutcome>
  trailing?: Promise<FetchOutcome>
}
const inFlight = new Map<string, WorkspaceRead>()
const listeners = new Set<() => void>()

export type FetchOutcome =
  | { kind: "ok"; payload: StoryWorkspacePayload }
  | { kind: "missing" }
  | { kind: "error"; message: string }

export function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function announce(): void {
  for (const listener of listeners) listener()
}

/** Re-inserted on read so eviction is least-recently-used, not insertion order. */
export function getCachedPayload(
  storyId: string
): StoryWorkspacePayload | undefined {
  const hit = cache.get(storyId)
  if (hit === undefined) return undefined
  cache.delete(storyId)
  cache.set(storyId, hit)
  return hit
}

export function putCachedPayload(
  storyId: string,
  payload: StoryWorkspacePayload
): void {
  cache.delete(storyId)
  cache.set(storyId, payload)
  while (cache.size > WORKSPACE_CACHE_LIMIT) {
    const oldest = cache.keys().next()
    if (oldest.done === true) break
    cache.delete(oldest.value)
  }
  announce()
  void writeThrough(storyId, payload)
}

/**
 * Overwrite just the composer draft on a cached payload, leaving the rest of
 * it alone.
 *
 * This is what makes writing offline survive a reload. The draft's durable
 * home is a server row written on a debounce, and offline that write throws —
 * so without this the text lives only in React state and a relaunch loses it,
 * which would make "you can still write" a promise the app breaks the first
 * time it is tested.
 *
 * A no-op when the story has no cached payload: there is nothing to seed a
 * mount from, so there is nothing for a local draft to ride along on.
 *
 * `updatedAt` is deliberately NOT bumped. It is a server-minted row version
 * that the adoption rules in lib/sync/draft.ts arbitrate against, and a client
 * clock has no business producing a value those comparisons will trust — the
 * store makes the same refusal about merge patches. So this writes the TEXT
 * forward and leaves the VERSION where the server left it: a reload seeds from
 * the local words, while a genuinely newer draft from another device still
 * wins by the rule that already governs two devices in one composer.
 */
export function cacheComposerDraft(
  storyId: string,
  draft: Omit<ComposerDraft, "updatedAt">
): void {
  const payload = cache.get(storyId)
  if (payload === undefined) return
  putCachedPayload(storyId, {
    ...payload,
    composerDraft: {
      ...draft,
      updatedAt: payload.composerDraft?.updatedAt ?? EPOCH_VERSION,
    },
  })
}

/**
 * The version for a draft the server has never seen. Older than any real
 * `updated_at`, so an arriving server row always wins the comparison — which
 * is right: if the server has a draft for a story we have never synced one
 * for, it came from somewhere that did sync.
 */
const EPOCH_VERSION = "1970-01-01T00:00:00.000Z"

// ── disk ────────────────────────────────────────────────────────────────────

let store: StorePersistence | null = null

/**
 * Hands the cache its disk, and paints whatever was already there.
 *
 * Called once from the boot effect. Everything before this point still works —
 * the cache is simply memory-only until the database opens, which is also what
 * happens in a browser that refuses IndexedDB (private mode, blocked site
 * data).
 */
export async function attachWorkspacePersistence(
  persistence: StorePersistence
): Promise<void> {
  store = persistence
  const saved = await persistence.loadWorkspaces()
  // Newest first, so the evicting insert below keeps the freshest if a saved
  // set ever exceeds the limit (a cache written by an older, larger budget).
  saved.sort((a, b) => b.savedAt - a.savedAt)
  for (const entry of saved) {
    if (cache.has(entry.id)) continue // a live fetch already won
    if (cache.size >= WORKSPACE_CACHE_LIMIT) break
    const payload = entry.payload as StoryWorkspacePayload
    cache.set(entry.id, payload)
    // Cache adoption, NOT a complete read: these rows are as old as the disk
    // they came from, and calling that partition live would let a stale set
    // outlive an entry added on another device. The mount's read corrects it.
    //
    // Shape-checked because this is the one place that reads a payload written
    // by a PREVIOUS VERSION of the app — a build that predates lore living in
    // the store wrote no such field, and a throw here would cost the writer the
    // whole disk cache, manuscripts included, on their first launch after an
    // update. The lore read on mount fills it in either way.
    if (Array.isArray(payload.lorebookEntries)) {
      clientStore.adoptLoreCacheRows(
        payload.lorebookEntries.map((row) => ({
          id: row.id,
          version: row.updatedAt,
          row,
        }))
      )
    }
  }
  if (saved.length > 0) announce()
}

async function writeThrough(
  storyId: string,
  payload: StoryWorkspacePayload
): Promise<void> {
  const persistence = store
  if (persistence === null) return
  const entry: PersistedWorkspace = {
    id: storyId,
    version: payload.story.updatedAt,
    savedAt: Date.now(),
    payload,
  }
  await persistence.putWorkspace(entry)
  await persistence.keepWorkspaces([...cache.keys()])
}

export function dropCachedPayload(storyId: string): void {
  if (cache.delete(storyId)) announce()
}

export function clearWorkspaceCacheForTests(): void {
  cache.clear()
  inFlight.clear()
  store = null
}

/**
 * The ids currently held in full, newest-written last.
 *
 * Was a test-only helper. The offline manifest needs the same list to tell a
 * story you can open from one you can only see the title of, and two functions
 * answering that would be two chances to disagree.
 */
export function cachedStoryIds(): string[] {
  return [...cache.keys()]
}

// Match the native request timeout so a stalled read can't lock the composer.
export function shouldWaitForWorkspace(
  storyId: string,
  elapsedMs: number,
  routePending: boolean
): boolean {
  return elapsedMs < 60_000 && (routePending || inFlight.has(storyId))
}

// A sync revision can arrive after the server took its snapshot. Collapse
// that burst into one read that starts after the current request settles.
export function fetchWorkspacePayload(
  storyId: string,
  revision: string
): Promise<FetchOutcome> {
  const existing = inFlight.get(storyId)
  if (existing) {
    if (existing.revision === revision && !existing.trailing)
      return existing.request
    existing.revision = revision
    return (existing.trailing ??= existing.request.then(() =>
      fetchWorkspacePayload(storyId, existing.revision)
    ))
  }

  const request = (async (): Promise<FetchOutcome> => {
    try {
      const issueSeq = clientStore.currentIngestSeq()
      const res = await fetch(
        `/api/story/${encodeURIComponent(storyId)}/workspace`,
        { cache: "no-store" }
      )
      if (res.status === 404) return { kind: "missing" }
      if (!res.ok)
        return { kind: "error", message: `Request failed (${res.status}).` }
      const payload = (await res.json()) as StoryWorkspacePayload
      putCachedPayload(storyId, payload)
      // The payload already carries this story's whole lorebook, read by the
      // same query the lore snapshot would run. Adopting it here is what makes
      // opening the lorebook from the story free: by the time the writer can
      // click, the entries are already in the store.
      clientStore.adoptLorePayload(storyId, payload.lorebookEntries, issueSeq)
      return { kind: "ok", payload }
    } catch {
      // Offline, or the tab was suspended mid-flight. The caller keeps whatever
      // it had painted; this is a correction that did not arrive, not a loss.
      return { kind: "error", message: "Could not reach the server." }
    } finally {
      inFlight.delete(storyId)
    }
  })()

  inFlight.set(storyId, { revision, request })
  return request
}
