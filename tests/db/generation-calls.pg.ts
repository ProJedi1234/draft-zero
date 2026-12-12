import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"

import { closeDb, getDb, migrateOnce, truncateAll } from "./harness"

const { generationCalls } = await import("@/lib/db/schema")
const { settleCall } = await import("@/lib/generation/calls")

beforeAll(migrateOnce)
afterAll(closeDb)
beforeEach(truncateAll)

test("cache writes persist alongside reconciled cost and distinguish zero from unknown", async () => {
  const db = await getDb()
  const base = {
    requestKind: "generate",
    modelId: "fiction/model",
    status: "streaming",
    createdAt: new Date().toISOString(),
  } as const
  await db.insert(generationCalls).values([
    { ...base, id: "measured", costUsd: "0.01", costSource: "reconciled" },
    { ...base, id: "unknown" },
    { ...base, id: "zero" },
  ])

  const usage = {
    promptTokens: 200,
    completionTokens: 25,
    reasoningTokens: 0,
    cachedPromptTokens: 40,
    costUsd: 0.02,
    upstreamPromptCostUsd: null,
    upstreamCompletionCostUsd: null,
    isByok: false,
  }
  await settleCall("measured", {
    status: "ok",
    generationId: "gen-measured",
    usage: { ...usage, cacheWriteTokens: 150 },
  })
  await settleCall("zero", {
    status: "ok",
    generationId: "gen-zero",
    usage: { ...usage, cacheWriteTokens: 0 },
  })
  await settleCall("measured", {
    status: "aborted",
    generationId: "gen-measured",
    usage: null,
  })

  const rows = await db
    .select({
      id: generationCalls.id,
      cacheWriteTokens: generationCalls.cacheWriteTokens,
      costUsd: generationCalls.costUsd,
    })
    .from(generationCalls)
    .orderBy(generationCalls.id)
  expect(rows).toEqual([
    { id: "measured", cacheWriteTokens: 150, costUsd: "0.010000000000" },
    { id: "unknown", cacheWriteTokens: null, costUsd: null },
    { id: "zero", cacheWriteTokens: 0, costUsd: "0.020000000000" },
  ])
})
