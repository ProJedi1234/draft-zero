import { describe, expect, test } from "bun:test"

import { promptSegments, renderPrompt } from "@/lib/generation/context"
import type { ComposedContext } from "@/lib/generation/types"
import { DEFAULT_GENERATION_SETTINGS } from "@/lib/mock-data"

import {
  AGENT_SYSTEM_PROMPT,
  agentSettings,
  boundFeedback,
  engineMessages,
  narrationContext,
} from "./context"
import { engineLimits } from "./limits"
import type { AgentMessage } from "./types"

function paragraphs(from: number, to: number) {
  return Array.from(
    { length: to - from },
    (_, index) => `Paragraph ${from + index}. ${"The tide rose. ".repeat(20)}`
  )
}

function context(storyParagraphs: string[], start = 0): ComposedContext {
  return {
    systemPrompt: "Narrate in second person.",
    memory: "The keeper guards the lamp.",
    lore: [
      {
        id: "lore-cape",
        name: "Cape",
        content: "A lighthouse stands on the cape.",
        priority: 50,
        matchedKey: null,
        depth: 0,
        triggeredBy: null,
        stable: true,
      },
      {
        id: "lore-gull",
        name: "Gull",
        content: "A gull watches the stairs.",
        priority: 40,
        matchedKey: "gull",
        depth: 0,
        triggeredBy: null,
        stable: false,
      },
    ],
    summary: "The keeper arrived at dusk.",
    storyText: storyParagraphs.join("\n\n"),
    authorsNote: "Keep it eerie.",
    world: ["[World: storm rising]"],
    seed: 3,
    approxTokens: 0,
    fit: {
      loreMatched: 2,
      loreStableMatched: 1,
      storyChars: 0,
      storyCharsKept: 0,
    },
    trim: { windowStart: start, quantum: 512 },
  }
}

function userMessage(messages: AgentMessage[]) {
  const user = messages[1]
  if (user?.role !== "user") throw new Error("Expected the context turn.")
  return user
}

function frozen<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.values(value).forEach(frozen)
    Object.freeze(value)
  }
  return value
}

describe("engineMessages", () => {
  test("puts static instructions first and marks the narrator's stable segments", () => {
    const composed = frozen(context(paragraphs(0, 4)))
    const [system, user] = engineMessages(composed, { maxPromptChars: 8_192 })
    expect(system).toEqual({ role: "system", content: AGENT_SYSTEM_PROMPT })
    expect(user.role).toBe("user")
    expect(user.content).toBe(renderPrompt(composed))
    if (user.role !== "user") throw new Error("expected user")
    const ends: number[] = []
    let offset = 0
    for (const segment of promptSegments(composed)) {
      offset += segment.text.length
      if (segment.cache) ends.push(offset)
    }
    // Head and summary end their segments; the manuscript break sits inside its own.
    expect(user.cacheBreaks!.slice(0, 2)).toEqual(ends.slice(0, 2))
    expect(user.cacheBreaks).toHaveLength(3)
    expect(user.cacheBreaks![2]).toBeGreaterThan(ends[1])
    expect(user.cacheBreaks![2]).toBeLessThanOrEqual(ends[2])
    expect(user.content.slice(0, user.cacheBreaks![2])).toEndWith("\n\n")
    // The tail (volatile lore, world, author's note, newest paragraph) stays after every break.
    const tail = user.content.slice(user.cacheBreaks!.at(-1))
    expect(tail).toContain("[Lore: Gull]")
    expect(tail).toContain("[Author's note: Keep it eerie.]")
  })

  test("bounds an oversized story window without mutating the context", () => {
    const composed = frozen(context(paragraphs(0, 200)))
    const before = JSON.stringify(composed)
    const maxPromptChars = 20_000
    const skillIndex = "Skills:\n" + "A module guide.\n".repeat(100)
    const user = userMessage(
      engineMessages(composed, { maxPromptChars, skillIndex })
    )
    expect(user.content).toEndWith(skillIndex)
    expect(JSON.stringify(composed)).toBe(before)
    expect(
      user.content.length + AGENT_SYSTEM_PROMPT.length
    ).toBeLessThanOrEqual(maxPromptChars)
    expect(user.content).toContain("Paragraph 199.")
    expect(user.content).not.toContain("Paragraph 0.")
    expect(user.content).toStartWith("[Memory]\nThe keeper guards the lamp.")
    expect(user.content).toContain(
      "[Story so far]\nThe keeper arrived at dusk."
    )
  })

  test("keeps the bounded manuscript prefix identical while new prose arrives", () => {
    const maxPromptChars = 20_000
    const render = (composed: ComposedContext) => {
      const [, user] = engineMessages(composed, { maxPromptChars })
      if (user.role !== "user") throw new Error("expected user")
      return user
    }
    // Providers match a cache entry only where a marked block ends, so every
    // marked block must be byte-identical on the next turn, not merely a prefix.
    const blocks = (user: { content: string; cacheBreaks?: number[] }) =>
      user.cacheBreaks!.map((end) => user.content.slice(0, end))
    const turn = render(context(paragraphs(0, 200)))
    const next = render(context([...paragraphs(0, 200), "The lamp hums."]))
    const after = render(
      context([...paragraphs(0, 200), "The lamp hums.", "It dims."])
    )
    expect(turn.cacheBreaks).toHaveLength(3)
    expect(blocks(next)).toEqual(blocks(turn))
    expect(blocks(after)).toEqual(blocks(turn))

    // A per-turn exact trim would move the start on all 20 turns.
    const starts = new Set(
      Array.from({ length: 20 }, (_, turn) => {
        const user = render(context(paragraphs(0, 200 + turn)))
        return user.content.match(/\[Story\]\nParagraph (\d+)\./)?.[1]
      })
    )
    expect(starts.size).toBeLessThanOrEqual(6)
  })

  test("keeps the newest paragraph even when it alone exceeds the bound", () => {
    const composed = context(["Old scene.", "x".repeat(30_000)])
    const user = userMessage(
      engineMessages(composed, { maxPromptChars: 10_000 })
    )
    expect(user.content).toContain("x".repeat(30_000))
    expect(user.content).not.toContain("Old scene.")
    const trailing = userMessage(
      engineMessages(context(["Old scene.", "x".repeat(30_000) + "\n\n"]), {
        maxPromptChars: 10_000,
      })
    )
    expect(trailing.content).toContain("x".repeat(30_000))
  })
})

describe("boundFeedback", () => {
  test("caps total tool feedback while keeping earlier rounds byte-identical", () => {
    const tool = (id: string, size: number): AgentMessage => ({
      role: "tool",
      tool_call_id: id,
      content: "r".repeat(size),
    })
    const round1: AgentMessage[] = [
      { role: "user", content: "Context" },
      tool("a", 600),
    ]
    const round2 = [...round1, tool("b", 600), tool("c", 300), tool("d", 300)]
    const first = boundFeedback(round1, 1_000)
    const second = boundFeedback(round2, 1_000)
    expect(second.slice(0, first.length)).toEqual(first)
    const sent = second.map((message) => String(message.content))
    expect(sent[2]).toContain("feedback limit")
    expect(sent[3]).toBe("r".repeat(300))
    expect(sent[4]).toContain("feedback limit")
    // Markers count as sent feedback too.
    const total = sent.slice(1).reduce((sum, text) => sum + text.length, 0)
    expect(total).toBeLessThanOrEqual(1_000 + sent[4].length)
    expect(round2[2]).toEqual(tool("b", 600))
  })

  test("never omits the narrated passage the output stage reviews", () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "Context" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "lore",
            type: "function",
            function: { name: "find_lore", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "lore", content: "r".repeat(900) },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "write",
            type: "function",
            function: { name: "story_write", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "write", content: "p".repeat(500) },
    ]
    expect(boundFeedback(messages, 1_000)[4]).toEqual(messages[4])
  })
})

describe("narrationContext", () => {
  test("adds a direction to a copy of the author's note", () => {
    const composed = frozen(context(paragraphs(0, 2)))
    const directed = narrationContext(composed, "The lamp fails.")
    expect(directed.authorsNote).toBe("Keep it eerie.\nThe lamp fails.")
    expect(composed.authorsNote).toBe("Keep it eerie.")
    expect(narrationContext(composed)).toBe(composed)
  })
})

describe("agentSettings", () => {
  const narrator = frozen({
    ...DEFAULT_GENERATION_SETTINGS,
    modelId: "fiction/narrator",
    providerTag: "fiction/fast",
    thinking: "high" as const,
    zdr: true,
  })

  test("shares the narrator's routing by default", () => {
    expect(agentSettings(narrator, null)).toBe(narrator)
    expect(agentSettings(narrator, "fiction/narrator")).toBe(narrator)
  })

  test("routes a separate model without the narrator's pin or thinking", () => {
    const agent = agentSettings(narrator, "fiction/director")
    expect(agent).toMatchObject({
      modelId: "fiction/director",
      providerTag: null,
      thinking: "off",
      zdr: true,
    })
    expect(Object.keys(agent).sort()).toEqual(Object.keys(narrator).sort())
  })

  test("accepts an explicit route but never a local pin or looser retention", () => {
    expect(
      agentSettings(narrator, {
        modelId: "fiction/director",
        providerTag: "director/zdr",
        thinking: "low",
      })
    ).toMatchObject({
      modelId: "fiction/director",
      providerTag: "director/zdr",
      thinking: "low",
      zdr: true,
    })
    expect(
      agentSettings(narrator, {
        modelId: "ollama:director",
        providerTag: "fiction/fast",
      })
    ).toMatchObject({
      modelId: "ollama:director",
      providerTag: null,
      zdr: true,
    })
    expect(
      agentSettings(narrator, { modelId: null, thinking: "off" })
    ).toMatchObject({
      modelId: "fiction/narrator",
      providerTag: "fiction/fast",
      thinking: "off",
    })
  })
})

describe("engineLimits", () => {
  test("applies overrides and rejects nonsense", () => {
    expect(
      engineLimits({ maxRequests: 2, maxCostUsd: undefined })
    ).toMatchObject({
      maxRequests: 2,
      maxCostUsd: null,
      maxCompletionTokens: 1_024,
    })
    expect(() => engineLimits({ maxRequests: 0 })).toThrow(RangeError)
    expect(() => engineLimits({ maxCostUsd: -1 })).toThrow(RangeError)
  })
})
