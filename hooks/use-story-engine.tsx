"use client"

import * as React from "react"

import type { StoryEngine } from "@/lib/services/engine.schema"
import { syncClientId } from "@/lib/sync/client"
import { storyChanges } from "@/lib/sync/story-changes"
import { describeTurn } from "@/lib/story/turn-effects"
import type { ActionResult, LorebookEntry } from "@/lib/types"

interface StoryEngineValue {
  storyId: string
  /** Null until the first read lands. */
  engine: StoryEngine | null
  error: string | null
  setModuleEnabled: (
    moduleId: string,
    enabled: boolean
  ) => Promise<ActionResult<unknown>>
}

const StoryEngineContext = React.createContext<StoryEngineValue | null>(null)

/**
 * One read of the story's engine for the workspace. The manuscript and the
 * Story tab both show it, so it lives above them instead of in either.
 */
export function StoryEngineProvider({
  storyId,
  children,
}: {
  storyId: string
  children: React.ReactNode
}) {
  // Keyed by story, so another story's values never show for a frame.
  const [loaded, setLoaded] = React.useState<{
    storyId: string
    engine: StoryEngine | null
    error: string | null
  } | null>(null)

  React.useEffect(() => {
    let disposed = false
    let controller: AbortController | null = null
    const refresh = async () => {
      controller?.abort()
      const own = (controller = new AbortController())
      try {
        const response = await fetch(`/api/stories/${storyId}/engine`, {
          cache: "no-store",
          signal: own.signal,
        })
        const result: ActionResult<{ engine: StoryEngine }> =
          await response.json()
        if (disposed || own.signal.aborted) return
        setLoaded((previous) =>
          result.ok
            ? { storyId, engine: result.data.engine, error: null }
            : {
                storyId,
                engine: previous?.storyId === storyId ? previous.engine : null,
                error: result.error,
              }
        )
      } catch {
        if (disposed || own.signal.aborted) return
        setLoaded((previous) => ({
          storyId,
          engine: previous?.storyId === storyId ? previous.engine : null,
          error: "Couldn't load the story's modules.",
        }))
      }
    }
    void refresh()
    const unsubscribe = storyChanges.subscribe((changed) => {
      if (changed === null || changed === storyId) void refresh()
    })
    return () => {
      disposed = true
      controller?.abort()
      unsubscribe()
    }
  }, [storyId])

  const setModuleEnabled = React.useCallback(
    async (
      moduleId: string,
      enabled: boolean
    ): Promise<ActionResult<unknown>> => {
      try {
        const response = await fetch(
          `/api/stories/${storyId}/modules/${encodeURIComponent(moduleId)}`,
          {
            method: "PATCH",
            headers: {
              "content-type": "application/json",
              "x-sync-origin": syncClientId,
            },
            body: JSON.stringify({ enabled }),
          }
        )
        const result: ActionResult<unknown> = await response.json()
        if (result.ok) {
          // Show the saved switch now; the refetch may be slow or fail.
          setLoaded((previous) =>
            previous?.storyId === storyId && previous.engine
              ? {
                  ...previous,
                  engine: {
                    ...previous.engine,
                    modules: previous.engine.modules.map((module) =>
                      module.moduleId === moduleId
                        ? // Assume it binds; the refetch brings any real binding issue.
                          { ...module, enabled, bound: enabled }
                        : module
                    ),
                  },
                }
              : previous
          )
          storyChanges.publish(storyId)
        }
        return result
      } catch {
        return { ok: false, error: "Couldn't save your changes." }
      }
    },
    [storyId]
  )

  const current = loaded?.storyId === storyId ? loaded : null
  const value = React.useMemo(
    () => ({
      storyId,
      engine: current?.engine ?? null,
      error: current?.error ?? null,
      setModuleEnabled,
    }),
    [storyId, current, setModuleEnabled]
  )
  return (
    <StoryEngineContext.Provider value={value}>
      {children}
    </StoryEngineContext.Provider>
  )
}

export function useStoryEngine(): StoryEngineValue {
  const value = React.useContext(StoryEngineContext)
  if (!value)
    throw new Error("useStoryEngine needs a StoryEngineProvider above it.")
  return value
}

/** The line each passage shows for what its turn changed, by passage id. */
export function useTurnLines(
  lorebookEntries: LorebookEntry[]
): ReadonlyMap<string, string> {
  const { engine } = useStoryEngine()
  return React.useMemo(() => {
    const names = new Map(lorebookEntries.map((e) => [e.id, e.name]))
    const cards = new Map<string, string[]>()
    for (const entry of lorebookEntries) {
      if (entry.origin !== "auto" || !entry.anchorEntryId) continue
      const made = cards.get(entry.anchorEntryId) ?? []
      cards.set(entry.anchorEntryId, [...made, entry.name])
    }
    const turns = engine?.turns ?? {}
    const lines = new Map<string, string>()
    for (const entryId of new Set([...Object.keys(turns), ...cards.keys()])) {
      const line = describeTurn(
        turns[entryId],
        cards.get(entryId) ?? [],
        (id) => names.get(id)
      )
      if (line) lines.set(entryId, line)
    }
    return lines
  }, [engine, lorebookEntries])
}
