// lib/services/stories.test.ts — the stories service against a scripted
// drizzle chain, the doubled read module and the real sync bus. No live DB.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"

import { installQueryMocks, stubQueries } from "@/lib/mcp/tools/test-queries"
import {
  storyCreatedOutput,
  storyPageOutput,
  storyWriteOutput,
} from "@/lib/services/stories.schema"
import { captureBus, installFakeDb } from "@/lib/services/test-support"

installQueryMocks()
const db = installFakeDb()
const stories = await import("@/lib/services/stories")

const STORY = "11111111-1111-4111-8111-111111111111"
const COPY = "33333333-3333-4333-8333-333333333333"
const CTX = { origin: "device-a" }
const UPDATED_AT = "2026-09-23T00:00:01.000Z"

function row(overrides: Record<string, unknown> = {}) {
  return {
    featuresJson: null,
    id: STORY,
    title: "The Long Road",
    description: "",
    genre: "",
    memory: "",
    authorsNote: "",
    systemPrompt: null,
    profileId: "profile-1",
    modelId: "model-x",
    thinking: "off",
    providerTag: null,
    temperature: 1,
    topP: 1,
    contextWindow: 8192,
    frequencyPenalty: 0,
    presencePenalty: 0,
    tintHue: null,
    tintStrength: 1,
    tintAuto: true,
    undoCursor: 4,
    createdAt: "2026-09-23T00:00:00.000Z",
    updatedAt: UPDATED_AT,
    ...overrides,
  }
}

/** What recordFor projects from row() with the word count below. */
function record(overrides: Record<string, unknown> = {}) {
  const base = row(overrides)
  return {
    features: {},
    id: base.id,
    title: base.title,
    description: base.description,
    genre: base.genre,
    createdAt: base.createdAt,
    updatedAt: base.updatedAt,
    wordCount: 42,
    tintHue: base.tintHue,
    tintStrength: base.tintStrength,
    tintAuto: base.tintAuto,
  }
}

const listStoryRecords = mock(async (options: { storyId?: string }) => [
  {
    id: options.storyId,
    version: UPDATED_AT,
    row: record({ id: options.storyId }),
  },
])
const listStories = mock(async (_options: unknown) => ({
  stories: [],
  hasMore: false,
}))

/** A statement that rejects the way pg reports a primary-key collision. */
function uniqueViolation() {
  const error = Object.assign(new Error("duplicate key"), {
    cause: { code: "23505" },
  })
  return {
    then: (_resolve: unknown, reject: (e: unknown) => void) => reject(error),
  }
}

function upsertEvents(id: string, changeScope: string | null) {
  return [
    expect.objectContaining({
      kind: "entity",
      op: "upsert",
      entity: "story",
      id,
      storyId: id,
      version: UPDATED_AT,
      origin: "device-a",
    }),
    { kind: "change", storyId: changeScope, covered: true },
  ]
}

let bus: Awaited<ReturnType<typeof captureBus>>

beforeEach(async () => {
  stubQueries({
    getAppSettings: async () => ({ defaultProfileId: "profile-1" }),
    listStoryRecords,
    listStories,
  })
  listStoryRecords.mockClear()
  listStories.mockClear()
  db.reset()
  bus = await captureBus()
})

afterEach(() => bus.stop())

describe("loadStoryPage", () => {
  test("reads one page, publishing nothing", async () => {
    listStories.mockImplementationOnce(async () => ({
      stories: [],
      hasMore: true,
    }))
    const result = await stories.loadStoryPage({ offset: 20, query: "road" })
    expect(result.ok && storyPageOutput.parse(result.data).hasMore).toBe(true)
    // The query double replaces STORY_PAGE_SIZE too, so `limit` is not pinned.
    expect(listStories.mock.calls[0]?.[0]).toMatchObject({
      offset: 20,
      query: "road",
    })
    expect(bus.events).toEqual([])
  })

  test("a negative or fractional offset is invalid", async () => {
    for (const offset of [-1, 1.5, Number.NaN]) {
      const result = await stories.loadStoryPage({ offset })
      expect(result).toEqual({
        ok: false,
        code: "invalid",
        error: "Invalid offset.",
      })
    }
    expect(listStories).not.toHaveBeenCalled()
  })
})

describe("createStory", () => {
  test("inserts defaults under the default profile and publishes library-wide", async () => {
    db.next([row({ title: "Untitled Story" })])
    const result = await stories.createStory({ id: STORY, title: "  " }, CTX)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(storyCreatedOutput.parse(result.data).id).toBe(STORY)
    expect(result.data.record.wordCount).toBe(42)
    expect(db.argsOf(0, "values")?.[0]).toMatchObject({
      id: STORY,
      title: "Untitled Story",
      systemPrompt: null,
      profileId: "profile-1",
      providerTag: null,
    })
    expect(db.revalidated).toEqual(["/"])
    // Null scope: devices on no story must hear a new one arrive.
    expect(bus.events).toEqual(upsertEvents(STORY, null))
  })

  test("a retried id confirms the row the first attempt wrote, silently", async () => {
    db.next(uniqueViolation())
    const result = await stories.createStory({ id: STORY }, CTX)
    expect(result).toEqual({
      ok: true,
      data: { id: STORY, record: record() },
    })
    expect(bus.events).toEqual([])
    expect(db.revalidated).toEqual([])
  })

  test("a collision on a server-minted id is rethrown", async () => {
    db.next(uniqueViolation())
    await expect(stories.createStory({}, CTX)).rejects.toThrow("duplicate key")
  })

  test("an empty insert result fails", async () => {
    db.next([])
    const result = await stories.createStory({}, CTX)
    expect(result).toEqual({
      ok: false,
      code: "failed",
      error: "Story could not be created.",
    })
    expect(bus.events).toEqual([])
  })

  test("a malformed client id is refused before any read", async () => {
    const result = await stories.createStory({ id: "no/slashes" }, CTX)
    expect(result).toEqual({
      ok: false,
      code: "invalid",
      error: "Invalid story id.",
    })
    expect(db.statements).toEqual([])
  })
})

describe("updateStoryMeta", () => {
  test("writes only the given fields, trimmed title, blank prompt as null", async () => {
    db.next([row({ title: "New" })])
    const result = await stories.updateStoryMeta(
      {
        id: STORY,
        patch: { title: "  New  ", systemPrompt: "   ", summarize: false },
      },
      CTX
    )
    expect(result.ok && storyWriteOutput.parse(result.data).record.title).toBe(
      "New"
    )
    const set = db.argsOf(0, "set")?.[0] as Record<string, unknown>
    expect(Object.keys(set).sort()).toEqual([
      "summarize",
      "systemPrompt",
      "title",
      "updatedAt",
    ])
    expect(set).toMatchObject({
      title: "New",
      systemPrompt: null,
      summarize: false,
    })
    expect(bus.events).toEqual(upsertEvents(STORY, STORY))
  })

  test("a non-blank system prompt is stored as given, untrimmed", async () => {
    db.next([row()])
    await stories.updateStoryMeta(
      { id: STORY, patch: { systemPrompt: " Be terse. " } },
      CTX
    )
    expect(db.argsOf(0, "set")?.[0]).toMatchObject({
      systemPrompt: " Be terse. ",
    })
  })

  test("a blank title is refused before the write", async () => {
    const result = await stories.updateStoryMeta(
      { id: STORY, patch: { title: "   " } },
      CTX
    )
    expect(result).toEqual({
      ok: false,
      code: "invalid",
      error: "Title can't be empty.",
    })
    expect(db.statements).toEqual([])
  })

  test("a missing story is not_found and publishes nothing", async () => {
    db.next([])
    const result = await stories.updateStoryMeta(
      { id: STORY, patch: { genre: "noir" } },
      CTX
    )
    expect(result).toEqual({
      ok: false,
      code: "not_found",
      error: "Story not found.",
    })
    expect(bus.events).toEqual([])
    expect(db.revalidated).toEqual([])
  })
})

describe("updateStoryTint", () => {
  test("wraps the hue, clamps the strength and sets the flag", async () => {
    db.next([row()])
    db.next([row({ tintHue: 40 })])
    const result = await stories.updateStoryTint(
      { id: STORY, patch: { hue: 400.4, strength: 3, auto: false } },
      CTX
    )
    expect(result.ok).toBe(true)
    expect(db.argsOf(1, "set")?.[0]).toMatchObject({
      tintHue: 40,
      tintStrength: 1,
      tintAuto: false,
    })
    expect(bus.events).toEqual(upsertEvents(STORY, STORY))
  })

  test("a null or non-finite hue clears; omitted strength and auto stay put", async () => {
    for (const hue of [null, Number.NaN]) {
      db.reset()
      db.next([row()])
      db.next([row()])
      await stories.updateStoryTint({ id: STORY, patch: { hue } }, CTX)
      const set = db.argsOf(1, "set")?.[0] as Record<string, unknown>
      expect(set.tintHue).toBeNull()
      expect(Object.keys(set).sort()).toEqual(["tintHue", "updatedAt"])
    }
  })

  test("a hue that is not a number is invalid", async () => {
    const result = await stories.updateStoryTint(
      { id: STORY, patch: { hue: "red" as never } },
      CTX
    )
    expect(result).toEqual({
      ok: false,
      code: "invalid",
      error: "Invalid tint hue.",
    })
    expect(db.statements).toEqual([])
  })

  test("a missing story is not_found", async () => {
    db.next([])
    const result = await stories.updateStoryTint(
      { id: STORY, patch: { hue: 10 } },
      CTX
    )
    expect(result.ok || result.code).toBe("not_found")
    expect(bus.events).toEqual([])
  })
})

describe("setStoryTintAuto", () => {
  test("writes only the flag and the version", async () => {
    db.next([row()])
    db.next([row({ tintAuto: false })])
    const result = await stories.setStoryTintAuto(
      { id: STORY, auto: false },
      CTX
    )
    expect(result.ok && result.data.record.tintAuto).toBe(false)
    const set = db.argsOf(1, "set")?.[0] as Record<string, unknown>
    expect(Object.keys(set).sort()).toEqual(["tintAuto", "updatedAt"])
    expect(bus.events).toEqual(upsertEvents(STORY, STORY))
  })

  test("a non-boolean is invalid", async () => {
    const result = await stories.setStoryTintAuto(
      { id: STORY, auto: "yes" as never },
      CTX
    )
    expect(result.ok || result.code).toBe("invalid")
    expect(db.statements).toEqual([])
  })

  test("a missing story is not_found", async () => {
    db.next([])
    const result = await stories.setStoryTintAuto(
      { id: STORY, auto: true },
      CTX
    )
    expect(result.ok || result.code).toBe("not_found")
  })
})

describe("duplicateStory", () => {
  function noCardHistory() {
    db.next([])
    db.next([])
    db.next([])
  }

  const entry = {
    id: "e1",
    storyId: STORY,
    position: 3,
    variantGroupId: "g1",
    variantIndex: 2,
    isActive: true,
    source: "user",
    text: "I open the door.",
    actionKind: "do",
    inputText: "open the door",
  }
  const lore = { id: "l1", storyId: STORY, name: "Vell", npc: true }
  const memory = { id: "m1", text: "He opened the door.", importance: 3 }
  const worldPatch = {
    id: "p1",
    storyId: STORY,
    entryId: "e1",
    source: "world",
    opsJson: JSON.stringify([
      { type: "advance-clock", minutes: 5 },
      { type: "add-memory", loreEntryId: "l1", memory },
    ]),
    createdAt: "2026-10-01T00:00:00.000Z",
  }

  test("copies the live manuscript, features, NPC flags and world under the copy id", async () => {
    const featuresJson = JSON.stringify({
      world: { enabled: true, pacing: "Slow." },
    })
    db.next([row({ featuresJson })])
    db.next([entry])
    db.next([lore])
    noCardHistory()
    db.next([worldPatch, { ...worldPatch, id: "p2", entryId: "gone" }])
    db.next([row({ id: COPY, title: "The Long Road (copy)" })])
    db.next([])
    db.next([])
    db.next([])
    db.next([])

    const result = await stories.duplicateStory(
      { id: STORY, copyId: COPY },
      CTX
    )
    expect(result.ok && result.data.id).toBe(COPY)
    expect(db.statements.map((s) => s.root)).toEqual([
      "select",
      "select",
      "select",
      "select",
      "select",
      "select",
      "select",
      "insert",
      "insert",
      "insert",
      "insert",
      "select",
      "insert",
    ])
    expect(db.argsOf(7, "values")?.[0]).toMatchObject({
      id: COPY,
      title: "The Long Road (copy)",
      featuresJson,
      undoCursor: 0,
    })
    const [copied] = db.argsOf(8, "values")?.[0] as Record<string, unknown>[]
    expect(copied).toMatchObject({
      storyId: COPY,
      position: 0,
      variantIndex: 0,
      isActive: true,
      actionKind: "do",
      inputText: "open the door",
    })
    expect(copied.variantGroupId).toBe(copied.id)
    const [copiedLore] = db.argsOf(9, "values")?.[0] as Record<
      string,
      unknown
    >[]
    expect(copiedLore).toMatchObject({ storyId: COPY, name: "Vell", npc: true })
    expect(copiedLore.id).not.toBe("l1")
    const patches = db.argsOf(10, "values")?.[0] as Record<string, unknown>[]
    expect(patches).toHaveLength(1)
    expect(patches[0]).toMatchObject({
      storyId: COPY,
      entryId: copied.id,
      source: "world",
      createdAt: worldPatch.createdAt,
    })
    expect(JSON.parse(patches[0].opsJson as string)).toEqual([
      { type: "advance-clock", minutes: 5 },
      { type: "add-memory", loreEntryId: copiedLore.id, memory },
    ])
    expect(bus.events).toEqual(upsertEvents(COPY, null))
  })

  test("the opening scope reads only the first live passage and no world", async () => {
    db.next([row()])
    db.next([entry])
    db.next([lore])
    noCardHistory()
    db.next([row({ id: COPY })])
    db.next([])
    db.next([])
    await stories.duplicateStory(
      { id: STORY, copyId: COPY, scope: "opening" },
      CTX
    )
    expect(db.argsOf(1, "limit")).toEqual([1])
    expect(db.statements.map((s) => s.root)).toEqual([
      "select",
      "select",
      "select",
      "select",
      "select",
      "select",
      "insert",
      "insert",
      "insert",
      "insert",
    ])
  })

  test("the full scope is the default and reads every live passage", async () => {
    db.next([row()])
    noCardHistory()
    db.next([])
    db.next([])
    db.next([])
    db.next([row({ id: COPY })])
    await stories.duplicateStory({ id: STORY, copyId: COPY }, CTX)
    expect(db.argsOf(1, "limit")).toBeUndefined()
  })

  test("an unknown scope is refused before the source is read", async () => {
    const result = await stories.duplicateStory(
      { id: STORY, scope: "chapter" as "full" },
      CTX
    )
    expect(result.ok).toBe(false)
    expect(db.statements).toEqual([])
  })

  test("a given title names the copy, trimmed", async () => {
    db.next([row()])
    noCardHistory()
    db.next([])
    db.next([])
    db.next([])
    db.next([row({ id: COPY, title: "Road Not Taken" })])
    await stories.duplicateStory(
      { id: STORY, copyId: COPY, title: "  Road Not Taken " },
      CTX
    )
    expect(db.argsOf(7, "values")?.[0]).toMatchObject({
      title: "Road Not Taken",
    })
  })

  test("a blank title is refused before the source is read", async () => {
    const result = await stories.duplicateStory(
      { id: STORY, title: "   " },
      CTX
    )
    expect(result).toEqual({
      ok: false,
      code: "invalid",
      error: "Title can't be empty.",
    })
    expect(db.statements).toEqual([])
  })

  test("a full copy of an empty story skips passage state", async () => {
    db.next([row()])
    noCardHistory()
    db.next([])
    db.next([])
    db.next([])
    db.next([row({ id: COPY })])
    await stories.duplicateStory({ id: STORY, copyId: COPY }, CTX)
    expect(db.statements.map((s) => s.root)).toEqual([
      "select",
      "select",
      "select",
      "select",
      "select",
      "select",
      "select",
      "insert",
      "insert",
    ])
  })

  test("a retried copy id confirms the first attempt, silently", async () => {
    db.next([row()])
    noCardHistory()
    db.next([])
    db.next([])
    db.next([])
    db.next(uniqueViolation())
    const result = await stories.duplicateStory(
      { id: STORY, copyId: COPY },
      CTX
    )
    expect(result).toEqual({
      ok: true,
      data: { id: COPY, record: record({ id: COPY }) },
    })
    expect(bus.events).toEqual([])
  })

  test("a malformed copy id is refused before the source is read", async () => {
    const result = await stories.duplicateStory(
      { id: STORY, copyId: "bad id" },
      CTX
    )
    expect(result).toEqual({
      ok: false,
      code: "invalid",
      error: "Invalid story id.",
    })
    expect(db.statements).toEqual([])
  })

  test("a missing source is not_found", async () => {
    db.next([])
    const result = await stories.duplicateStory({ id: STORY }, CTX)
    expect(result).toEqual({
      ok: false,
      code: "not_found",
      error: "Story not found.",
    })
    expect(db.statements).toHaveLength(1)
  })

  test("an empty copy insert fails", async () => {
    db.next([row()])
    noCardHistory()
    db.next([])
    db.next([])
    db.next([])
    db.next([])
    const result = await stories.duplicateStory({ id: STORY }, CTX)
    expect(result).toEqual({
      ok: false,
      code: "failed",
      error: "Story could not be copied.",
    })
  })
})

describe("deleteStory", () => {
  test("deletes and publishes a null-scoped removal", async () => {
    db.next([{ id: STORY }])
    const result = await stories.deleteStory({ id: STORY }, CTX)
    expect(result).toEqual({ ok: true, data: null })
    expect(db.revalidated).toEqual(["/"])
    expect(bus.events).toEqual([
      expect.objectContaining({
        kind: "entity",
        op: "delete",
        entity: "story",
        id: STORY,
        storyId: STORY,
        version: expect.any(String),
        origin: "device-a",
      }),
      { kind: "change", storyId: null, covered: true },
    ])
  })

  test("a story already gone succeeds without publishing", async () => {
    db.next([])
    const result = await stories.deleteStory({ id: STORY }, CTX)
    expect(result).toEqual({ ok: true, data: null })
    expect(bus.events).toEqual([])
  })

  test("a non-string id is invalid", async () => {
    const result = await stories.deleteStory({ id: 7 as never }, CTX)
    expect(result).toEqual({
      ok: false,
      code: "invalid",
      error: "Invalid story id.",
    })
  })
})

describe("updateGenerationSettings", () => {
  test("writes the given fields, clamps the lore budget", async () => {
    db.next([row()])
    const result = await stories.updateGenerationSettings(
      {
        id: STORY,
        patch: {
          providerTag: null,
          zdr: true,
          contextWindow: 8192,
          loreBudget: 99,
          thinking: "high",
        },
      },
      CTX
    )
    expect(result).toEqual({ ok: true, data: null })
    expect(db.argsOf(0, "set")?.[0]).toMatchObject({
      providerTag: null,
      zdr: true,
      contextWindow: 8192,
      loreBudget: 50,
      thinking: "high",
    })
    expect(bus.events).toEqual(upsertEvents(STORY, STORY))
  })

  test("a context window off the ladder is refused", async () => {
    const result = await stories.updateGenerationSettings(
      { id: STORY, patch: { contextWindow: 1000 } },
      CTX
    )
    expect(result).toEqual({
      ok: false,
      code: "invalid",
      error: "Unsupported context window.",
    })
    expect(db.statements).toEqual([])
  })

  test("a missing story is not_found", async () => {
    db.next([])
    const result = await stories.updateGenerationSettings(
      { id: STORY, patch: { temperature: 1 } },
      CTX
    )
    expect(result.ok || result.code).toBe("not_found")
    expect(bus.events).toEqual([])
  })
})

describe("customizeGenerationSettings", () => {
  const BASELINE = {
    defaults: {
      temperature: 0.8,
      topP: 0.95,
      contextWindow: 8192,
      loreBudget: 25,
      frequencyPenalty: 0,
      presencePenalty: 0,
    },
    requireZdr: false,
  }
  const PROFILE_ROW = {
    id: "profile-1",
    name: "Noir",
    sortOrder: 0,
    modelId: "vendor/profile-model",
    thinking: "medium",
    providerTag: null,
    zdr: false,
    temperature: 1.2,
    topP: null,
    contextWindow: 16384,
    loreBudget: null,
    frequencyPenalty: null,
    presencePenalty: null,
  }

  beforeEach(() => {
    stubQueries({
      getAppSettings: async () => ({ defaultProfileId: "profile-1" }),
      getGenerationBaseline: async () => BASELINE,
      listStoryRecords,
      listStories,
    })
  })

  test("a follower is detached at its profile's resolved settings, then patched", async () => {
    db.next([{ profileId: "profile-1" }])
    db.next([PROFILE_ROW])
    db.next([{ id: STORY }])
    const result = await stories.customizeGenerationSettings(
      { id: STORY, patch: { modelId: "vendor/new-model", loreBudget: 99 } },
      CTX
    )

    expect(result).toEqual({ ok: true, data: null })
    expect(db.statements.map((s) => s.root)).toEqual([
      "select",
      "select",
      "update",
    ])
    // The profile's own values, its inherited sliders as the baseline holds
    // them, and the patch on top.
    expect(db.argsOf(2, "set")?.[0]).toMatchObject({
      profileId: null,
      modelId: "vendor/new-model",
      thinking: "medium",
      temperature: 1.2,
      topP: 0.95,
      contextWindow: 16384,
      loreBudget: 50,
    })
    expect(bus.events).toEqual([{ kind: "change", storyId: null }])
  })

  test("a Custom story only takes the patch", async () => {
    db.next([{ profileId: null }])
    db.next([row({ profileId: null })])
    const result = await stories.customizeGenerationSettings(
      { id: STORY, patch: { modelId: "vendor/new-model" } },
      CTX
    )

    expect(result).toEqual({ ok: true, data: null })
    expect(db.statements.map((s) => s.root)).toEqual(["select", "update"])
    const { updatedAt: _version, ...set } = db.argsOf(1, "set")?.[0] as Record<
      string,
      unknown
    >
    expect(set).toEqual({ modelId: "vendor/new-model" })
    expect(bus.events).toEqual(upsertEvents(STORY, STORY))
  })

  test("a profile deleted mid-call leaves the patch on the frozen columns", async () => {
    db.next([{ profileId: "profile-1" }])
    db.next([])
    db.next([{ id: STORY }])
    await stories.customizeGenerationSettings(
      { id: STORY, patch: { temperature: 0.5 } },
      CTX
    )

    const { updatedAt: _version, ...set } = db.argsOf(2, "set")?.[0] as Record<
      string,
      unknown
    >
    expect(set).toEqual({ profileId: null, temperature: 0.5 })
  })

  test("a missing story is not_found and writes nothing", async () => {
    db.next([])
    const result = await stories.customizeGenerationSettings(
      { id: STORY, patch: { temperature: 1 } },
      CTX
    )
    expect(result.ok || result.code).toBe("not_found")
    expect(db.statements.map((s) => s.root)).toEqual(["select"])
    expect(bus.events).toEqual([])
  })

  test("a context window off the ladder is refused before any read", async () => {
    const result = await stories.customizeGenerationSettings(
      { id: STORY, patch: { contextWindow: 1000 } },
      CTX
    )
    expect(result).toEqual({
      ok: false,
      code: "invalid",
      error: "Unsupported context window.",
    })
    expect(db.statements).toEqual([])
  })
})

describe("setStoryImageModel", () => {
  test("writes the model, or null to follow the default", async () => {
    for (const imageModelId of ["img-model", null]) {
      db.reset()
      bus.events.length = 0
      db.next([row()])
      const result = await stories.setStoryImageModel(
        { id: STORY, imageModelId },
        CTX
      )
      expect(result).toEqual({ ok: true, data: null })
      expect(db.argsOf(0, "set")?.[0]).toMatchObject({ imageModelId })
      expect(bus.events).toEqual(upsertEvents(STORY, STORY))
    }
  })

  test("an omitted model is invalid rather than a silent no-op", async () => {
    const result = await stories.setStoryImageModel({ id: STORY } as never, CTX)
    expect(result).toEqual({
      ok: false,
      code: "invalid",
      error: "Invalid image model.",
    })
  })

  test("a missing story is not_found", async () => {
    db.next([])
    const result = await stories.setStoryImageModel(
      { id: STORY, imageModelId: null },
      CTX
    )
    expect(result.ok || result.code).toBe("not_found")
  })
})

test("story features persist as JSON, return in the record and ride the sync bus", async () => {
  const current = {
    world: { enabled: true, pacing: "" },
    cards: { enabled: true, instructions: "Track locations." },
    engine: { enabled: true, agentModelId: "author/agent" },
  }
  const features = {
    ...current,
    world: { ...current.world, pacing: "Travel takes days." },
  }
  db.next([row({ featuresJson: JSON.stringify(current) })])
  db.next([row({ featuresJson: JSON.stringify(features) })])
  const result = await stories.updateStoryMeta(
    {
      id: STORY,
      patch: { features: { world: { pacing: "Travel takes days." } } },
    },
    CTX
  )
  expect(result.ok && result.data.record.features).toEqual(features)
  expect(db.argsOf(0, "for")).toEqual(["update"])
  expect(db.argsOf(1, "set")?.[0]).toMatchObject({
    featuresJson: JSON.stringify(features),
  })
  expect(bus.events[0]).toMatchObject({ data: { features } })
})

test.each([
  [null, { enabled: true }, { enabled: true, agentModelId: null }],
  [
    { enabled: true, agentModelId: "author/agent" },
    { enabled: false, agentModelId: undefined },
    { enabled: false, agentModelId: "author/agent" },
  ],
  [
    { enabled: true, agentModelId: "author/agent" },
    { agentModelId: null },
    { enabled: true, agentModelId: null },
  ],
] as const)(
  "merges engine config %j with %j",
  async (current, engine, expected) => {
    const features = { engine: expected }
    db.next([
      row({ featuresJson: current && JSON.stringify({ engine: current }) }),
    ])
    const disabling = current?.enabled && !expected.enabled
    if (disabling) db.next([])
    db.next([row({ featuresJson: JSON.stringify(features) })])

    const result = await stories.updateStoryMeta(
      { id: STORY, patch: { features: { engine } } },
      CTX
    )

    expect(result.ok && result.data.record.features).toEqual(features)
    const set = db.argsOf(disabling ? 2 : 1, "set")?.[0] as {
      featuresJson: string
    }
    expect(JSON.parse(set.featuresJson)).toEqual(
      disabling
        ? { ...features, internalTintEpoch: expect.any(String) }
        : features
    )
    expect(set).toMatchObject({
      updatedAt: expect.anything(),
    })
  }
)

test("rejects a blank agent model before writing", async () => {
  const result = await stories.updateStoryMeta(
    { id: STORY, patch: { features: { engine: { agentModelId: " " } } } },
    CTX
  )

  expect(result).toEqual({
    ok: false,
    code: "invalid",
    error: "Agent model id can't be empty.",
  })
  expect(db.statements).toEqual([])
})
