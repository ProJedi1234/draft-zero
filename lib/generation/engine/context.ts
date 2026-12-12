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
import { STORY_WRITE_TOOL_NAME } from "./turn"
import type { AgentMessage } from "./types"

export const AGENT_SYSTEM_PROMPT =
  "You direct one interactive-fiction turn. Use the supplied story context and available input tools, then call story_write exactly once. The narrator already sees the manuscript and its writing instructions. Supply a short direction only when needed. After receiving the passage, use any necessary output tools, then finish without writing more prose."

const PARAGRAPH = "\n\n"
const FEEDBACK_OMITTED = JSON.stringify({
  error: "Tool feedback limit reached for this turn; result omitted.",
})

/**
 * The agent's opening transcript, within `maxPromptChars` including the system
 * prompt. The context is never mutated. The story window is cut, and its cache
 * break placed, on a fixed character grid, so the cached manuscript block stays
 * byte-identical between turns until the story outgrows a grid step.
 */
export function engineMessages(
  context: ComposedContext,
  {
    maxPromptChars = DEFAULT_ENGINE_LIMITS.maxPromptChars,
    skillIndex = "",
  } = {}
): AgentMessage[] {
  const suffix = skillIndex ? "\n\n" + skillIndex : ""
  const quantum = gridStep(maxPromptChars)
  const bounded = boundStory(
    context,
    maxPromptChars - AGENT_SYSTEM_PROMPT.length - suffix.length,
    quantum
  )
  const cacheBreaks: number[] = []
  let offset = 0
  for (const segment of promptSegments(bounded)) {
    const start = offset
    offset += segment.text.length
    if (!segment.cache) continue
    if (!segment.text.startsWith(STORY_HEADER)) cacheBreaks.push(offset)
    else {
      // Providers match cache entries at block ends, and this block grows
      // every turn, so end it at the last paragraph before a grid line instead.
      const at = manuscriptBreak(bounded, segment.text, quantum)
      if (at > 0) cacheBreaks.push(start + at)
    }
  }
  return [
    { role: "system", content: AGENT_SYSTEM_PROMPT },
    {
      role: "user",
      content: renderPrompt(bounded) + suffix,
      ...(cacheBreaks.length ? { cacheBreaks } : {}),
    },
  ]
}

const STORY_HEADER = "[Story]\n"

function gridStep(maxChars: number): number {
  return Math.min(8_000, Math.max(512, Math.floor(maxChars / 16)))
}

/** Offset within the manuscript segment just past the last whole paragraph before a grid line. */
function manuscriptBreak(
  context: ComposedContext,
  segment: string,
  quantum: number
): number {
  const story = context.storyText
  const bodyStart =
    context.trim.windowStart + story.length - story.trimStart().length
  const body = segment.slice(STORY_HEADER.length)
  const grid =
    Math.floor((bodyStart + body.length) / quantum) * quantum - bodyStart
  if (grid <= 0) return 0
  const paragraph = body.lastIndexOf(PARAGRAPH, grid)
  return paragraph <= 0 ? 0 : STORY_HEADER.length + paragraph + PARAGRAPH.length
}

function boundStory(
  context: ComposedContext,
  maxChars: number,
  quantum: number
): ComposedContext {
  const excess = renderPrompt(context).length - maxChars
  const story = context.storyText
  if (excess <= 0 || !story) return context
  const base = context.trim.windowStart
  const start = Math.ceil((base + excess) / quantum) * quantum - base
  // The newest paragraph is the scene the agent directs, so it always survives.
  const last = story.trimEnd().lastIndexOf(PARAGRAPH)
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
 * Tool results in transcript order, each kept whole while it fits the running
 * total of what is sent, otherwise replaced by a short marker. Earlier messages
 * never change between rounds, so the cached transcript prefix survives the
 * cap. The narrated passage is exempt: the output stage exists to review it,
 * and turn.ts already bounds it.
 */
export function boundFeedback(
  messages: readonly AgentMessage[],
  maxChars: number = DEFAULT_ENGINE_LIMITS.maxFeedbackChars
): AgentMessage[] {
  const passages = new Set(
    messages.flatMap((message) =>
      message.role === "assistant"
        ? (message.tool_calls ?? [])
            .filter((call) => call.function.name === STORY_WRITE_TOOL_NAME)
            .map((call) => call.id)
        : []
    )
  )
  let used = 0
  return messages.map((message) => {
    if (message.role !== "tool" || passages.has(message.tool_call_id)) {
      return message
    }
    const kept = used + message.content.length <= maxChars
    const sent = kept ? message : { ...message, content: FEEDBACK_OMITTED }
    used += sent.content.length
    return sent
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
