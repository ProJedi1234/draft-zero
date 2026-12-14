// tests/db/cost.pg.ts — The story ledger's purpose and per-turn reads, and the
// migration that links old world passes to their passages, against Postgres.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { eq, sql } from "drizzle-orm"

import type { GenerationRequestKind } from "@/lib/types"

import { closeDb, getDb, migrateOnce, truncateAll } from "./harness"

const { createStory } = await import("@/lib/services/stories")
const { persistGeneratedEntry } = await import("@/lib/db/entry-writes")
const { getSpendByModel, getStoryCostProfile } =
  await import("@/lib/db/cost-queries")
const { getStory } = await import("@/lib/db/queries")
const { generationCalls, worldPatches } = await import("@/lib/db/schema")
const { NO_ORIGIN } = await import("@/lib/services/context")

let storyId: string

beforeAll(migrateOnce)
afterAll(closeDb)
beforeEach(async () => {
  await truncateAll()
  const created = await createStory({ title: "Ledger" }, NO_ORIGIN)
  if (!created.ok) throw new Error(created.error)
  storyId = created.data.id
})

async function narrate(text: string) {
  const result = await persistGeneratedEntry(storyId, text, {})
  if (!result.ok) throw new Error(result.error)
  return result.data.entry
}

let clock = 0
async function call(
  requestKind: GenerationRequestKind,
  costUsd: string | null,
  extra: Partial<typeof generationCalls.$inferInsert> = {}
) {
  const db = await getDb()
  const createdAt = new Date(
    Date.UTC(2026, 9, 28, 12, 0, clock++)
  ).toISOString()
  const id = extra.id ?? crypto.randomUUID()
  await db.insert(generationCalls).values({
    id,
    storyId,
    origStoryId: storyId,
    requestKind,
    modelId: requestKind === "world" ? "haiku" : "glm",
    status: "ok",
    costUsd,
    createdAt,
    settledAt: createdAt,
    ...extra,
  })
  return id
}

test("groups spend by purpose, line and model, and by the slot each call served", async () => {
  const a = await narrate("First passage.")
  const b = await narrate("Second passage.")
  await call("generate", "0.010", { origVariantGroupId: a.variantGroupId })
  await call("retry", "0.020", {
    origVariantGroupId: a.variantGroupId,
    modelId: "sonnet",
  })
  // Stopped before it became a passage: in the totals, not on the turn.
  await call("retry", null, { status: "aborted" })
  await call("world", "0.003", { subjectGroupId: a.variantGroupId })
  await call("generate", "0.005", { origVariantGroupId: b.variantGroupId })
  await call("world", "0.004", { subjectGroupId: b.variantGroupId })
  await call("cards", "0.002", { subjectGroupId: a.variantGroupId })
  await call("summarize", "0.001")
  await call("atmosphere", "0")
  await call("illustrate", "0.040")
  await call("illustrate-prompt", "0.002")
  await call("generate", null, { status: "streaming" })

  const profile = await getStoryCostProfile(storyId)

  expect(profile.perPurpose.map((row) => row.purpose)).toEqual([
    "story",
    "pictures",
    "memory",
    "atmosphere",
  ])
  const [story, pictures, memory] = profile.perPurpose
  expect(story).toMatchObject({
    costUsd: "0.035000000000",
    calls: 4,
    unpricedCalls: 1,
  })
  expect(story.parts).toEqual([
    { part: "take", costUsd: "0.015000000000", calls: 2, unpricedCalls: 0 },
    { part: "reroll", costUsd: "0.020000000000", calls: 2, unpricedCalls: 1 },
  ])
  expect(story.models.map((m) => [m.modelId, m.costUsd])).toEqual([
    ["sonnet", "0.020000000000"],
    ["glm", "0.015000000000"],
  ])
  expect(pictures.parts.map((p) => p.part)).toEqual(["image", "image-prompt"])
  expect(memory.parts).toEqual([
    { part: "world", costUsd: "0.007000000000", calls: 2, unpricedCalls: 0 },
    { part: "cards", costUsd: "0.002000000000", calls: 1, unpricedCalls: 0 },
    { part: "recap", costUsd: "0.001000000000", calls: 1, unpricedCalls: 0 },
  ])
  expect(memory.models.map((m) => m.modelId).sort()).toEqual(["glm", "haiku"])

  expect(profile.perTurn).toEqual([
    {
      entryId: a.id,
      position: a.position!,
      takeUsd: "0.010000000000",
      rerollUsd: "0.020000000000",
      agentUsd: null,
      rerolls: 1,
      worldUsd: "0.003000000000",
      cardsUsd: "0.002000000000",
      unpricedCalls: 0,
    },
    {
      entryId: b.id,
      position: b.position!,
      takeUsd: "0.005000000000",
      rerollUsd: null,
      agentUsd: null,
      rerolls: 0,
      worldUsd: "0.004000000000",
      cardsUsd: null,
      unpricedCalls: 0,
    },
  ])
})

test("a passage with no ledger rows is a turn of unknown cost, not an unpriced call", async () => {
  await narrate("Imported.")
  const profile = await getStoryCostProfile(storyId)
  expect(profile.perPurpose).toEqual([])
  expect(profile.perTurn).toHaveLength(1)
  expect(profile.perTurn[0]).toMatchObject({
    takeUsd: null,
    rerolls: 0,
    unpricedCalls: 0,
  })
})

test("the migration links a world pass to the patch it stored, and nothing else", async () => {
  const a = await narrate("Linked.")
  const db = await getDb()
  const at = (s: number) =>
    new Date(Date.UTC(2026, 9, 28, 12, 0, s)).toISOString()
  await db.insert(worldPatches).values({
    id: crypto.randomUUID(),
    storyId,
    entryId: a.id,
    source: "world",
    opsJson: "[]",
    createdAt: at(5),
  })
  await call("world", "0.003", { createdAt: at(4), settledAt: at(6) })
  // Failed before storing anything: its window holds no patch.
  await call("world", "0.001", { createdAt: at(7), settledAt: at(8) })

  const backfill = readFileSync(
    "drizzle/0033_ledger_subject_group.sql",
    "utf8"
  ).split("--> statement-breakpoint")[1]
  await db.execute(sql.raw(backfill))

  const rows = await db
    .select({
      costUsd: generationCalls.costUsd,
      subject: generationCalls.subjectGroupId,
    })
    .from(generationCalls)
    .where(eq(generationCalls.requestKind, "world"))
    .orderBy(generationCalls.createdAt)
  expect(rows).toEqual([
    { costUsd: "0.003000000000", subject: a.variantGroupId },
    { costUsd: "0.001000000000", subject: null },
  ])
})

/** An engine turn's agent round: the turn's kind, its slot, and its run. */
function agent(runId: string, slot: string) {
  return { role: "agent" as const, runId, subjectGroupId: slot }
}

test("engine agent rounds get their own line, turn segment and passage total", async () => {
  // First take of an engine turn: the passage id is the run id.
  const first = await call("generate", "0.010")
  await call("generate", "0.004", agent("run-a", "run-a"))
  await call("generate", "0.006", agent("run-a", "run-a"))
  await call("generate", null, { ...agent("run-a", "run-a"), status: "error" })
  const a = await persistGeneratedEntry(storyId, "Engine take.", {
    entryId: "run-a",
    callId: first,
  })
  if (!a.ok) throw new Error(a.error)
  // A retry of that slot: its agent rounds keep the slot and name their own run.
  const second = await call("retry", "0.012")
  // Only the agent reports cache use; the chip's cache line must still show it.
  await call("retry", "0.005", {
    ...agent("run-b", "run-a"),
    cachedPromptTokens: 1200,
    cacheWriteTokens: 300,
  })
  const b = await persistGeneratedEntry(storyId, "Engine retry.", {
    entryId: "run-b",
    variantGroupId: "run-a",
    callId: second,
  })
  if (!b.ok) throw new Error(b.error)
  // An attempt that never published: in the totals, on no turn.
  await call("generate", "0.001", agent("run-lost", "run-lost"))

  const profile = await getStoryCostProfile(storyId)
  const [story] = profile.perPurpose
  expect(story.purpose).toBe("story")
  expect(story.costUsd).toBe("0.038000000000")
  expect(story.parts).toEqual([
    { part: "take", costUsd: "0.010000000000", calls: 1, unpricedCalls: 0 },
    { part: "reroll", costUsd: "0.012000000000", calls: 1, unpricedCalls: 0 },
    { part: "agent", costUsd: "0.016000000000", calls: 5, unpricedCalls: 1 },
  ])

  expect(profile.perTurn).toEqual([
    {
      entryId: "run-b",
      position: b.data.entry.position!,
      takeUsd: "0.010000000000",
      rerollUsd: "0.012000000000",
      agentUsd: "0.015000000000",
      // Agent rounds of a retry are not re-rolls.
      rerolls: 1,
      worldUsd: null,
      cardsUsd: null,
      unpricedCalls: 1,
    },
  ])
  // The kept take's own narrator and agent rounds, not the slot's.
  expect(profile.perEntry).toEqual([
    {
      entryId: "run-b",
      position: b.data.entry.position!,
      costUsd: "0.017000000000",
    },
  ])

  const read = await getStory(storyId)
  const entry = read?.entries.find((e) => e.id === "run-b")
  expect(entry?.costUsd).toBe("0.012000000000")
  expect(entry?.agentCost).toEqual({
    agentUsd: "0.005000000000",
    totalUsd: "0.017000000000",
    calls: 1,
    unpricedCalls: 0,
    cachedPromptTokens: 1200,
    cacheWriteTokens: 300,
  })
  expect(entry?.cachedPromptTokens).toBeNull()
})

test("a direct-narration passage carries no agent cost", async () => {
  const id = await call("generate", "0.010")
  const a = await persistGeneratedEntry(storyId, "Plain.", { callId: id })
  if (!a.ok) throw new Error(a.error)
  const read = await getStory(storyId)
  expect(read?.entries[0]?.agentCost).toBeNull()
  const profile = await getStoryCostProfile(storyId)
  expect(profile.perPurpose[0]?.parts.map((p) => p.part)).toEqual(["take"])
})

test("cache reads and writes sum per story and model, and silence stays null", async () => {
  expect(await getStoryCostProfile(storyId)).toMatchObject({
    cachedPromptTokens: null,
    cacheWriteTokens: null,
    cacheReportedPromptTokens: 0,
  })

  await call("generate", "0.010", {
    promptTokens: 1000,
    cachedPromptTokens: 750,
    cacheWriteTokens: 200,
  })
  await call("generate", "0.004", {
    ...agent("run-a", "run-a"),
    promptTokens: 600,
    cachedPromptTokens: 450,
  })
  // A provider that never reports cache use does not dilute the rate.
  await call("generate", "0.002", { promptTokens: 400, modelId: "local" })

  const profile = await getStoryCostProfile(storyId)
  expect(profile).toMatchObject({
    promptTokens: 2000,
    cachedPromptTokens: 1200,
    cacheWriteTokens: 200,
    cacheReportedPromptTokens: 1600,
  })
  const models = await getSpendByModel()
  expect(
    models.map((m) => [
      m.modelId,
      m.cachedPromptTokens,
      m.cacheWriteTokens,
      m.cacheReportedPromptTokens,
    ])
  ).toEqual([
    ["glm", 1200, 200, 1600],
    ["local", null, null, 0],
  ])
})

test("token sums do not overflow a 32-bit int", async () => {
  await call("generate", "1", { promptTokens: 2_000_000_000 })
  await call("generate", "1", { promptTokens: 2_000_000_000 })
  const profile = await getStoryCostProfile(storyId)
  expect(profile.promptTokens).toBe(4_000_000_000)
})

test("the 0039 backfill marks old agent rounds and nothing else", async () => {
  const db = await getDb()
  await call("generate", "0.004", { subjectGroupId: "slot" })
  await call("retry", "0.004", { subjectGroupId: "slot" })
  await call("world", "0.003", { subjectGroupId: "slot" })
  await call("generate", "0.010")
  const backfill = readFileSync("drizzle/0039_engine_call_role.sql", "utf8")
    .split("--> statement-breakpoint")
    .at(-1)!
  await db.execute(sql.raw(backfill))
  const rows = await db
    .select({ kind: generationCalls.requestKind, role: generationCalls.role })
    .from(generationCalls)
    .orderBy(generationCalls.createdAt)
  expect(rows).toEqual([
    { kind: "generate", role: "agent" },
    { kind: "retry", role: "agent" },
    { kind: "world", role: null },
    { kind: "generate", role: null },
  ])
})
