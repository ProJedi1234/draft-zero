import { expect, mock, spyOn, test } from "bun:test"

import { DEFAULT_GENERATION_SETTINGS } from "@/lib/mock-data"
import type { ModelEndpoint, OpenRouterModel } from "@/lib/types"

import { agentSettings } from "./context"
import { EngineLimitError } from "./limits"
import type { AgentCall, AgentMessage, AgentTool } from "./types"
import { createTurnSpend } from "./usage"

mock.module("server-only", () => ({}))

const { createAgentRound } = await import("./provider")

const settings = {
  ...DEFAULT_GENERATION_SETTINGS,
  modelId: "fiction/model",
  providerTag: "fiction/fast",
  thinking: "medium",
  zdr: true,
} as const

const options = {
  storyId: "story-for-provider-test",
  storyTitle: "Fiction",
  runId: "run-for-provider-test",
  requestKind: "continue",
  settings,
  subjectGroupId: "passage-slot",
  seed: 82,
  maxTokens: 500,
} as const

const model: OpenRouterModel = {
  id: settings.modelId,
  name: "Test model",
  provider: "Fiction",
  contextLength: 100_000,
  maxCompletionTokens: null,
  pricing: { prompt: "$1", completion: "$2" },
  reasoning: { mandatory: false, efforts: ["medium"] },
  zdr: true,
}

const endpoint: ModelEndpoint = {
  tag: settings.providerTag,
  providerName: "fiction",
  contextLength: model.contextLength,
  pricing: model.pricing,
  throughput: null,
  uptime: null,
  quantization: null,
  zdr: true,
}

const tools: AgentTool[] = [
  {
    type: "function",
    function: {
      name: "find_lore",
      description: "Find story lore.",
      parameters: { type: "object", properties: { query: { type: "string" } } },
    },
  },
]

function input(signal = new AbortController().signal) {
  const messages: AgentMessage[] = [
    { role: "system", content: "Use the provided lore." },
    { role: "user", content: "Tell me a story." },
  ]
  return { messages, tools, signal }
}

function withResults(
  messages: AgentMessage[],
  text: string | null,
  calls: AgentCall[]
) {
  const history: AgentMessage[] = [
    ...messages,
    {
      role: "assistant",
      content: text,
      tool_calls: calls.map(({ id, name, arguments: args }) => ({
        id,
        type: "function",
        function: { name, arguments: args },
      })),
    },
    ...calls.map((call): AgentMessage => ({
      role: "tool",
      tool_call_id: call.id,
      content: "The town of Ember.",
    })),
  ]
  return history
}

type Overrides = NonNullable<Parameters<typeof createAgentRound>[1]>

function mockIO() {
  return {
    key: mock(() => "fixture-key"),
    remoteModels: mock(async () => [model]),
    localModels: mock(async (): Promise<OpenRouterModel[]> => []),
    endpoints: mock(async () => [endpoint]),
    ollamaUrl: () => "http://ollama.invalid:11434",
    ollamaContextWindow: () => 42_000,
    open: mock<NonNullable<Overrides["open"]>>(async () => {}),
    settle: mock<NonNullable<Overrides["settle"]>>(async () => {}),
    reconcile: mock<NonNullable<Overrides["reconcile"]>>(async () => {}),
    fetch: mock<NonNullable<Overrides["fetch"]>>(async () => {
      throw new Error("Unexpected provider request")
    }),
  }
}

const remoteUsage = {
  prompt_tokens: 20,
  completion_tokens: 10,
  total_tokens: 30,
  completion_tokens_details: { reasoning_tokens: 3 },
  prompt_tokens_details: { cached_tokens: 15 },
  cost: 0.002,
  is_byok: true,
  cost_details: {
    upstream_inference_prompt_cost: 0.001,
    upstream_inference_completions_cost: 0.0015,
  },
}

function event(id: string, payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    id,
    model: settings.modelId,
    created: 1,
    object: "chat.completion.chunk",
    ...payload,
  })}\n\n`
}

function choice(delta: Record<string, unknown>, finish: string | null = null) {
  return { choices: [{ index: 0, delta, finish_reason: finish }] }
}

function completion(id: string, ...chunks: Record<string, unknown>[]) {
  const events = chunks.map((chunk) => event(id, chunk)).join("")
  return new Response(`${events}data: [DONE]\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  })
}

test("OpenRouter assembles parallel call deltas and bills each round", async () => {
  const io = mockIO()
  const detail = { type: "reasoning.encrypted", id: "reason-1", data: "opaque" }
  io.fetch.mockResolvedValueOnce(
    completion(
      "gen-tools",
      choice({
        reasoning_details: [detail],
        tool_calls: [
          {
            index: 1,
            id: "call-b",
            function: { name: "find_lore", arguments: '{"query":' },
          },
          {
            index: 0,
            id: "call-a",
            function: { name: "find_lore", arguments: '{"query":"a"}' },
          },
        ],
      }),
      choice(
        { tool_calls: [{ index: 1, function: { arguments: '"b"}' } }] },
        "tool_calls"
      ),
      { choices: [], usage: remoteUsage }
    )
  )
  io.fetch.mockResolvedValueOnce(
    completion("gen-text", choice({ content: "Ready." }, "stop"), {
      choices: [],
      usage: { ...remoteUsage, cost: null },
    })
  )
  const round = createAgentRound(options, io)
  const first = input()
  const result = await round(first)
  expect(result).toEqual({
    text: null,
    calls: [
      { id: "call-a", name: "find_lore", arguments: '{"query":"a"}' },
      { id: "call-b", name: "find_lore", arguments: '{"query":"b"}' },
    ],
  })
  expect(
    await round({
      ...first,
      messages: withResults(first.messages, result.text, result.calls),
    })
  ).toEqual({
    text: "Ready.",
    calls: [],
  })

  const firstRequest = io.fetch.mock.calls[0][0] as Request
  const secondRequest = io.fetch.mock.calls[1][0] as Request
  expect(firstRequest.url).toBe("https://openrouter.ai/api/v1/chat/completions")
  expect(firstRequest.headers.get("authorization")).toBe("Bearer fixture-key")
  expect(await firstRequest.json()).toMatchObject({
    model: settings.modelId,
    messages: [
      first.messages[0],
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Tell me a story.",
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ],
    tools,
    stream: true,
    provider: { only: [endpoint.tag], allow_fallbacks: false, zdr: true },
    reasoning: { effort: "medium" },
    session_id: options.storyId,
    seed: options.seed,
    max_completion_tokens: options.maxTokens,
    temperature: settings.temperature,
    top_p: settings.topP,
    frequency_penalty: settings.frequencyPenalty,
    presence_penalty: settings.presencePenalty,
  })
  const second = await secondRequest.json()
  expect(second.messages.slice(2)).toEqual([
    {
      ...withResults(first.messages, result.text, result.calls)[2],
      reasoning_details: [detail],
    },
    { role: "tool", tool_call_id: "call-a", content: "The town of Ember." },
    {
      role: "tool",
      tool_call_id: "call-b",
      content: [
        {
          type: "text",
          text: "The town of Ember.",
          cache_control: { type: "ephemeral" },
        },
      ],
    },
  ])
  expect(second.messages[1]).toEqual(first.messages[1])
  const [started, next] = io.open.mock.calls.map(([call]) => call)
  expect(started).toMatchObject({
    storyId: options.storyId,
    origStoryId: options.storyId,
    storyTitle: options.storyTitle,
    requestKind: options.requestKind,
    subjectGroupId: options.subjectGroupId,
    role: "agent",
    runId: options.runId,
    providerName: endpoint.tag,
    modelId: settings.modelId,
    thinking: settings.thinking,
  })
  expect(next.id).not.toBe(started.id)
  expect(io.settle).toHaveBeenNthCalledWith(1, started.id, {
    status: "ok",
    generationId: "gen-tools",
    usage: {
      promptTokens: 20,
      completionTokens: 10,
      reasoningTokens: 3,
      cachedPromptTokens: 15,
      cacheWriteTokens: null,
      costUsd: 0.002,
      upstreamPromptCostUsd: 0.001,
      upstreamCompletionCostUsd: 0.0015,
      isByok: true,
    },
  })
  expect(io.settle).toHaveBeenNthCalledWith(2, next.id, {
    status: "ok",
    generationId: "gen-text",
    usage: expect.objectContaining({ costUsd: null }),
  })
  expect(io.reconcile).not.toHaveBeenCalled()
})

test("a retaining OpenRouter pin falls back to ZDR routing", async () => {
  const io = mockIO()
  io.endpoints.mockResolvedValueOnce([{ ...endpoint, zdr: false }])
  io.fetch.mockResolvedValueOnce(
    completion("gen-zdr", choice({ content: "Ready." }, "stop"))
  )
  await createAgentRound(options, io)(input())
  const request = io.fetch.mock.calls[0][0] as Request
  expect((await request.json()).provider).toEqual({ zdr: true })
  expect(io.open.mock.calls[0][0].providerName).toBeNull()
  expect(io.reconcile).toHaveBeenCalledWith(
    io.open.mock.calls[0][0].id,
    "gen-zdr",
    "fixture-key"
  )
})

test("Ollama sends native tool history and records zero-dollar usage per round", async () => {
  const io = mockIO()
  const local = { ...model, id: "ollama:fiction:local" }
  io.localModels.mockResolvedValueOnce([local]).mockResolvedValueOnce([local])
  io.fetch.mockResolvedValueOnce(
    Response.json({
      done: true,
      message: {
        content: "",
        thinking: "Look up the town.",
        tool_calls: [
          { function: { name: "find_lore", arguments: { query: "town" } } },
        ],
      },
      prompt_eval_count: 18,
      eval_count: 7,
    })
  )
  io.fetch.mockResolvedValueOnce(
    Response.json({ done: true, message: { content: "Ready." } })
  )
  const round = createAgentRound(
    { ...options, settings: { ...settings, modelId: local.id } },
    io
  )
  const first = input()
  const result = await round(first)
  expect(result).toEqual({
    text: null,
    calls: [
      {
        id: expect.any(String),
        name: "find_lore",
        arguments: '{"query":"town"}',
      },
    ],
  })
  await round({
    ...first,
    messages: withResults(first.messages, result.text, result.calls),
  })
  const [url, init] = io.fetch.mock.calls[0]
  expect(url).toBe("http://ollama.invalid:11434/api/chat")
  expect(new Headers(init?.headers).has("authorization")).toBeFalse()
  expect(init?.signal?.aborted).toBe(false)
  expect(JSON.parse(init?.body as string)).toMatchObject({
    model: "fiction:local",
    tools,
    think: true,
    stream: false,
    options: { num_ctx: 42_000, num_predict: options.maxTokens },
  })
  expect(
    JSON.parse(io.fetch.mock.calls[1][1]?.body as string).messages.slice(2)
  ).toEqual([
    {
      role: "assistant",
      content: "",
      thinking: "Look up the town.",
      tool_calls: [
        {
          type: "function",
          function: { name: "find_lore", arguments: { query: "town" } },
        },
      ],
    },
    { role: "tool", tool_name: "find_lore", content: "The town of Ember." },
  ])
  expect(io.key).not.toHaveBeenCalled()
  expect(io.remoteModels).not.toHaveBeenCalled()
  expect(io.endpoints).not.toHaveBeenCalled()
  expect(io.open.mock.calls[0][0].providerName).toBeNull()
  expect(io.settle).toHaveBeenCalledTimes(2)
  expect(io.settle).toHaveBeenNthCalledWith(1, io.open.mock.calls[0][0].id, {
    status: "ok",
    generationId: null,
    usage: expect.objectContaining({
      costUsd: 0,
      promptTokens: 18,
      completionTokens: 7,
    }),
  })
  expect(io.reconcile).not.toHaveBeenCalled()
})

test("aborting an OpenRouter stream reconciles the generation ID received before Stop", async () => {
  const io = mockIO()
  const abort = new AbortController()
  const cancelled = new Error("Stopped")
  io.fetch.mockImplementationOnce(async (request) => {
    const signal = (request as Request).signal
    let sent = false
    return new Response(
      new ReadableStream(
        {
          pull(controller) {
            if (sent) {
              queueMicrotask(() => abort.abort(cancelled))
              return new Promise(() => {})
            }
            sent = true
            controller.enqueue(
              new TextEncoder().encode(
                event("gen-stopped", choice({ content: "partial" }))
              )
            )
            signal.addEventListener(
              "abort",
              () => controller.error(signal.reason),
              { once: true }
            )
          },
        },
        { highWaterMark: 0 }
      ),
      { headers: { "Content-Type": "text/event-stream" } }
    )
  })
  await expect(createAgentRound(options, io)(input(abort.signal))).rejects.toBe(
    cancelled
  )
  const callId = io.open.mock.calls[0][0].id
  expect(io.settle).toHaveBeenCalledWith(callId, {
    status: "aborted",
    generationId: "gen-stopped",
    usage: null,
  })
  expect(io.reconcile).toHaveBeenCalledWith(
    callId,
    "gen-stopped",
    "fixture-key"
  )
})

test("a provider deadline records an error while the turn stays active", async () => {
  const io = mockIO()
  const deadline = new AbortController()
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal)
  try {
    io.fetch.mockImplementationOnce(async () => {
      deadline.abort(new DOMException("Provider deadline", "TimeoutError"))
      throw deadline.signal.reason
    })
    const request = input()
    await expect(createAgentRound(options, io)(request)).rejects.toThrow()
    expect(request.signal.aborted).toBe(false)
    expect(io.settle.mock.calls[0][1].status).toBe("error")
  } finally {
    timeout.mockRestore()
  }
})

test("an unfinished tool stream settles as an error and exposes no calls", async () => {
  const io = mockIO()
  io.fetch.mockResolvedValueOnce(
    completion(
      "gen-truncated",
      choice(
        {
          tool_calls: [
            {
              index: 0,
              id: "call-a",
              function: { name: "find_lore", arguments: '{"query":' },
            },
          ],
        },
        "length"
      ),
      { choices: [], usage: remoteUsage }
    )
  )
  await expect(createAgentRound(options, io)(input())).rejects.toThrow(
    "did not finish"
  )
  expect(io.settle).toHaveBeenCalledWith(io.open.mock.calls[0][0].id, {
    status: "error",
    generationId: "gen-truncated",
    usage: expect.objectContaining({ costUsd: 0.002 }),
  })
  expect(io.reconcile).not.toHaveBeenCalled()
})

test("a missing key or cancellation during catalog lookup never starts a round", async () => {
  const io = mockIO()
  const unconfigured = createAgentRound(options, { ...io, key: () => null })
  await expect(unconfigured(input())).rejects.toThrow(
    "Set an OpenRouter API key"
  )
  expect(io.remoteModels).not.toHaveBeenCalled()
  const abort = new AbortController()
  io.remoteModels.mockImplementationOnce(() => new Promise(() => {}))
  const pending = createAgentRound(options, io)(input(abort.signal))
  abort.abort(new Error("Stopped before provider request"))
  await expect(pending).rejects.toThrow("Stopped before provider request")
  expect(io.fetch).not.toHaveBeenCalled()
  expect(io.open).not.toHaveBeenCalled()
  expect(io.settle).not.toHaveBeenCalled()
})

test("cache breakpoints mark stable context and the rolling transcript tail", async () => {
  const io = mockIO()
  io.fetch.mockImplementation(async () =>
    completion("gen-cache", choice({ content: "Ready." }, "stop"))
  )
  const head = "[Memory]\nKeeper.\n\n"
  const manuscript = "[Story]\nOld prose.\n\n"
  const tail = "[Author's note: Eerie.]\n\nNew prose."
  const messages: AgentMessage[] = [
    { role: "system", content: "Direct the turn." },
    {
      role: "user",
      content: head + manuscript + tail,
      cacheBreaks: [head.length, head.length + manuscript.length],
    },
  ]
  const unsorted: AgentTool[] = [
    { ...tools[0], function: { ...tools[0].function, name: "z_tool" } },
    tools[0],
  ]
  const round = createAgentRound(options, io)
  const signal = new AbortController().signal
  await round({ messages, tools: unsorted, signal })
  const calls: AgentCall[] = [
    { id: "call-1", name: "find_lore", arguments: '{"query":"keeper"}' },
  ]
  const history = withResults(messages, null, calls)
  await round({ messages: history, tools: [...unsorted].reverse(), signal })
  await round({ messages: history, tools, signal })

  const [first, second, changed] = await Promise.all(
    io.fetch.mock.calls.map(([request]) => (request as Request).json())
  )
  const marked = (text: string) => ({
    type: "text",
    text,
    cache_control: { type: "ephemeral" },
  })
  expect(first.messages).toEqual([
    { role: "system", content: "Direct the turn." },
    {
      role: "user",
      content: [marked(head), marked(manuscript), marked(tail)],
    },
  ])
  expect(first.tools.map((tool: AgentTool) => tool.function.name)).toEqual([
    "find_lore",
    "z_tool",
  ])
  // The next round reuses the stable breaks and moves the rolling one forward.
  expect(second.messages[1].content).toEqual([
    marked(head),
    marked(manuscript),
    { type: "text", text: tail },
  ])
  expect(second.messages.at(-1).content).toEqual([marked("The town of Ember.")])
  expect(second.tools).toEqual(first.tools)
  // Tools are part of the prefix. A revoked tool changes it even when the
  // messages and their cache breakpoints are identical.
  expect(changed.tools).toEqual([first.tools[0]])
  expect(changed.messages).toEqual(second.messages)
  const breakpoints = JSON.stringify(second).match(/cache_control/g) ?? []
  expect(breakpoints.length).toBeLessThanOrEqual(4)
})

test("Ollama receives plain strings without cache metadata", async () => {
  const io = mockIO()
  const local = { ...model, id: "ollama:fiction:local" }
  io.localModels.mockResolvedValueOnce([local])
  io.fetch.mockResolvedValueOnce(
    Response.json({ done: true, message: { content: "Ready." } })
  )
  await createAgentRound(
    { ...options, settings: { ...settings, modelId: local.id } },
    io
  )({
    ...input(),
    messages: [
      { role: "system", content: "Direct." },
      { role: "user", content: "Head. Tail.", cacheBreaks: [6] },
    ],
  })
  const body = JSON.parse(io.fetch.mock.calls[0][1]?.body as string)
  expect(body.messages).toEqual([
    { role: "system", content: "Direct." },
    { role: "user", content: "Head. Tail." },
  ])
})

test("the provider sends tool feedback within the per-turn bound", async () => {
  const io = mockIO()
  io.fetch.mockResolvedValueOnce(
    completion("gen-bounded", choice({ content: "Ready." }, "stop"))
  )
  const calls: AgentCall[] = [
    { id: "call-1", name: "find_lore", arguments: "{}" },
    { id: "call-2", name: "find_lore", arguments: "{}" },
  ]
  const messages = withResults(input().messages, null, calls)
  await createAgentRound(
    { ...options, limits: { maxFeedbackChars: 20 } },
    io
  )({ ...input(), messages })
  const sent = (await (io.fetch.mock.calls[0][0] as Request).json()).messages
  expect(sent[3]).toEqual({
    role: "tool",
    tool_call_id: "call-1",
    content: "The town of Ember.",
  })
  expect(JSON.stringify(sent[4].content)).toContain("feedback limit")
  expect(messages[4]).toMatchObject({ content: "The town of Ember." })
})

test("per-turn limits refuse a request before a ledger row or provider call", async () => {
  const io = mockIO()
  const timeout = spyOn(AbortSignal, "timeout")
  try {
    io.fetch.mockImplementation(async () =>
      completion("gen-limit", choice({ content: "Ready." }, "stop"))
    )
    const round = createAgentRound(
      {
        ...options,
        limits: {
          maxRequests: 2,
          maxCompletionTokens: 77,
          roundDeadlineMs: 5_000,
        },
      },
      io
    )
    await round(input())
    await round(input())
    await expect(round(input())).rejects.toBeInstanceOf(EngineLimitError)
    expect(io.fetch).toHaveBeenCalledTimes(2)
    expect(io.open).toHaveBeenCalledTimes(2)
    expect(timeout).toHaveBeenCalledWith(5_000)
    const body = await (io.fetch.mock.calls[0][0] as Request).json()
    expect(body.max_completion_tokens).toBe(77)
  } finally {
    timeout.mockRestore()
  }
})

test("a cost cap stops further agent requests once priced spend reaches it", async () => {
  const io = mockIO()
  io.fetch.mockImplementation(async () =>
    completion("gen-cost", choice({ content: "Ready." }, "stop"), {
      choices: [],
      usage: remoteUsage,
    })
  )
  const spend = createTurnSpend()
  const round = createAgentRound(
    { ...options, spend, limits: { maxCostUsd: 0.003 } },
    io
  )
  await round(input())
  await round(input())
  await expect(round(input())).rejects.toThrow("spending limit")
  expect(io.fetch).toHaveBeenCalledTimes(2)
  expect(spend.agentCostUsd()).toBeCloseTo(0.004)

  // Without a caller's accumulator the cap still holds.
  const free = createAgentRound({ ...options, limits: { maxCostUsd: 0 } }, io)
  await expect(free(input())).rejects.toThrow("spending limit")
  expect(io.fetch).toHaveBeenCalledTimes(2)
})

test("an oversized opening context is refused before any ledger row", async () => {
  const io = mockIO()
  const round = createAgentRound(
    { ...options, limits: { maxPromptChars: 30 } },
    io
  )
  await expect(round(input())).rejects.toBeInstanceOf(EngineLimitError)
  expect(io.open).not.toHaveBeenCalled()
  expect(io.fetch).not.toHaveBeenCalled()
})

test("each settled round sends cache reads and writes to the ledger and turn spend", async () => {
  const io = mockIO()
  io.fetch.mockResolvedValueOnce(
    completion("gen-usage", choice({ content: "Ready." }, "stop"), {
      choices: [],
      usage: {
        ...remoteUsage,
        prompt_tokens_details: { cached_tokens: 15, cache_write_tokens: 4 },
      },
    })
  )
  const spend = createTurnSpend()
  await createAgentRound({ ...options, spend }, io)(input())
  const callId = io.open.mock.calls[0][0].id
  expect(spend.calls()).toEqual([
    {
      role: "agent",
      callId,
      modelId: settings.modelId,
      status: "ok",
      generationId: "gen-usage",
      usage: expect.objectContaining({
        cachedPromptTokens: 15,
        cacheWriteTokens: 4,
        costUsd: 0.002,
      }),
    },
  ])
  expect(io.settle).toHaveBeenCalledWith(callId, {
    status: "ok",
    generationId: "gen-usage",
    usage: spend.calls()[0].usage,
  })
  expect(spend.summary().agent).toMatchObject({
    requests: 1,
    cacheReadTokens: 15,
    cacheWriteTokens: 4,
    costUsd: 0.002,
  })
})

test("a separately routed agent model keeps the narrator's ZDR floor", async () => {
  const io = mockIO()
  const director = { ...model, id: "fiction/director" }
  io.remoteModels.mockResolvedValueOnce([director])
  io.fetch.mockResolvedValueOnce(
    completion("gen-route", choice({ content: "Ready." }, "stop"))
  )
  await createAgentRound(
    { ...options, settings: agentSettings(settings, director.id) },
    io
  )(input())
  const body = await (io.fetch.mock.calls[0][0] as Request).json()
  expect(body.model).toBe(director.id)
  expect(body.provider).toEqual({ zdr: true })
  expect(body.reasoning).toEqual({ effort: "none" })
  expect(io.endpoints).not.toHaveBeenCalled()
  expect(io.open.mock.calls[0][0]).toMatchObject({
    modelId: director.id,
    thinking: "off",
    providerName: null,
  })
})
