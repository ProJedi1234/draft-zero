// Owned by the story_map bundle. See lib/mcp/CONVENTIONS.md before touching this.
import { z } from "zod"

import {
  getManuscriptBounds,
  getStory,
  listLorebookEntries,
  listModelProfiles,
} from "@/lib/db/queries"

import {
  line,
  plural,
  ToolInputError,
  runTool,
  structured,
  type RegisterTool,
} from "@/lib/mcp/helpers"
import { DEFAULT_NARRATOR_PROMPT } from "@/lib/generation/system-prompt"
import { storyFeatures } from "@/lib/services/world.schema"

const inputSchema = z.object({
  storyId: z.string().describe("Story id from list_stories."),
})

const outputSchema = z.object({
  id: z.string(),
  title: z.string(),
  genre: z.string(),
  description: z.string(),
  recap: z
    .string()
    .describe(
      "Summary of the prose that has scrolled OUT of the context window — the head of the story the model can no longer see. Empty while the whole story still fits, which is the normal state for a short one. `read` gives you the live tail; the two together are the whole story."
    ),
  memory: z.string().describe("Always-on facts prepended to every generation."),
  authorsNote: z
    .string()
    .describe(
      "What the story should bring up soon. Sent just before the newest paragraph, where it outranks the narrator prompt, so it holds story content only, never rules about how to write."
    ),
  systemPrompt: z
    .object({
      text: z
        .string()
        .describe(
          "The narrator prompt in force: the story's own, or the app default."
        ),
      isDefault: z
        .boolean()
        .describe("True when the story has no prompt of its own."),
    })
    .describe(
      "How the story is written. To change the writing, edit this text and pass it to update_story as systemPrompt."
    ),
  lore: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        keys: z.array(z.string()).describe("Trigger words."),
        origin: z.enum(["auto", "writer"]),
        npc: z.boolean().describe("Opted into living-world memory."),
        enabled: z.boolean(),
        alwaysActive: z.boolean(),
      })
    )
    .describe(
      "Index only — names and triggers, no content. Use lore_get for a body."
    ),
  features: storyFeatures.describe(
    "Per-story features, including the story engine and its agent model. An absent feature is off. Change them with update_story."
  ),
  firstPosition: z.number().int().describe("Lowest live slot; -1 when empty."),
  lastPosition: z.number().int().describe("Highest live slot; -1 when empty."),
  counts: z.object({
    passages: z.number().int(),
    images: z.number().int(),
    lore: z.number().int(),
    words: z.number().int(),
  }),
  generation: z
    .object({
      profile: z
        .string()
        .nullable()
        .describe("Name of the profile it follows; null when Custom."),
      model: z.string(),
      thinking: z.string(),
      contextWindow: z.number().int().describe("Tokens."),
      loreBudgetPercent: z
        .number()
        .int()
        .describe(
          "Percent (0-100) of the leftover window lore may claim, not a token count."
        ),
      temperature: z.number(),
    })
    .describe(
      "Narrator settings from the followed profile or the story's Custom settings. Change them with update_story."
    ),
})

export const registerStoryMap: RegisterTool = (server) => {
  server.registerTool(
    "story_map",
    {
      title: "Story map",
      description:
        "Everything about one story except its prose: recap, memory, author's note, narrator prompt, lorebook index, features, position bounds, counts, and the profile and model it generates with. A few hundred tokens. Read this before any other story tool.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) =>
      runTool("story_map", async () => {
        const story = await getStory(args.storyId)
        if (story === null) {
          throw new ToolInputError(`No story with id ${args.storyId}.`)
        }

        const [lore, bounds, profiles] = await Promise.all([
          listLorebookEntries(args.storyId),
          getManuscriptBounds(args.storyId),
          story.profileId === null ? [] : listModelProfiles(),
        ])
        const profile = profiles.find((p) => p.id === story.profileId)

        const passages = (story.entriesBefore ?? 0) + story.entries.length

        return structured(
          line(
            story.title,
            plural(passages, "passage"),
            plural(lore.length, "lore entry", "lore entries"),
            plural(story.images.length, "image")
          ),
          {
            id: story.id,
            title: story.title,
            genre: story.genre,
            description: story.description,
            recap: story.summary,
            memory: story.memory,
            authorsNote: story.authorsNote,
            systemPrompt:
              story.systemPrompt === null || story.systemPrompt.trim() === ""
                ? { text: DEFAULT_NARRATOR_PROMPT, isDefault: true }
                : { text: story.systemPrompt, isDefault: false },
            lore: lore.map((entry) => ({
              id: entry.id,
              name: entry.name,
              keys: entry.keys,
              origin: entry.origin ?? "writer",
              npc: entry.npc,
              enabled: entry.enabled,
              alwaysActive: entry.alwaysActive,
            })),
            features: story.features,
            firstPosition: bounds.empty ? -1 : bounds.first,
            lastPosition: bounds.empty ? -1 : bounds.last,
            counts: {
              passages,
              images: story.images.length,
              lore: lore.length,
              words: story.wordCount,
            },
            generation: {
              profile: profile?.name ?? null,
              model: story.settings.modelId,
              thinking: story.settings.thinking,
              contextWindow: story.settings.contextWindow,
              loreBudgetPercent: story.settings.loreBudget,
              temperature: story.settings.temperature,
            },
          }
        )
      })
  )
}
