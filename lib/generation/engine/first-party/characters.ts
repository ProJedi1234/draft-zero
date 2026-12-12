import type { LorebookEntry } from "@/lib/types"
import type { EngineTool } from "../turn"

export function characterLookup(
  storyId: string,
  lore: readonly LorebookEntry[]
): EngineTool {
  const roster = lore
    .filter(
      (card) =>
        card.storyId === storyId &&
        card.enabled &&
        card.category === "character"
    )
    .map(({ id, name }) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  return {
    definition: {
      type: "function",
      function: {
        name: "character_lookup",
        description:
          "Find live character cards by name. Use a unique matching ID for character-specific tools. Ask for a more specific name when ambiguous.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", minLength: 1, maxLength: 128 },
          },
          required: ["query"],
          additionalProperties: false,
        },
      },
    },
    stages: ["input", "output"],
    execute({ query }, { failed }) {
      if (typeof query !== "string" || !query.trim() || query.length > 128) {
        failed?.("invalid")
        return JSON.stringify({
          error: "Supply a character name of 1–128 characters.",
        })
      }
      const term = query.trim().toLowerCase()
      const exact = roster.filter((card) => card.name.toLowerCase() === term)
      const matches = exact.length
        ? exact
        : roster.filter((card) => card.name.toLowerCase().includes(term))
      return JSON.stringify({ matches: matches.slice(0, 8) })
    },
  }
}
