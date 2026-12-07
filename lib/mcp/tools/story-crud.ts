// lib/mcp/tools/story-crud.ts — create_story + duplicate_story + update_story
// + delete_story.
//
// Four tools in one file because they are one table's lifecycle. They
// register separately so each keeps its place in the global ordering. All
// four call lib/services/stories.ts (and profiles.ts, for the profile a story
// follows), the same services behind the UI's own actions, so revalidation and
// the sync bus stay identical to what the UI produces — this module never
// opens Drizzle for a write.
import { z } from "zod"

import {
  countLivePassages,
  getStoryFeatures,
  getStoryTitle,
  listModelProfiles,
} from "@/lib/db/queries"
import {
  acceptedContent,
  inputRequired,
  inputResponse,
  type CallToolResult,
} from "@modelcontextprotocol/server"

import { loadModelCatalog } from "@/lib/generation/models"
import {
  ToolInputError,
  line,
  plural,
  runTool,
  structured,
  type RegisterTool,
  type RequestStatePayload,
} from "@/lib/mcp/helpers"
import {
  checkModel,
  findProfile,
  passedKeys,
  storySettingsFields,
  toSettingsPatch,
} from "@/lib/mcp/model-settings"
import { NO_ORIGIN } from "@/lib/services/context"
import { setStoryProfile } from "@/lib/services/profiles"
import {
  createStory,
  customizeGenerationSettings,
  deleteStory,
  duplicateStory,
  updateGenerationSettings,
  updateStoryMeta,
} from "@/lib/services/stories"
import {
  PACING_MAX_CHARS,
  type StoryFeatures,
} from "@/lib/services/world.schema"
import {
  duplicateScopes,
  type UpdateGenerationSettingsInput,
  type UpdateStoryMetaInput,
} from "@/lib/services/stories.schema"

/* -------------------------------- create --------------------------------- */

/**
 * The story metadata both tools accept, declared once so the two cannot
 * drift. They did: create took `systemPrompt` but not `authorsNote`, update
 * took `authorsNote` but not `systemPrompt`, so neither could set both and a
 * story's system prompt could never be changed after creation. No field here
 * is settable at one moment and not the other.
 */
const metaFields = {
  description: z
    .string()
    .optional()
    .describe("One or two lines about the premise."),
  genre: z.string().optional(),
  memory: z
    .string()
    .optional()
    .describe(
      "Always-on facts prepended to every generation. Pass an empty string to clear."
    ),
  authorsNote: z
    .string()
    .optional()
    .describe(
      "What the story should bring up soon: a plot thread to pick up, a character's current aim, an event on its way, a detail that should resurface. It sits just before the newest paragraph and the narrator is told to follow it, so it outranks the narrator prompt. Never put rules about how to write here, such as pacing, prose style, length or what every paragraph must do; those belong in systemPrompt. Pass an empty string to clear."
    ),
  systemPrompt: z
    .string()
    .optional()
    .describe(
      "The narrator prompt: how this story is written, such as voice, pacing and prose style. Rules about writing go here, not in authorsNote. It replaces the whole prompt, so when changing an existing story, start from story_map's systemPrompt.text and send it back with your change. The rules for reading the context and taking turns are always sent after it. Pass an empty string to go back to following the app default."
    ),
}

/** The keys of {@link metaFields}, for building a patch from either tool. */
const META_FIELDS = Object.keys(metaFields) as (keyof typeof metaFields)[]

const createInput = z.object({
  title: z.string().min(1),
  ...metaFields,
})

const createOutput = z.object({
  id: z.string(),
  title: z.string(),
})

export const registerCreateStory: RegisterTool = (server) => {
  server.registerTool(
    "create_story",
    {
      title: "Create story",
      description:
        "Start a new, empty story, configured in one call — it takes the same metadata fields as update_story. Returns its id; follow with write to put the first passage in. Synced to open browsers.",
      inputSchema: createInput,
      outputSchema: createOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) =>
      runTool("create_story", async () => {
        const created = await createStory({ title: args.title }, NO_ORIGIN)
        if (!created.ok) throw new ToolInputError(created.error)
        const { id } = created.data

        // createStory only takes a title — everything else the model may have
        // passed is a metadata patch applied right after, same as the UI would
        // do by creating then editing. Skipped entirely when nothing else was
        // given, so a bare create_story stays a single write.
        const patch: UpdateStoryMetaInput["patch"] = {}
        for (const field of META_FIELDS) {
          const value = args[field]
          if (value !== undefined) patch[field] = value
        }
        if (Object.keys(patch).length > 0) {
          const patched = await updateStoryMeta({ id, patch }, NO_ORIGIN)
          if (!patched.ok) throw new ToolInputError(patched.error)
        }

        return structured(line(`created "${args.title}"`, id), {
          id,
          title: args.title,
        })
      })
  )
}

/* ------------------------------- duplicate ------------------------------- */

const duplicateInput = z.object({
  storyId: z.string(),
  title: z
    .string()
    .min(1)
    .optional()
    .describe('Title for the copy. Default: the original\'s, plus " (copy)".'),
  scope: z
    .enum(duplicateScopes)
    .optional()
    .describe(
      '"opening" keeps only the first passage and resets the living world (clock at zero, no NPC minds or memories), to replay the setup with the same lore and settings. "full" also copies the world. Default "full".'
    ),
})

const duplicateOutput = z.object({
  id: z.string(),
  title: z.string(),
  sourceId: z.string(),
})

export const registerDuplicateStory: RegisterTool = (server) => {
  server.registerTool(
    "duplicate_story",
    {
      title: "Duplicate story",
      description:
        "Copy a story — its live manuscript (or just its opening), lore, settings and living world — into a new story, to branch it or replay it without touching the original. Images, recaps and undo history stay behind. Returns the copy's id.",
      inputSchema: duplicateInput,
      outputSchema: duplicateOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) =>
      runTool("duplicate_story", async () => {
        const copied = await duplicateStory(
          { id: args.storyId, title: args.title, scope: args.scope },
          NO_ORIGIN
        )
        if (!copied.ok) throw new ToolInputError(copied.error)
        const { id, record } = copied.data

        return structured(line(`duplicated as "${record.title}"`, id), {
          id,
          title: record.title,
          sourceId: args.storyId,
        })
      })
  )
}

/* -------------------------------- update --------------------------------- */

/** What `profile` accepts, besides an id or a name, to leave every profile. */
const CUSTOM = "custom"

// No defaults here, unlike storyFeatures: an omitted field must mean "keep",
// or turning the world off would also blank its pacing rules.
const featuresPatch = z.object({
  world: z
    .object({
      enabled: z.boolean().optional(),
      pacing: z
        .string()
        .max(PACING_MAX_CHARS, "Pacing rules are too long.")
        .optional()
        .describe("Rules the story clock follows, in plain prose."),
    })
    .optional()
    .describe("Living world: NPC memory and a story clock."),
})

/** Lays a features patch over the stored features, field by field. */
function mergeFeatures(
  current: StoryFeatures,
  patch: z.infer<typeof featuresPatch>
): StoryFeatures {
  if (!patch.world) return current
  const world = current.world ?? { enabled: false, pacing: "" }
  return {
    ...current,
    world: {
      enabled: patch.world.enabled ?? world.enabled,
      pacing: patch.world.pacing ?? world.pacing,
    },
  }
}

const updateInput = z.object({
  storyId: z.string(),
  title: z.string().optional(),
  ...metaFields,
  features: featuresPatch
    .optional()
    .describe(
      "Per-story feature settings. Only the fields you pass change; story_map shows the current ones."
    ),
  profile: z
    .string()
    .optional()
    .describe(
      `Id or name of a profile (see the profiles tool) for the story to follow, or "${CUSTOM}" to go back to the story's own saved settings.`
    ),
  settings: z
    .object(storySettingsFields)
    .optional()
    .describe(
      `Switches the story to Custom with these fields changed. If it followed a profile, every field you leave out keeps the profile's value. Pass profile "${CUSTOM}" too to patch the story's saved custom settings instead.`
    ),
})

const updateOutput = z.object({
  id: z.string(),
  changed: z
    .array(z.string())
    .describe(
      'Fields this call actually moved. Generation settings read "settings.<field>".'
    ),
})

/**
 * Where a call leaves the story's settings: following a named profile, back
 * on its saved Custom settings, or detached with a patch. Null when the call
 * did not touch generation at all.
 */
type GenerationMove =
  | { kind: "follow"; profileId: string; name: string }
  | { kind: "custom"; patch: UpdateGenerationSettingsInput["patch"] | null }
  | { kind: "detach"; patch: UpdateGenerationSettingsInput["patch"] }
  | null

/**
 * Resolves and checks the generation half of an update before anything is
 * written, so a bad profile name or model id cannot leave the metadata half
 * applied.
 */
async function planGenerationMove(
  profile: string | undefined,
  settings: z.infer<typeof updateInput>["settings"]
): Promise<GenerationMove> {
  const patch = settings ? toSettingsPatch(settings) : {}
  const patched = Object.keys(patch).length > 0
  if (patch.modelId !== undefined) {
    checkModel(await loadModelCatalog(), patch.modelId)
  }

  if (profile === undefined) {
    return patched ? { kind: "detach", patch } : null
  }
  if (profile.trim().toLowerCase() === CUSTOM) {
    return { kind: "custom", patch: patched ? patch : null }
  }
  if (patched) {
    throw new ToolInputError(
      "A story following a profile generates with the profile's settings. Pass settings without profile to switch it to Custom, or change the profile itself with save_profile."
    )
  }
  const target = findProfile(await listModelProfiles(), profile)
  return { kind: "follow", profileId: target.id, name: target.name }
}

async function applyGenerationMove(
  storyId: string,
  move: NonNullable<GenerationMove>
): Promise<void> {
  const result =
    move.kind === "detach"
      ? await customizeGenerationSettings(
          { id: storyId, patch: move.patch },
          NO_ORIGIN
        )
      : await setStoryProfile(
          {
            storyId,
            profileId: move.kind === "follow" ? move.profileId : null,
          },
          NO_ORIGIN
        )
  if (!result.ok) throw new ToolInputError(result.error)

  // Back on Custom first, so the patch lands on the settings it came back to.
  if (move.kind === "custom" && move.patch) {
    const patched = await updateGenerationSettings(
      { id: storyId, patch: move.patch },
      NO_ORIGIN
    )
    if (!patched.ok) throw new ToolInputError(patched.error)
  }
}

export const registerUpdateStory: RegisterTool = (server) => {
  server.registerTool(
    "update_story",
    {
      title: "Update story",
      description:
        "Change a story's title, description, genre, memory, author's note or system prompt — the same fields create_story takes — its features such as the living world, and which model writes it: follow a profile, or set a model and settings of its own. Only the fields you pass move. Synced to open browsers.",
      inputSchema: updateInput,
      outputSchema: updateOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      runTool("update_story", async () => {
        const { storyId, profile, settings, ...fields } = args
        const changed = [
          ...passedKeys(fields),
          ...(profile === undefined ? [] : ["profile"]),
          ...passedKeys(settings ?? {}).map((key) => `settings.${key}`),
        ]

        if (changed.length === 0) {
          throw new ToolInputError(
            `Nothing to update — pass at least one of title, ${META_FIELDS.join(", ")}, features, profile, settings.`
          )
        }

        const move = await planGenerationMove(profile, settings)

        const patch: UpdateStoryMetaInput["patch"] = {}
        if (fields.title !== undefined) patch.title = fields.title
        if (fields.features !== undefined) {
          const current = await getStoryFeatures(storyId)
          if (current === null) {
            throw new ToolInputError(`No story with id ${storyId}.`)
          }
          patch.features = mergeFeatures(current, fields.features)
        }
        for (const field of META_FIELDS) {
          const value = fields[field]
          if (value !== undefined) patch[field] = value
        }
        if (Object.keys(patch).length > 0) {
          const result = await updateStoryMeta(
            { id: storyId, patch },
            NO_ORIGIN
          )
          if (!result.ok) throw new ToolInputError(result.error)
        }
        if (move) await applyGenerationMove(storyId, move)

        return structured(
          line(
            `updated ${storyId}`,
            changed.join(", "),
            move?.kind === "follow" && `follows "${move.name}"`,
            move && move.kind !== "follow" && "Custom settings"
          ),
          { id: storyId, changed }
        )
      })
  )
}

/* -------------------------------- delete --------------------------------- */

const deleteInput = z.object({
  storyId: z.string(),
})

const deleteOutput = z.object({
  id: z.string(),
  title: z.string(),
  deleted: z
    .boolean()
    .describe("False when the writer declined the confirmation."),
})

const confirmSchema = z.object({ confirm: z.boolean() })

/**
 * Title + live passage count for the confirmation question. Two small reads
 * rather than one join: `getStoryTitle` is also the existence check, so a
 * missing story short-circuits before the count is worth asking for.
 */
async function getDeleteConfirmationInfo(
  storyId: string
): Promise<{ title: string; passageCount: number } | null> {
  const title = await getStoryTitle(storyId)
  if (title === null) return null
  return { title, passageCount: await countLivePassages(storyId) }
}

/**
 * The only multi-round-trip tool in the server, and the only one that destroys
 * anything a rewind cannot bring back.
 *
 * First call returns `inputRequired(...)` with an elicitation asking the writer
 * to confirm, plus a sealed `requestState` naming this tool, the story id and
 * its title. The client re-calls with the answer; the retry reads the sealed
 * state back, checks `tool` before trusting anything in it, and only deletes
 * when the writer accepted with `confirm: true`. Declining, cancelling, or
 * answering `confirm: false` all leave the story untouched.
 */
export const registerDeleteStory: RegisterTool = (server, deps) => {
  server.registerTool(
    "delete_story",
    {
      title: "Delete story",
      description:
        "Permanently delete a story and everything in it — passages, images, lore, recaps. Asks the writer to confirm first and does nothing until they do. Not undoable; use rewind to walk a story back instead.",
      inputSchema: deleteInput,
      outputSchema: deleteOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, ctx) =>
      runTool("delete_story", async () => {
        const state = ctx.mcpReq.requestState<RequestStatePayload>()
        // A seal is this call's own only if it names this tool AND this story:
        // only the sealed id was ever shown to the writer, so a retry that
        // swaps `args.storyId` must not ride an old confirmation.
        const sealed =
          state &&
          state.tool === "delete_story" &&
          typeof state.storyId === "string" &&
          state.storyId === args.storyId
            ? { storyId: state.storyId, title: state.title }
            : null
        const answer = acceptedContent(
          ctx.mcpReq.inputResponses,
          "confirm",
          confirmSchema
        )

        // Round 2, refused. `acceptedContent` collapses decline, cancel and
        // "not asked yet" into undefined, so the raw view is the only thing
        // that tells them apart — and it has to, because a decline that fell
        // through to round 1 would re-ask the writer the same destructive
        // question on every "no" until the round cap turned it into an error.
        const view = inputResponse(ctx.mcpReq.inputResponses, "confirm")
        if (sealed && view.kind === "elicit" && view.action !== "accept") {
          return structured("Cancelled. Nothing was deleted.", {
            id: sealed.storyId,
            title: typeof sealed.title === "string" ? sealed.title : "",
            deleted: false,
          })
        }

        // Round 1 — no seal of this call's own, or one whose answer has not
        // arrived (or arrived malformed): ask.
        if (!sealed || !answer) {
          const info = await getDeleteConfirmationInfo(args.storyId)
          if (!info) {
            throw new ToolInputError(`No story with id ${args.storyId}.`)
          }
          // `runTool`'s body is typed `() => Promise<CallToolResult>` — it
          // knows nothing about the multi-round-trip result, only the every-
          // -other-tool one. `registerTool`'s own handler type is the wider
          // `CallToolResult | InputRequiredResult` (see ToolCallback in the
          // SDK's .d.mts), which is what actually reaches the wire; this cast
          // just gets past the narrower type runTool was written against.
          return inputRequired({
            inputRequests: {
              confirm: inputRequired.elicit({
                message: `Delete "${info.title}" (${plural(info.passageCount, "passage")})? This cannot be undone.`,
                requestedSchema: confirmSchema,
              }),
            },
            requestState: await deps.mintRequestState(
              {
                tool: "delete_story",
                storyId: args.storyId,
                title: info.title,
              },
              ctx
            ),
          }) as unknown as CallToolResult
        }

        // Everything below acts on the sealed id, not the retry's argument:
        // the id in the seal is the one the writer was asked about.
        const storyId = sealed.storyId
        const title = typeof sealed.title === "string" ? sealed.title : ""

        // Accepted, but answered "no" — the client rendered the boolean
        // rather than a decline button. Same outcome.
        if (!answer.confirm) {
          return structured("Cancelled. Nothing was deleted.", {
            id: storyId,
            title,
            deleted: false,
          })
        }

        const result = await deleteStory({ id: storyId }, NO_ORIGIN)
        if (!result.ok) throw new ToolInputError(result.error)

        return structured(line(`deleted "${title}"`, storyId), {
          id: storyId,
          title,
          deleted: true,
        })
      })
  )
}
