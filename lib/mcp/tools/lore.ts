// lore_get + lore_write — the lorebook's two MCP entry points. Writes call
// lib/services/lorebook.ts, the same service behind the UI's own editor, so
// create/update behavior (validation, the bus commit) cannot drift from it.
//
// Two tools in one file because they share one table and one shape. They
// register separately so each keeps its place in the global ordering: lore_get
// sits with the reads, lore_write with the writes.
import { z } from "zod"

import {
  getLorebookEntry,
  getStoryTitle,
  listLorebookEntries,
} from "@/lib/db/queries"
import {
  runTool,
  structured,
  ToolInputError,
  type RegisterTool,
} from "@/lib/mcp/helpers"
import { NO_ORIGIN } from "@/lib/services/context"
import {
  createLorebookEntry,
  updateLorebookEntry,
} from "@/lib/services/lorebook"
import { LOREBOOK_CATEGORIES } from "@/lib/types"
import type { LorebookCategory, NewLorebookEntry } from "@/lib/types"

/**
 * The closed set, straight off the app's own list so the two cannot drift.
 * The column is plain text with no CHECK constraint and MCP is the only writer
 * that does not already map onto the union, so this is the constraint on
 * WRITES: an off-union category persists fine and then matches no chip in the
 * lorebook UI, visible under "All" and nowhere else.
 *
 * Reads stay a plain string — see `loreEntry.category`. Tightening those too
 * would stop a row written before this existed from being read at all.
 */
const categoryValues = LOREBOOK_CATEGORIES.map((entry) => entry.value) as [
  LorebookCategory,
  ...LorebookCategory[],
]
const category = z.enum(categoryValues)

const loreEntry = z.object({
  id: z.string(),
  name: z.string(),
  // Deliberately NOT the enum, though writes are. The column is free text with
  // no CHECK, so rows predating the enum can hold anything — and validating
  // reads against the closed set would make exactly that data unreadable,
  // turning a stale value into a lore entry nobody can open. Strict in what we
  // accept, permissive in what we return.
  category: z
    .string()
    .describe(`Normally one of: ${categoryValues.join(", ")}.`),
  keys: z
    .array(z.string())
    .describe("Words that trigger this entry into context."),
  content: z.string(),
  priority: z
    .number()
    .int()
    .describe("Higher wins when the lore budget is tight."),
  npc: z.boolean(),
  origin: z.enum(["auto", "writer"]),
  autoUpdate: z.boolean(),
  wholeWord: z.boolean(),
  enabled: z.boolean(),
  alwaysActive: z.boolean().describe("Rides every generation, trigger or not."),
})

/* --------------------------------- read ---------------------------------- */

const getInput = z.object({
  storyId: z.string(),
  id: z.string().optional().describe("Entry id. Give this or name."),
  name: z.string().optional().describe("Exact entry name, if you have no id."),
})

export const registerLoreGet: RegisterTool = (server) => {
  server.registerTool(
    "lore_get",
    {
      title: "Read lore entry",
      description:
        "Full content of one lorebook entry, by id or exact name. story_map lists names and trigger keys; this is how you read a body.",
      inputSchema: getInput,
      outputSchema: loreEntry,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) =>
      runTool("lore_get", async () => {
        if (args.id === undefined && args.name === undefined)
          throw new ToolInputError("Give id or name.")

        const entry = args.id
          ? await getLorebookEntry(args.id)
          : ((await listLorebookEntries(args.storyId)).find(
              (row) => row.name === args.name
            ) ?? null)

        // A found-by-id entry must still belong to this story: `id` alone is
        // not story-scoped in the table, so a foreign id must read as "not
        // found" rather than leak another story's lore.
        if (entry === null || entry.storyId !== args.storyId)
          throw new ToolInputError(
            args.id
              ? `No lore entry with id ${args.id} in this story.`
              : `No lore entry named "${args.name}". Call story_map for the index.`
          )

        return structured(
          `${entry.name} · ${entry.category} · ${entry.keys.length} key${entry.keys.length === 1 ? "" : "s"}`,
          {
            id: entry.id,
            name: entry.name,
            category: entry.category,
            keys: entry.keys,
            content: entry.content,
            priority: entry.priority,
            npc: entry.npc,
            origin: entry.origin ?? "writer",
            autoUpdate: entry.autoUpdate ?? false,
            wholeWord: entry.wholeWord ?? false,
            enabled: entry.enabled,
            alwaysActive: entry.alwaysActive,
          }
        )
      })
  )
}

/* --------------------------------- write --------------------------------- */

const writeInput = z.object({
  storyId: z.string(),
  id: z
    .string()
    .optional()
    .describe("Omit to create; give it to update in place."),
  name: z.string().optional().describe("Required when creating."),
  category: category.optional().describe("Defaults to concept on create."),
  keys: z
    .array(z.string())
    .optional()
    .describe(
      'Trigger words. Replaces the whole list. Without wholeWord, matching uses case-insensitive substrings: "she" fires inside "shelf" and "ashes", so short or common keys pull the entry into nearly every generation and crowd out the lore that matters. Prefer distinctive multi-character names and phrases.'
    ),
  content: z.string().optional(),
  priority: z.number().int().optional(),
  npc: z
    .boolean()
    .optional()
    .describe(
      "Opt this character into living-world memory. Defaults to false."
    ),
  autoUpdate: z
    .boolean()
    .optional()
    .describe("Allow automatic updates when this story uses Auto-cards."),
  wholeWord: z
    .boolean()
    .optional()
    .describe("Require word boundaries for keys. Defaults to false."),
  enabled: z.boolean().optional(),
  alwaysActive: z.boolean().optional(),
})

const writeOutput = z.object({
  id: z.string(),
  name: z.string(),
  autoUpdate: z.boolean(),
  wholeWord: z.boolean(),
  created: z.boolean().describe("False when an existing entry was updated."),
  changed: z.array(z.string()).describe("Fields this call actually moved."),
})

/** The optional fields a create can set; `name` is always set, so it is not here. */
const CREATE_FIELDS = [
  "category",
  "keys",
  "content",
  "priority",
  "npc",
  "autoUpdate",
  "wholeWord",
  "enabled",
  "alwaysActive",
] as const

/** Same-value array check — a `keys` list unchanged in substance is not a change. */
function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

export const registerLoreWrite: RegisterTool = (server) => {
  server.registerTool(
    "lore_write",
    {
      title: "Write lore entry",
      description:
        "Create or update one lorebook entry. Omit id to create, give id to update — only the fields you pass change. Editing an automatic card’s name, category, keys or content makes it writer-owned and preserves it across undo. Set autoUpdate to false to stop further revisions.",
      inputSchema: writeInput,
      outputSchema: writeOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) =>
      runTool("lore_write", async () => {
        if (args.id !== undefined) {
          const existing = await getLorebookEntry(args.id)
          if (existing === null || existing.storyId !== args.storyId)
            throw new ToolInputError(
              `No lore entry with id ${args.id} in this story.`
            )

          const patch: Partial<NewLorebookEntry> = {}
          const changed: string[] = []

          if (args.name !== undefined && args.name.trim() !== existing.name) {
            const name = args.name.trim()
            if (name === "") throw new ToolInputError("name cannot be blank.")
            patch.name = name
            changed.push("name")
          }
          if (
            args.category !== undefined &&
            args.category !== existing.category
          ) {
            patch.category = args.category
            changed.push("category")
          }
          if (args.keys !== undefined && !sameKeys(args.keys, existing.keys)) {
            patch.keys = args.keys
            changed.push("keys")
          }
          if (args.content !== undefined && args.content !== existing.content) {
            patch.content = args.content
            changed.push("content")
          }
          if (
            args.priority !== undefined &&
            args.priority !== existing.priority
          ) {
            patch.priority = args.priority
            changed.push("priority")
          }
          if (args.npc !== undefined && args.npc !== existing.npc) {
            patch.npc = args.npc
            changed.push("npc")
          }
          if (args.enabled !== undefined && args.enabled !== existing.enabled) {
            patch.enabled = args.enabled
            changed.push("enabled")
          }
          if (
            args.alwaysActive !== undefined &&
            args.alwaysActive !== existing.alwaysActive
          ) {
            patch.alwaysActive = args.alwaysActive
            changed.push("alwaysActive")
          }

          for (const field of ["autoUpdate", "wholeWord"] as const) {
            if (
              args[field] !== undefined &&
              args[field] !== (existing[field] ?? false)
            ) {
              patch[field] = args[field]
              changed.push(field)
            }
          }

          let saved = existing
          if (changed.length > 0) {
            const result = await updateLorebookEntry(
              { id: args.id, patch },
              NO_ORIGIN
            )
            if (!result.ok) throw new ToolInputError(result.error)
            saved = result.data.record
          }

          return structured(
            changed.length > 0
              ? `updated "${patch.name ?? existing.name}" · ${changed.length} field${changed.length === 1 ? "" : "s"}`
              : `no change · "${existing.name}"`,
            {
              id: args.id,
              name: patch.name ?? existing.name,
              autoUpdate: saved.autoUpdate ?? false,
              wholeWord: saved.wholeWord ?? false,
              created: false,
              changed,
            }
          )
        }

        const name = args.name?.trim() ?? ""
        if (name === "")
          throw new ToolInputError("name is required to create a lore entry.")

        // The update branch gets this from the entry it loaded; create has
        // nothing to check against, and story_id is a foreign key — an unknown
        // id would surface as the opaque "the server logged the reason" line
        // instead of something the model can correct.
        if ((await getStoryTitle(args.storyId)) === null) {
          throw new ToolInputError(
            `No story with id ${args.storyId}. Call list_stories for valid ids.`
          )
        }

        const result = await createLorebookEntry(
          {
            storyId: args.storyId,
            name,
            category: args.category ?? "concept",
            keys: args.keys ?? [],
            content: args.content ?? "",
            priority: args.priority ?? 50,
            npc: args.npc ?? false,
            autoUpdate: args.autoUpdate ?? false,
            wholeWord: args.wholeWord ?? false,
            enabled: args.enabled ?? true,
            alwaysActive: args.alwaysActive ?? false,
          },
          NO_ORIGIN
        )
        if (!result.ok) throw new ToolInputError(result.error)

        // Only what the caller actually set. On a create everything "changed"
        // by definition, so listing the defaulted fields too says nothing —
        // this is the list of what the model chose, next to the defaults it
        // accepted.
        const set = CREATE_FIELDS.filter((field) => args[field] !== undefined)

        return structured(`created "${name}"`, {
          id: result.data.record.id,
          name,
          autoUpdate: result.data.record.autoUpdate ?? false,
          wholeWord: result.data.record.wholeWord ?? false,
          created: true,
          changed: ["name", ...set],
        })
      })
  )
}
