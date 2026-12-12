// Builds what the story agent reads and which model it runs on. The agent and
// the narrator keep distinct system prompts, so each role caches its own prefix:
// static instructions, then stable story context, then the turn's volatile tail.
import { promptSegments, renderPrompt } from "@/lib/generation/context"
import type { ComposedContext } from "@/lib/generation/types"
import {
  isLocalModelId,
  type GenerationSettings,
  type ThinkingLevel,
} from "@/lib/types"

import { DEFAULT_ENGINE_LIMITS } from "./limits"
import type { AgentMessage } from "./types"

export const AGENT_SYSTEM_PROMPT =
  "You direct one interactive-fiction turn. Use the supplied story context and available input tools, then call story_write exactly once. The narrator already sees the manuscript and its writing instructions. Supply a short direction only when needed. After receiving the passage, use any necessary output tools, then finish without writing more prose."

const PARAGRAPH = "\n\n"
const FEEDBACK_OMITTED = JSON.stringify({
  error: "Tool feedback limit reached for this turn; result omitted.",
})

/**
 * The agent's opening transcript. The context is never mutated; an oversized
 * story window is cut from its head on a fixed character grid, so the cached
 * manuscript prefix stays identical between turns until the story outgrows it.
 */
export function engineMessages(
  context: ComposedContext,
  { maxPromptChars = DEFAULT_ENGINE_LIMITS.maxPromptChars } = {}
): AgentMessage[] {
  const bounded = boundStory(context, maxPromptChars)
  const segments = promptSegments(bounded)
  const cacheBreaks: number[] = []
  let offset = 0
  for (const segment of segments) {
    offset += segment.text.length
    if (segment.cache) cacheBreaks.push(offset)
  }
  return [
    { role: "system", content: AGENT_SYSTEM_PROMPT },
    {
      role: "user",
      content: renderPrompt(bounded),
      ...(cacheBreaks.length ? { cacheBreaks } : {}),
    },
  ]
}

function boundStory(
  context: ComposedContext,
  maxChars: number
): ComposedContext {
  const excess = renderPrompt(context).length - maxChars
  const story = context.storyText
  if (excess <= 0 || !story) return context
  const quantum = Math.min(8_000, Math.max(512, Math.floor(maxChars / 16)))
  const base = context.trim.windowStart
  const start = Math.ceil((base + excess) / quantum) * quantum - base
  // The newest paragraph is the scene the agent directs, so it always survives.
  const last = story.lastIndexOf(PARAGRAPH)
  if (last === -1) return context
  const found = story.indexOf(PARAGRAPH, start)
  const cut = found === -1 ? last : Math.min(found, last)
  const storyText = story.slice(cut + PARAGRAPH.length)
  return {
    ...context,
    storyText,
    trim: {
      ...context.trim,
      windowStart: base + story.length - storyText.length,
    },
  }
}

/**
 * Tool results in transcript order, each kept whole or replaced once the
 * running total passes `maxChars`. Earlier messages never change between
 * rounds, so the provider's cached transcript prefix survives the cap.
 */
export function boundFeedback(
  messages: readonly AgentMessage[],
  maxChars: number = DEFAULT_ENGINE_LIMITS.maxFeedbackChars
): AgentMessage[] {
  let used = 0
  return messages.map((message) => {
    if (message.role !== "tool") return message
    used += message.content.length
    return used <= maxChars
      ? message
      : { ...message, content: FEEDBACK_OMITTED }
  })
}

export function narrationContext(
  context: ComposedContext,
  direction?: string
): ComposedContext {
  return direction
    ? {
        ...context,
        authorsNote: [context.authorsNote, direction]
          .filter(Boolean)
          .join("\n"),
      }
    : context
}

/** A story's agent model choice. Retention policy always follows the narrator. */
export interface AgentRoute {
  modelId: string | null
  providerTag?: string | null
  thinking?: ThinkingLevel
}

/**
 * The settings the agent runs under. With no model, or the narrator's model and
 * no overrides, the agent shares the narrator's routing. A different model
 * drops the narrator's endpoint pin and thinking level, which belong to it.
 */
export function agentSettings(
  narrator: GenerationSettings,
  route: string | null | AgentRoute
): GenerationSettings {
  const { modelId, providerTag, thinking } =
    typeof route === "object" && route !== null ? route : { modelId: route }
  const model = modelId ?? narrator.modelId
  const sameModel = model === narrator.modelId
  if (sameModel && providerTag === undefined && thinking === undefined) {
    return narrator
  }
  const tag =
    providerTag !== undefined
      ? providerTag
      : sameModel
        ? narrator.providerTag
        : null
  return {
    ...narrator,
    modelId: model,
    providerTag: isLocalModelId(model) ? null : tag,
    thinking: thinking ?? (sameModel ? narrator.thinking : "off"),
    zdr: narrator.zdr,
  }
}
