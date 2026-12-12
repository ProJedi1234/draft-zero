import "server-only"

import { OpenRouterCore } from "@openrouter/sdk/core.js"
import { chatSend } from "@openrouter/sdk/funcs/chatSend.js"
import { EventStream } from "@openrouter/sdk/lib/event-streams.js"
import { HTTPClient, type Fetcher } from "@openrouter/sdk/lib/http.js"
import type {
  ChatMessages,
  ChatRequest,
  ReasoningDetailUnion,
} from "@openrouter/sdk/models"
import { z } from "zod"

import { recordCallStarted, settleCall } from "@/lib/generation/calls"
import { listModelEndpoints } from "@/lib/generation/endpoints"
import { resolveKeyForModel } from "@/lib/generation/key"
import { listOpenRouterModels } from "@/lib/generation/models"
import {
  listOllamaChatModels,
  ollamaModelName,
  resolveOllamaBaseUrl,
  resolveOllamaContextWindow,
} from "@/lib/generation/ollama"
import { ollamaChatUsage, ollamaThinkParam } from "@/lib/generation/ollama-chat"
import {
  mapOpenRouterError,
  openRouterUsage,
  providerParam,
  reasoningParam,
} from "@/lib/generation/openrouter"
import { reconcileCall } from "@/lib/generation/reconcile"
import type { GenerationUsage } from "@/lib/generation/types"
import {
  isLocalModelId,
  type GenerationRequestKind,
  type GenerationSettings,
  type SettledCallStatus,
} from "@/lib/types"

import { boundFeedback } from "./context"
import { EngineLimitError, engineLimits, type EngineLimits } from "./limits"
import type { AgentCall, AgentMessage, AgentRound, AgentTool } from "./types"
import { createTurnSpend, type EngineCallRecord, type TurnSpend } from "./usage"

export interface AgentProviderOptions {
  storyId: string
  storyTitle: string
  runId: string
  requestKind: GenerationRequestKind
  settings: GenerationSettings
  subjectGroupId?: string | null
  seed?: number
  /** Overrides limits.maxCompletionTokens. */
  maxTokens?: number
  limits?: Partial<EngineLimits>
  /** Defaults to the story, so sticky routing keeps cached prefixes across turns. */
  sessionId?: string
  /** Receives every settled agent request; also feeds the per-turn cost cap. */
  spend?: TurnSpend
}

const defaults = {
  fetch: ((input, init) => fetch(input, init)) satisfies Fetcher,
  key: resolveKeyForModel,
  remoteModels: listOpenRouterModels,
  localModels: () => listOllamaChatModels({ localOnly: true }),
  endpoints: listModelEndpoints,
  ollamaUrl: resolveOllamaBaseUrl,
  ollamaContextWindow: resolveOllamaContextWindow,
  open: recordCallStarted,
  settle: settleCall,
  reconcile: reconcileCall,
}

type ProviderIO = typeof defaults
type RoundInput = Parameters<AgentRound>[0]
type ProviderResult = Awaited<ReturnType<AgentRound>> & { reasoning: Reasoning }

interface Measurements {
  generationId: string | null
  usage: GenerationUsage | null
  cacheWriteTokens: number | null
}

type Reasoning = {
  text: string
  details?: ReasoningDetailUnion[]
}

const ollamaArguments = z.record(z.string(), z.unknown())
const ollamaResponse = z.object({
  done: z.literal(true),
  done_reason: z.string().optional(),
  prompt_eval_count: z.number().int().nonnegative().optional(),
  eval_count: z.number().int().nonnegative().optional(),
  message: z.object({
    content: z.string().optional(),
    thinking: z.string().optional(),
    tool_calls: z
      .array(
        z.object({
          function: z.object({
            name: z.string().min(1),
            arguments: ollamaArguments,
          }),
        })
      )
      .optional(),
  }),
})

const ephemeral = { type: "ephemeral" } as const

/** Splits text at the given offsets, marking each piece that ends a break. */
function cacheParts(text: string, breaks: readonly number[], last: boolean) {
  const cuts = [...new Set(breaks)].filter((at) => at > 0 && at < text.length)
  const parts: {
    type: "text"
    text: string
    cacheControl?: typeof ephemeral
  }[] = []
  let from = 0
  for (const at of [...cuts.sort((a, b) => a - b), text.length]) {
    const cached = at === text.length ? last || breaks.includes(at) : true
    parts.push({
      type: "text",
      text: text.slice(from, at),
      ...(cached ? { cacheControl: ephemeral } : {}),
    })
    from = at
  }
  return parts.some((part) => part.cacheControl) ? parts : text
}

// Explicit breaks mark stable story context across turns; the final message
// carries a rolling break so the next round reads this one's whole prompt.
function openRouterMessage(
  message: AgentMessage,
  reasoning: Reasoning | undefined,
  last: boolean
): ChatMessages {
  if (message.role === "tool") {
    return {
      role: "tool",
      toolCallId: message.tool_call_id,
      content: last ? cacheParts(message.content, [], true) : message.content,
    }
  }
  if (message.role !== "assistant") {
    const { cacheBreaks = [], ...plain } = message
    return { ...plain, content: cacheParts(message.content, cacheBreaks, last) }
  }
  return {
    role: "assistant",
    content: message.content,
    toolCalls: message.tool_calls,
    reasoningDetails: reasoning?.details,
    reasoning: reasoning?.details ? undefined : reasoning?.text,
  }
}

function ollamaMessages(
  messages: AgentMessage[],
  reasoningFor: (message: AgentMessage) => Reasoning | undefined
) {
  const names = new Map<string, string>()
  return messages.map((message) => {
    if (message.role === "tool") {
      const name = names.get(message.tool_call_id)
      if (!name) throw new Error("Tool result has no matching assistant call.")
      return { role: "tool", content: message.content, tool_name: name }
    }
    if (message.role !== "assistant") {
      return { role: message.role, content: message.content }
    }
    return {
      role: "assistant",
      content: message.content ?? "",
      thinking: reasoningFor(message)?.text,
      tool_calls: message.tool_calls?.map((call) => {
        names.set(call.id, call.function.name)
        return {
          type: "function",
          function: {
            name: call.function.name,
            arguments: ollamaArguments.parse(
              JSON.parse(call.function.arguments)
            ),
          },
        }
      }),
    }
  })
}

async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: () => void = () => {}
  const abort = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
  try {
    return await Promise.race([work, abort])
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}

async function callOpenRouter(
  io: ProviderIO,
  key: string,
  chatRequest: ChatRequest,
  signal: AbortSignal,
  measurements: Measurements
): Promise<ProviderResult> {
  const core = new OpenRouterCore({
    apiKey: key,
    appTitle: "draft-zero",
    httpClient: new HTTPClient({ fetcher: io.fetch }),
  })
  const result = await chatSend(
    core,
    { chatRequest },
    {
      signal,
      cache: "no-store",
      redirect: "error",
      retries: { strategy: "none" },
    }
  )
  if (!result.ok) throw new Error(mapOpenRouterError(result.error).message)
  if (!(result.value instanceof EventStream)) {
    measurements.generationId = result.value.id ?? null
    measurements.usage = result.value.usage
      ? openRouterUsage(result.value.usage)
      : null
    throw new Error("OpenRouter returned an unexpected chat response.")
  }

  let text = ""
  let finish: string | null = null
  const byIndex = new Map<number, AgentCall>()
  const reasoning: Reasoning = { text: "" }
  for await (const chunk of result.value) {
    measurements.generationId ??= chunk.id || null
    if (chunk.usage) {
      measurements.usage = openRouterUsage(chunk.usage)
      measurements.cacheWriteTokens =
        chunk.usage.promptTokensDetails?.cacheWriteTokens ?? null
    }
    signal.throwIfAborted()
    if (chunk.error) throw new Error("OpenRouter reported a provider error.")
    const choice = chunk.choices[0]
    if (!choice) continue
    const { delta } = choice
    finish = choice.finishReason ?? finish
    text += delta.content ?? ""
    reasoning.text += delta.reasoning ?? ""
    if (delta.reasoningDetails?.length) {
      reasoning.details ??= []
      reasoning.details.push(...delta.reasoningDetails)
    }
    for (const part of delta.toolCalls ?? []) {
      const call = byIndex.get(part.index) ?? {
        id: "",
        name: "",
        arguments: "",
      }
      call.id ||= part.id ?? ""
      call.name += part.function?.name ?? ""
      call.arguments += part.function?.arguments ?? ""
      byIndex.set(part.index, call)
    }
  }
  if (finish !== "stop" && finish !== "tool_calls") {
    throw new Error("OpenRouter did not finish the agent round.")
  }
  const calls = [...byIndex]
    .sort(([left], [right]) => left - right)
    .map(([, call]) => call)
  if (
    (finish === "tool_calls" && calls.length === 0) ||
    calls.some((call) => !call.id || !call.name) ||
    new Set(calls.map((call) => call.id)).size !== calls.length
  ) {
    throw new Error("OpenRouter returned an incomplete tool call.")
  }
  return { text: text || null, calls, reasoning }
}

async function callOllama(
  io: ProviderIO,
  baseUrl: string,
  body: string,
  signal: AbortSignal,
  measurements: Measurements
): Promise<ProviderResult> {
  const response = await io.fetch(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    cache: "no-store",
    redirect: "error",
    signal,
    body,
  })
  if (!response.ok)
    throw new Error(`Ollama request failed (${response.status}).`)
  const parsed = ollamaResponse.safeParse(await response.json())
  if (!parsed.success)
    throw new Error("Ollama returned an invalid chat response.")
  const result = parsed.data
  measurements.usage = ollamaChatUsage(result)
  if (result.done_reason === "length")
    throw new Error("The model ran out of output tokens.")
  const calls = (result.message.tool_calls ?? []).map(({ function: fn }) => ({
    id: crypto.randomUUID(),
    name: fn.name,
    arguments: JSON.stringify(fn.arguments),
  }))
  return {
    text: result.message.content || null,
    calls,
    reasoning: { text: result.message.thinking ?? "" },
  }
}

/** Create one round caller per story run, so tool reasoning stays in its transcript. */
export function createAgentRound(
  options: AgentProviderOptions,
  overrides: Partial<ProviderIO> = {}
): AgentRound {
  const io = { ...defaults, ...overrides }
  const { settings } = options
  const limits = engineLimits(options.limits)
  const maxTokens = Math.min(
    options.maxTokens ?? limits.maxCompletionTokens,
    limits.maxCompletionTokens
  )
  const spend = options.spend ?? createTurnSpend()
  let requests = 0
  const { modelId } = settings
  const local = isLocalModelId(modelId)
  const toolReasoning = new Map<string, Reasoning>()
  const reasoningFor = (message: AgentMessage) => {
    const id = message.role === "assistant" ? message.tool_calls?.[0]?.id : null
    return id ? toolReasoning.get(id) : undefined
  }

  return async ({ messages, tools, signal: turnSignal }: RoundInput) => {
    turnSignal.throwIfAborted()
    if (requests >= limits.maxRequests) {
      throw new EngineLimitError("The turn used all of its agent requests.")
    }
    const opening = messages.reduce(
      (sum, message) =>
        message.role === "system" || message.role === "user"
          ? sum + message.content.length
          : sum,
      0
    )
    if (opening > limits.maxPromptChars) {
      throw new EngineLimitError("The agent's story context is too long.")
    }
    if (
      limits.maxCostUsd !== null &&
      spend.agentCostUsd() >= limits.maxCostUsd
    ) {
      throw new EngineLimitError("The turn reached its agent spending limit.")
    }
    const signal = AbortSignal.any([
      turnSignal,
      AbortSignal.timeout(limits.roundDeadlineMs),
    ])
    signal.throwIfAborted()
    const key = local ? "" : (io.key(modelId) ?? "")
    if (!local && !key) {
      throw new Error("Set an OpenRouter API key to run the story agent.")
    }
    const baseUrl = local ? io.ollamaUrl() : null
    if (local && !baseUrl) {
      throw new Error(
        "Local models aren't set up on this server. Pick another model."
      )
    }
    const [models, endpoints] = await abortable(
      Promise.all([
        local ? io.localModels() : io.remoteModels(),
        !local && settings.providerTag ? io.endpoints(modelId) : [],
      ]),
      signal
    )
    const model = models.find((entry) => entry.id === modelId)
    if (local && !model) {
      throw new Error("Ollama could not verify that this model runs locally.")
    }
    const provider = providerParam(
      endpoints,
      settings.providerTag,
      settings.zdr
    )
    // Tools precede messages in a cached prefix, so their order must not drift.
    const offered: AgentTool[] | undefined = tools.length
      ? [...tools].sort((left, right) =>
          left.function.name < right.function.name ? -1 : 1
        )
      : undefined
    const bounded = boundFeedback(messages, limits.maxFeedbackChars)
    const measurements: Measurements = {
      generationId: null,
      usage: null,
      cacheWriteTokens: null,
    }

    // Prepare the complete request before opening a row for a provider attempt.
    const request = baseUrl
      ? {
          baseUrl,
          body: JSON.stringify({
            model: ollamaModelName(modelId),
            messages: ollamaMessages(bounded, reasoningFor),
            tools: offered,
            stream: false,
            think: ollamaThinkParam(model, settings.thinking),
            options: {
              num_ctx: io.ollamaContextWindow(),
              temperature: settings.temperature,
              top_p: settings.topP,
              frequency_penalty: settings.frequencyPenalty,
              presence_penalty: settings.presencePenalty,
              seed: options.seed,
              num_predict: maxTokens,
            },
          }),
        }
      : {
          chat: {
            model: modelId,
            messages: bounded.map((message, index) =>
              openRouterMessage(
                message,
                reasoningFor(message),
                index === bounded.length - 1
              )
            ),
            tools: offered,
            temperature: settings.temperature,
            topP: settings.topP,
            frequencyPenalty: settings.frequencyPenalty,
            presencePenalty: settings.presencePenalty,
            reasoning: reasoningParam(model, settings.thinking),
            provider,
            sessionId: options.sessionId ?? options.storyId,
            seed: options.seed,
            maxCompletionTokens: maxTokens,
            stream: true,
          } satisfies ChatRequest,
        }

    signal.throwIfAborted()
    requests++
    const callId = crypto.randomUUID()
    await io.open({
      id: callId,
      storyId: options.storyId,
      origStoryId: options.storyId,
      storyTitle: options.storyTitle,
      requestKind: options.requestKind,
      modelId,
      thinking: settings.thinking,
      providerName: provider?.only?.[0] ?? null,
      subjectGroupId: options.subjectGroupId ?? null,
    })

    let status: SettledCallStatus = "error"
    try {
      signal.throwIfAborted()
      const { text, calls, reasoning } = request.chat
        ? await callOpenRouter(io, key, request.chat, signal, measurements)
        : await callOllama(
            io,
            request.baseUrl,
            request.body,
            signal,
            measurements
          )
      signal.throwIfAborted()
      if (calls[0] && (reasoning.text || reasoning.details)) {
        toolReasoning.set(calls[0].id, reasoning)
      }
      status = "ok"
      return { text, calls }
    } catch (error) {
      if (turnSignal.aborted) {
        status = "aborted"
        turnSignal.throwIfAborted()
      }
      throw error
    } finally {
      const { generationId, usage, cacheWriteTokens } = measurements
      await io.settle(callId, { status, generationId, usage })
      spend.record({
        role: "agent",
        callId,
        modelId,
        status,
        generationId,
        usage,
        cacheWriteTokens,
      } satisfies EngineCallRecord)
      if (
        key &&
        generationId &&
        (usage === null || (status !== "ok" && usage.costUsd === null))
      ) {
        void io.reconcile(callId, generationId, key)
      }
    }
  }
}
