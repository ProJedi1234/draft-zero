import { expect, test } from "bun:test"

import type { GenerationUsage } from "@/lib/generation/types"

import { createTurnSpend } from "./usage"

const usage = (
  costUsd: number | null,
  cached: number,
  cacheWriteTokens: number
): GenerationUsage => ({
  promptTokens: 100,
  completionTokens: 10,
  reasoningTokens: 2,
  costUsd,
  cachedPromptTokens: cached,
  cacheWriteTokens,
  upstreamPromptCostUsd: null,
  upstreamCompletionCostUsd: null,
  isByok: false,
})

test("turn spend splits agent and narrator requests and counts unpriced ones", () => {
  const spend = createTurnSpend()
  spend.record({
    role: "agent",
    callId: "a1",
    modelId: "fiction/director",
    status: "ok",
    generationId: "g1",
    usage: usage(0.001, 80, 20),
  })
  spend.record({
    role: "agent",
    callId: "a2",
    modelId: "fiction/director",
    status: "aborted",
    generationId: "g2",
    usage: null,
  })
  spend.record({
    role: "narrator",
    callId: "n1",
    modelId: "fiction/narrator",
    status: "ok",
    generationId: "g3",
    usage: usage(0.004, 90, 10),
  })
  const { agent, narrator, total } = spend.summary()
  expect(agent).toMatchObject({
    requests: 2,
    cacheReadTokens: 80,
    cacheWriteTokens: 20,
    costUsd: 0.001,
    unpricedRequests: 1,
  })
  expect(narrator).toMatchObject({
    requests: 1,
    cacheReadTokens: 90,
    cacheWriteTokens: 10,
  })
  expect(total).toMatchObject({
    requests: 3,
    promptTokens: 200,
    cacheWriteTokens: 30,
  })
  expect(total.costUsd).toBeCloseTo(0.005)
  expect(spend.agentCostUsd()).toBeCloseTo(0.001)
})
