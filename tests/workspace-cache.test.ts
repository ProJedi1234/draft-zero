// tests/workspace-cache.test.ts — The manuscript cache's two load-bearing
// promises: it survives a reload, and it does not grow without bound as a
// library does.

import { beforeEach, describe, expect, test } from "bun:test"

import { InMemoryPersistence } from "@/lib/store/persistence"
import {
  attachWorkspacePersistence,
  cachedStoryIds,
  clearWorkspaceCacheForTests,
  getCachedPayload,
  fetchWorkspacePayload,
  putCachedPayload,
  shouldWaitForWorkspace,
  WORKSPACE_CACHE_LIMIT,
} from "@/lib/story/workspace-cache"
import type { StoryWorkspacePayload } from "@/lib/story/workspace-payload"

function payload(id: string, updatedAt = "2026-08-29T00:00:00.000Z") {
  return {
    story: { id, title: `Story ${id}`, updatedAt, entries: [] },
  } as unknown as StoryWorkspacePayload
}

/** Lets the write-through chain settle; putCachedPayload does not await it. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  clearWorkspaceCacheForTests()
})

describe("workspace cache", () => {
  test("a payload written in one session is there in the next", async () => {
    const disk = new InMemoryPersistence()
    await attachWorkspacePersistence(disk)
    putCachedPayload("mary", payload("mary"))
    await settle()

    // The reload: memory is gone, the same disk is handed back.
    clearWorkspaceCacheForTests()
    expect(getCachedPayload("mary")).toBeUndefined()
    await attachWorkspacePersistence(disk)

    expect(getCachedPayload("mary")?.story.id).toBe("mary")
  })

  test("holds no more than the sidebar's window, dropping the oldest", async () => {
    const disk = new InMemoryPersistence()
    await attachWorkspacePersistence(disk)
    for (let i = 0; i < WORKSPACE_CACHE_LIMIT + 5; i++) {
      putCachedPayload(`story-${i}`, payload(`story-${i}`))
    }
    await settle()

    const held = cachedStoryIds()
    expect(held.length).toBe(WORKSPACE_CACHE_LIMIT)
    expect(held).not.toContain("story-0")
    expect(held).toContain(`story-${WORKSPACE_CACHE_LIMIT + 4}`)

    // And the disk agrees — an evicted manuscript is not left behind to grow
    // the database forever.
    expect((await disk.loadWorkspaces()).length).toBe(WORKSPACE_CACHE_LIMIT)
  })

  test("reading a payload keeps it from being the next one evicted", async () => {
    const disk = new InMemoryPersistence()
    await attachWorkspacePersistence(disk)
    for (let i = 0; i < WORKSPACE_CACHE_LIMIT; i++) {
      putCachedPayload(`story-${i}`, payload(`story-${i}`))
    }
    // story-0 is next out by age; reading it should move it to the back.
    getCachedPayload("story-0")
    putCachedPayload("newcomer", payload("newcomer"))
    await settle()

    const held = cachedStoryIds()
    expect(held).toContain("story-0")
    expect(held).not.toContain("story-1")
  })

  test("a live payload is not overwritten by an older one from disk", async () => {
    const disk = new InMemoryPersistence()
    await disk.putWorkspace({
      id: "mary",
      version: "2026-08-01T00:00:00.000Z",
      savedAt: 1,
      payload: payload("mary", "2026-08-01T00:00:00.000Z"),
    })

    putCachedPayload("mary", payload("mary", "2026-08-29T00:00:00.000Z"))
    await attachWorkspacePersistence(disk)

    expect(getCachedPayload("mary")?.story.updatedAt).toBe(
      "2026-08-29T00:00:00.000Z"
    )
  })
})

test("refreshes during a workspace read share one fresh trailing read", async () => {
  const original = globalThis.fetch
  let reads = 0
  const first = Promise.withResolvers<Response>()
  const response = (version: string) =>
    Response.json({
      ...payload("mary", version),
      lorebookEntries: [],
    })
  globalThis.fetch = (async () =>
    ++reads === 1 ? first.promise : response("new")) as unknown as typeof fetch
  try {
    const initial = fetchWorkspacePayload("mary", "mount")
    expect(fetchWorkspacePayload("mary", "mount")).toBe(initial)
    const refresh = fetchWorkspacePayload("mary", "sync1")
    const latest = fetchWorkspacePayload("mary", "sync2")
    expect(reads).toBe(1)
    first.resolve(response("old"))
    for (const result of await Promise.all([refresh, latest])) {
      expect(result.kind === "ok" && result.payload.story.updatedAt).toBe("new")
    }
    expect(reads).toBe(2)
    expect(getCachedPayload("mary")?.story.updatedAt).toBe("new")
  } finally {
    globalThis.fetch = original
  }
})

test("generation waits for its own slow workspace read without starting another", async () => {
  const original = globalThis.fetch
  const response = Promise.withResolvers<Response>()
  let reads = 0
  globalThis.fetch = (async () => {
    reads++
    return response.promise
  }) as unknown as typeof fetch
  try {
    expect(shouldWaitForWorkspace("mary", 6000, true)).toBe(true)
    expect(shouldWaitForWorkspace("mary", 60_000, true)).toBe(false)
    const pending = fetchWorkspacePayload("mary", "after-run")
    expect(shouldWaitForWorkspace("mary", 6000, false)).toBe(true)
    expect(shouldWaitForWorkspace("other", 6000, false)).toBe(false)
    expect(shouldWaitForWorkspace("mary", 60_000, false)).toBe(false)
    response.resolve(new Response(null, { status: 503 }))
    await pending
    expect(shouldWaitForWorkspace("mary", 12000, false)).toBe(false)
    expect(reads).toBe(1)
  } finally {
    globalThis.fetch = original
  }
})
