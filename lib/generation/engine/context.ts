import { renderPrompt } from "@/lib/generation/context"
import type { ComposedContext } from "@/lib/generation/types"
import type { GenerationSettings } from "@/lib/types"
import type { AgentMessage } from "./types"

export function engineMessages(context: ComposedContext): AgentMessage[] {
  return [
    {
      role: "system",
      content:
        "You direct one interactive-fiction turn. Use the supplied story context and available input tools, then call story_write exactly once. The narrator already sees the manuscript and its writing instructions. Supply a short direction only when needed. After receiving the passage, use any necessary output tools, then finish without writing more prose.",
    },
    { role: "user", content: renderPrompt(context) },
  ]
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

export function agentSettings(
  narrator: GenerationSettings,
  modelId: string | null
): GenerationSettings {
  if (!modelId || modelId === narrator.modelId) return narrator
  return { ...narrator, modelId, providerTag: null, thinking: "off" }
}
