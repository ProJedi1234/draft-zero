// lib/services/stories.ts — Story rows: the library page read and every write
// to the stories table itself, callable from a server action, a route handler
// or an MCP tool alike.
import "server-only"

import { and, asc, eq, isNull, sql } from "drizzle-orm"

import {
  atmosphereEpoch,
  projectAtmospheres,
  usesEngineAtmosphere,
  withAtmosphereEpoch,
} from "@/lib/db/atmosphere"
import { getDb, type DrizzleDb, type DrizzleTx } from "@/lib/db/client"
import { nextStoryPosition } from "@/lib/db/entry-writes"
import { toProfileSettings } from "@/lib/db/mappers"
import {
  getAppSettings,
  getGenerationBaseline,
  listStories,
  listStoryRecords,
  STORY_PAGE_SIZE,
  type StoryPage,
} from "@/lib/db/queries"
import {
  lorebookEntries,
  loreDismissals,
  lorePasses,
  loreRevisions,
  modelProfiles,
  stories,
  storyEntries,
  storyModules,
  type StoryRow,
  worldPatches,
} from "@/lib/db/schema"
import { storyVersionBump } from "@/lib/db/story-version"
import { copyEngineState } from "@/lib/generation/engine/state/storage"
import { listOllamaChatModels } from "@/lib/generation/ollama"
import { discardStoryRun } from "@/lib/generation/live"
import {
  customColumnsFromSettings,
  resolveProfileSettings,
} from "@/lib/generation/resolve"
import { discardStoryDeriveRun } from "@/lib/images/derive-run"
import { discardStoryImageRun } from "@/lib/images/live"
import { copyLoreRevisions } from "@/lib/lore/copy"
import { DEFAULT_GENERATION_SETTINGS } from "@/lib/mock-data"
import { copyWorldPatches } from "@/lib/world/copy"
import { parseStoryFeatures } from "@/lib/world/features"
import { storyFeatures } from "@/lib/services/world.schema"
import {
  commitChange,
  commitStoryDelete,
  commitStoryUpsert,
} from "@/lib/services/commit"
import type { ServiceContext } from "@/lib/services/context"
import { fail, ok, parseInput, type ServiceResult } from "@/lib/services/result"
import {
  createStoryInput,
  deleteStoryInput,
  duplicateStoryInput,
  loadStoryPageInput,
  setStoryImageModelInput,
  setStoryTintAutoInput,
  updateGenerationSettingsInput,
  updateStoryMetaInput,
  updateStoryTintInput,
  type CreateStoryInput,
  type DeleteStoryInput,
  type DuplicateStoryInput,
  type LoadStoryPageInput,
  type SetStoryImageModelInput,
  type SetStoryTintAutoInput,
  type UpdateGenerationSettingsInput,
  type UpdateStoryMetaInput,
  type UpdateStoryTintInput,
} from "@/lib/services/stories.schema"
import { toStoryRecord, type StoryRecord } from "@/lib/store/records"
import { clampLoreBudget, isLocalModelId } from "@/lib/types"

/**
 * Keep the written metadata and version from RETURNING. The manuscript read
 * supplies the word count and, at the same version, the effective engine tint.
 */
async function recordFor(row: StoryRow): Promise<StoryRecord> {
  const [counted] = await listStoryRecords({ storyId: row.id })
  const record = toStoryRecord(row, counted?.row.wordCount ?? 0)
  if (usesEngineAtmosphere(row) && counted?.version === row.updatedAt) {
    record.tintHue = counted.row.tintHue
    record.tintStrength = counted.row.tintStrength
  }
  return record
}

/** pg 23505, anywhere on the cause chain drizzle wraps driver errors in. */
function isUniqueViolation(error: unknown): boolean {
  let cursor: unknown = error
  for (
    let depth = 0;
    depth < 5 && cursor !== null && cursor !== undefined;
    depth++
  ) {
    if (
      typeof cursor === "object" &&
      (cursor as { code?: unknown }).code === "23505"
    ) {
      return true
    }
    cursor = (cursor as { cause?: unknown }).cause
  }
  return false
}

/**
 * One window of the library, newest first, optionally narrowed by a search.
 * A read, so it takes no context: nothing is published.
 */
export async function loadStoryPage(
  raw: LoadStoryPageInput
): Promise<ServiceResult<StoryPage>> {
  const parsed = parseInput(loadStoryPageInput, raw)
  if (!parsed.ok) return parsed
  const input = parsed.data

  const page = await listStories({
    limit: STORY_PAGE_SIZE,
    offset: input.offset,
    query: input.query,
  })
  return ok(page)
}

/**
 * Creates a story with title "Untitled Story" (or given), empty text fields,
 * following the default profile.
 *
 * The inline settings columns are the story's CUSTOM memory, not its effective
 * settings, so they start from DEFAULT_GENERATION_SETTINGS rather than from the
 * profile: a copy of the profile here would be a snapshot that later edits to
 * the profile could not move, and profile code does not write these columns.
 */
export async function createStory(
  raw: CreateStoryInput,
  ctx: ServiceContext
): Promise<ServiceResult<{ id: string; record: StoryRecord }>> {
  const parsed = parseInput(createStoryInput, raw)
  if (!parsed.ok) return parsed
  const input = parsed.data

  const db = await getDb()
  const appSettings = await getAppSettings()
  const now = new Date().toISOString()
  const title = input.title?.trim() || "Untitled Story"
  const id = input.id ?? crypto.randomUUID()

  let inserted: StoryRow | undefined
  try {
    ;[inserted] = await db
      .insert(stories)
      .values({
        id,
        title,
        description: "",
        genre: "",
        memory: "",
        authorsNote: "",
        // null, not "": new stories track the built-in narrator prompt.
        systemPrompt: null,
        // The default profile, which supersedes the app's default model/thinking
        // pair — those columns are still on disk but nothing reads them now
        // except the one-time seed in getAppSettings.
        profileId: appSettings.defaultProfileId,
        modelId: DEFAULT_GENERATION_SETTINGS.modelId,
        thinking: DEFAULT_GENERATION_SETTINGS.thinking,
        // Auto: a new story has no reason to pin one provider of its model.
        providerTag: null,
        temperature: DEFAULT_GENERATION_SETTINGS.temperature,
        topP: DEFAULT_GENERATION_SETTINGS.topP,
        contextWindow: DEFAULT_GENERATION_SETTINGS.contextWindow,
        frequencyPenalty: DEFAULT_GENERATION_SETTINGS.frequencyPenalty,
        presencePenalty: DEFAULT_GENERATION_SETTINGS.presencePenalty,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
  } catch (error) {
    // The client-minted id is the idempotency key: a create whose response was
    // lost is retried with the same id, so its own primary key collision means
    // the first attempt committed — and published — already. Confirm it.
    if (!isUniqueViolation(error) || input.id === undefined) throw error
    const existing = await listStoryRecords({ storyId: id })
    const found = existing[0]
    if (!found) throw error
    return ok({ id, record: found.row })
  }

  if (!inserted) return fail("failed", "Story could not be created.")
  const record = await recordFor(inserted)

  // Null scope, not the new id: this is a library-level write — no device can
  // be on a story that didn't exist a moment ago, and scoping it to the id
  // would strand the event if change handling ever filters by story.
  commitStoryUpsert(record, ctx.origin, null)
  return ok({ id, record })
}

/** Patch any of the story text-metadata fields. Only supplied keys are written. */
export async function updateStoryMeta(
  raw: UpdateStoryMetaInput,
  ctx: ServiceContext
): Promise<ServiceResult<{ record: StoryRecord }>> {
  const parsed = parseInput(updateStoryMetaInput, raw)
  if (!parsed.ok) return parsed
  const { id, patch } = parsed.data

  const values: Partial<typeof stories.$inferInsert> = {}
  if (patch.title !== undefined) values.title = patch.title
  if (patch.description !== undefined) values.description = patch.description
  if (patch.genre !== undefined) values.genre = patch.genre
  if (patch.memory !== undefined) values.memory = patch.memory
  if (patch.authorsNote !== undefined) values.authorsNote = patch.authorsNote
  if (patch.summarize !== undefined) values.summarize = patch.summarize
  if (patch.systemPrompt !== undefined) {
    // Blank means "no override" — stored as NULL so the story keeps following
    // the built-in prompt as it changes, rather than freezing an empty string.
    const trimmed = patch.systemPrompt?.trim() ?? ""
    values.systemPrompt = trimmed === "" ? null : patch.systemPrompt
  }

  const db = await getDb()
  const update = async (handle: DrizzleDb | DrizzleTx) => {
    const [row] = await handle
      .update(stories)
      .set({ ...values, updatedAt: storyVersionBump(new Date().toISOString()) })
      .where(eq(stories.id, id))
      .returning()
    return row
  }
  const featuresPatch = patch.features
  const enginePatch = featuresPatch?.engine
  const agentModel = enginePatch?.agentModelId
  if (agentModel && isLocalModelId(agentModel)) {
    const installed = await listOllamaChatModels({ localOnly: true })
    if (!installed.some((model) => model.id === agentModel)) {
      return fail(
        "invalid",
        "Choose an installed local Ollama model for the story agent."
      )
    }
  }
  const updated =
    featuresPatch === undefined
      ? await update(db)
      : await db.transaction(async (tx) => {
          const [row] = await tx
            .select()
            .from(stories)
            .where(eq(stories.id, id))
            .for("update")
          if (!row) return undefined

          const current = parseStoryFeatures(row.featuresJson)
          const merged = storyFeatures.parse({
            world:
              featuresPatch.world === undefined
                ? current.world
                : { ...current.world, ...featuresPatch.world },
            cards:
              featuresPatch.cards === undefined
                ? current.cards
                : { ...current.cards, ...featuresPatch.cards },
            engine:
              enginePatch === undefined
                ? current.engine
                : {
                    enabled: enginePatch.enabled ?? current.engine?.enabled,
                    agentModelId:
                      enginePatch.agentModelId === undefined
                        ? current.engine?.agentModelId
                        : enginePatch.agentModelId,
                  },
          })
          if (merged.cards?.enabled && !current.cards?.enabled) {
            values.cardsSincePosition = (await nextStoryPosition(tx, id)) - 1
          }
          values.featuresJson = JSON.stringify(merged)
          let epoch = atmosphereEpoch(row.featuresJson)
          if (usesEngineAtmosphere(row) && !merged.engine?.enabled) {
            const [visible] = await projectAtmospheres(tx, [row])
            values.tintHue = visible!.tintHue
            values.tintStrength = visible!.tintStrength
            epoch = crypto.randomUUID()
          }
          if (epoch) {
            values.featuresJson = withAtmosphereEpoch(
              values.featuresJson,
              epoch
            )
          }
          return update(tx)
        })

  if (!updated) return fail("not_found", "Story not found.")

  const record = await recordFor(updated)
  commitStoryUpsert(record, ctx.origin)
  return ok({ record })
}

/**
 * Set (or clear) the story's atmosphere.
 *
 * Validated here rather than trusted from the client, because these two numbers
 * are interpolated straight into a stylesheet the browser will run — see
 * StoryTint. A hue outside 0..359 or a strength outside 0..1 is clamped rather
 * than rejected: they are a swatch and a slider, and there is no writer-visible
 * failure that "your colour was 400 degrees" would explain.
 *
 * `patch.auto` false is what the swatch row passes, because a colour chosen by
 * hand is a decision and not a starting point.
 */
export async function updateStoryTint(
  raw: UpdateStoryTintInput,
  ctx: ServiceContext
): Promise<ServiceResult<{ record: StoryRecord }>> {
  const parsed = parseInput(updateStoryTintInput, raw)
  if (!parsed.ok) return parsed
  const { id, patch } = parsed.data

  const hue =
    patch.hue === null || !Number.isFinite(patch.hue)
      ? null
      : ((Math.round(patch.hue) % 360) + 360) % 360
  const strength =
    patch.strength === undefined || !Number.isFinite(patch.strength)
      ? undefined
      : Math.min(1, Math.max(0, patch.strength))

  const db = await getDb()
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(stories)
      .where(eq(stories.id, id))
      .for("update")
    if (!row) return undefined
    const overrides = await pinEngineTint(tx, row)
    const [changed] = await tx
      .update(stories)
      .set({
        ...overrides,
        tintHue: hue,
        ...(strength === undefined ? {} : { tintStrength: strength }),
        ...(patch.auto === undefined ? {} : { tintAuto: patch.auto }),
        updatedAt: storyVersionBump(new Date().toISOString()),
      })
      .where(eq(stories.id, id))
      .returning()
    return changed
  })

  if (!updated) return fail("not_found", "Story not found.")

  const record = await recordFor(updated)
  commitStoryUpsert(record, ctx.origin)
  return ok({ record })
}

/**
 * Hand the tint back to the model, or take it away again.
 *
 * Its own operation rather than a field on updateStoryTint's patch because
 * turning Auto back on deliberately writes NOTHING else: the story keeps
 * whatever colour it is wearing until the next post-turn check decides the
 * scene has moved. Clearing the hue here would flash the room grey in between,
 * which is not what "let it choose" should look like.
 */
export async function setStoryTintAuto(
  raw: SetStoryTintAutoInput,
  ctx: ServiceContext
): Promise<ServiceResult<{ record: StoryRecord }>> {
  const parsed = parseInput(setStoryTintAutoInput, raw)
  if (!parsed.ok) return parsed
  const { id, auto } = parsed.data

  const db = await getDb()
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(stories)
      .where(eq(stories.id, id))
      .for("update")
    if (!row) return undefined
    const overrides = auto ? {} : await pinEngineTint(tx, row)
    const [changed] = await tx
      .update(stories)
      .set({
        ...overrides,
        tintAuto: auto,
        updatedAt: storyVersionBump(new Date().toISOString()),
      })
      .where(eq(stories.id, id))
      .returning()
    return changed
  })

  if (!updated) return fail("not_found", "Story not found.")

  const record = await recordFor(updated)
  commitStoryUpsert(record, ctx.origin)
  return ok({ record })
}

async function pinEngineTint(tx: DrizzleTx, row: StoryRow) {
  if (!usesEngineAtmosphere(row)) return {}
  const [visible] = await projectAtmospheres(tx, [row])
  return {
    featuresJson: withAtmosphereEpoch(row.featuresJson, crypto.randomUUID()),
    tintHue: visible!.tintHue,
    tintStrength: visible!.tintStrength,
  }
}

/**
 * Copies a story (entries + lorebook + settings + living world), title
 * suffixed " (copy)", fresh ids/timestamps. Scope "opening" copies only the
 * first live passage and starts the world fresh: clock at zero, no memories.
 */
export async function duplicateStory(
  raw: DuplicateStoryInput,
  ctx: ServiceContext
): Promise<ServiceResult<{ id: string; record: StoryRecord }>> {
  const parsed = parseInput(duplicateStoryInput, raw)
  if (!parsed.ok) return parsed
  const { id, scope } = parsed.data

  const db = await getDb()
  const copyId = parsed.data.copyId ?? crypto.randomUUID()

  let copy: StoryRow | undefined
  try {
    // One repeatable-read transaction, so every read sees the same snapshot
    // (an edit landing between them would fold to a world that never existed)
    // and a failure part-way leaves no half-copy for a copyId retry to accept.
    const result = await db.transaction(
      async (tx): Promise<ServiceResult<StoryRow | undefined>> => {
        const [source] = await tx
          .select()
          .from(stories)
          .where(eq(stories.id, id))
          .limit(1)
        if (!source) return fail("not_found", "Story not found.")

        // Only the manuscript as it currently reads gets copied: deleted
        // passages and the inactive alternative takes belong to the original's
        // history, and the copy is deliberately given none. Copying them would
        // be worse than useless — with no ops to explain them they would have
        // to land as ordinary active passages, so every retried block would
        // appear twice.
        const liveEntries = tx
          .select()
          .from(storyEntries)
          .where(
            and(
              eq(storyEntries.storyId, id),
              isNull(storyEntries.deletedAt),
              eq(storyEntries.isActive, true)
            )
          )
          .orderBy(asc(storyEntries.position))
        const entries = await (scope === "opening"
          ? liveEntries.limit(1)
          : liveEntries)
        const lore = await tx
          .select()
          .from(lorebookEntries)
          .where(eq(lorebookEntries.storyId, id))
        const revisions = await tx
          .select()
          .from(loreRevisions)
          .where(eq(loreRevisions.storyId, id))
        const passes = await tx
          .select()
          .from(lorePasses)
          .where(eq(lorePasses.storyId, id))
        const dismissals = await tx
          .select()
          .from(loreDismissals)
          .where(eq(loreDismissals.storyId, id))
        // An opening copy replays the setup, so it keeps no world patches, not
        // even the NULL-anchored ones set before the first generated passage.
        const patches =
          scope === "opening"
            ? []
            : await tx
                .select()
                .from(worldPatches)
                .where(eq(worldPatches.storyId, id))

        const now = new Date().toISOString()
        // actionKind/inputText travel with the copy: a player turn in the
        // original is still a player turn here, and dropping the pair would
        // silently demote every Say and Do in the copy to un-re-editable prose.
        const entryIds = new Map<string, string>()
        const entryRows = entries.map((entry, index) => {
          // Each copied passage opens a fresh one-take slot named after itself.
          // The original's variant groups are not carried over: their other
          // takes were left behind, so a shared group id would describe a slot
          // that no longer has anything else in it.
          const entryId = crypto.randomUUID()
          entryIds.set(entry.id, entryId)
          return {
            id: entryId,
            storyId: copyId,
            position: index,
            variantGroupId: entryId,
            variantIndex: 0,
            isActive: true,
            source: entry.source,
            text: entry.text,
            actionKind: entry.actionKind,
            inputText: entry.inputText,
            createdAt: now,
          }
        })
        // The lorebook is per-story, so a copy needs its own copy of the lore.
        const loreIds = new Map<string, string>()
        const entityCopies = new Map<
          string,
          { id: string; incarnation: string }
        >()
        const copiedRevisions = new Set(
          revisions
            .filter((revision) => entryIds.has(revision.entryId))
            .map((revision) => revision.loreEntryId)
        )
        const loreRows = lore.flatMap((entry) => {
          const anchorEntryId =
            entry.anchorEntryId == null
              ? null
              : (entryIds.get(entry.anchorEntryId) ?? null)
          if (
            entry.origin === "auto" &&
            anchorEntryId === null &&
            !copiedRevisions.has(entry.id)
          )
            return []

          const loreId = crypto.randomUUID()
          const stateIncarnation = crypto.randomUUID()
          loreIds.set(entry.id, loreId)
          entityCopies.set(entry.stateIncarnation, {
            id: loreId,
            incarnation: stateIncarnation,
          })
          return [
            {
              ...entry,
              id: loreId,
              stateIncarnation,
              storyId: copyId,
              anchorEntryId,
              createdAt: now,
              updatedAt: now,
            },
          ]
        })
        const patchRows = copyWorldPatches(patches, copyId, entryIds, loreIds)
        const revisionRows = copyLoreRevisions(
          revisions,
          copyId,
          entryIds,
          loreIds
        )
        const passRows = passes.flatMap((pass) => {
          const entryId = entryIds.get(pass.entryId)
          return entryId === undefined
            ? []
            : [{ ...pass, id: crypto.randomUUID(), storyId: copyId, entryId }]
        })
        const dismissalRows = dismissals.map((row) => ({
          ...row,
          id: crypto.randomUUID(),
          storyId: copyId,
        }))
        const boundary = source.cardsSincePosition
        const cardsSincePosition =
          boundary == null
            ? null
            : entries.findLastIndex((entry) => entry.position <= boundary)

        const [row] = await tx
          .insert(stories)
          .values({
            ...source,
            id: copyId,
            title: parsed.data.title ?? `${source.title} (copy)`,
            // No ops are copied, so the copy's cursor has to start where an
            // untouched story's does. Undo history is a record of what the
            // writer did to *this* manuscript; inheriting the original's would
            // offer to reverse edits whose rows were never copied.
            undoCursor: 0,
            cardsSincePosition,
            createdAt: now,
            updatedAt: now,
          })
          .returning()
        if (!row) return ok(undefined)
        if (entryRows.length > 0)
          await tx.insert(storyEntries).values(entryRows)
        if (loreRows.length > 0)
          await tx.insert(lorebookEntries).values(loreRows)
        for (let start = 0; start < revisionRows.length; start += 1000) {
          await tx
            .insert(loreRevisions)
            .values(revisionRows.slice(start, start + 1000))
        }
        if (passRows.length > 0) await tx.insert(lorePasses).values(passRows)
        if (dismissalRows.length > 0)
          await tx.insert(loreDismissals).values(dismissalRows)
        if (patchRows.length > 0)
          await tx.insert(worldPatches).values(patchRows)
        if (scope !== "opening" && entryIds.size > 0)
          await copyEngineState(tx, {
            sourceId: id,
            copyId,
            entryIds,
            entityCopies,
          })
        // Keep older manifests available for repair in the copy.
        await tx.insert(storyModules).select(
          tx
            .select({
              storyId: sql<string>`${copyId}`.as("story_id"),
              moduleId: storyModules.moduleId,
              version: storyModules.version,
              manifestJson: storyModules.manifestJson,
              enabled: storyModules.enabled,
              installedAt: storyModules.installedAt,
              updatedAt: storyModules.updatedAt,
            })
            .from(storyModules)
            .where(eq(storyModules.storyId, id))
        )
        return ok(row)
      },
      { isolationLevel: "repeatable read" }
    )
    if (!result.ok) return result
    copy = result.data
  } catch (error) {
    // Same idempotency key as createStory: our own copyId colliding means the
    // first attempt committed and published.
    if (!isUniqueViolation(error) || parsed.data.copyId === undefined) {
      throw error
    }
    const existing = await listStoryRecords({ storyId: copyId })
    const found = existing[0]
    if (!found) throw error
    return ok({ id: copyId, record: found.row })
  }

  if (!copy) return fail("failed", "Story could not be copied.")

  // Library-level for the same reason as createStory: the copy has no viewers.
  const record = await recordFor(copy)
  commitStoryUpsert(record, ctx.origin, null)
  return ok({ id: copyId, record })
}

/** Idempotent: a story already gone is a success, not not_found. */
export async function deleteStory(
  raw: DeleteStoryInput,
  ctx: ServiceContext
): Promise<ServiceResult> {
  const parsed = parseInput(deleteStoryInput, raw)
  if (!parsed.ok) return parsed
  const { id } = parsed.data

  // The story's live run goes with it — left running, the loop keeps
  // streaming and billing against a manuscript that no longer exists, and its
  // settle ends "error" over a persist the delete doomed. Discard aborts the
  // run and ends it "aborted" with nothing persisted.
  discardStoryRun(id)
  // ...and its draw, for the same reason: nothing may persist into a
  // manuscript that is going away.
  discardStoryImageRun(id)
  // ...and its develop: the loop ends by writing the story's draft row, and a
  // row whose story is gone is an FK violation logged from a detached task.
  discardStoryDeriveRun(id)
  const db = await getDb()
  // Child entries and lorebook entries go with it: Postgres enforces the
  // ON DELETE CASCADE declared on both story_id columns, so no explicit child
  // delete is needed.
  const deleted = await db
    .delete(stories)
    .where(eq(stories.id, id))
    .returning({ id: stories.id })

  // Already gone: a delete whose response was lost is retried against a row
  // that is no longer there, and the first attempt published its own removal.
  if (deleted.length === 0) return ok(null)

  // The event's scope is null: the library list changed and the deleted story's
  // viewers must hear it too — global reaches both under any future filter.
  commitStoryDelete(id, new Date().toISOString(), ctx.origin)
  return ok(null)
}

/** The story columns a generation settings patch moves. */
function generationColumns(
  patch: UpdateGenerationSettingsInput["patch"]
): Partial<typeof stories.$inferInsert> {
  const values: Partial<typeof stories.$inferInsert> = {}
  if (patch.modelId !== undefined) values.modelId = patch.modelId
  if (patch.thinking !== undefined) values.thinking = patch.thinking
  // null is a real value here (Auto), so only `undefined` means "not patched".
  // Unvalidated on purpose: the endpoint list is a live remote catalog, and a
  // tag that no longer serves this model is dropped at send time by
  // providerParam() rather than rejected on the way in — see openrouter.ts.
  if (patch.providerTag !== undefined) values.providerTag = patch.providerTag
  // A plain boolean with no closed set to guard and no clamp to apply. What it
  // cannot do is lower the app-wide floor: this column is the story's own ask,
  // and lib/generation/resolve.ts ORs the policy on top of whatever it says.
  if (patch.zdr !== undefined) values.zdr = patch.zdr
  if (patch.temperature !== undefined) values.temperature = patch.temperature
  if (patch.topP !== undefined) values.topP = patch.topP
  // The context window is the only field with a closed value set, so the schema
  // guards it. The model-window clamp deliberately stays in the inspector —
  // lib/generation/models.ts is a network-backed catalog, and paying for a
  // catalog fetch on every slider commit would be a poor trade.
  if (patch.contextWindow !== undefined) {
    values.contextWindow = patch.contextWindow
  }
  // Clamped rather than rejected: unlike the context window this is a plain
  // range with a step, so an out-of-range number has an obvious right answer
  // and refusing the write would only strand the slider.
  if (patch.loreBudget !== undefined) {
    values.loreBudget = clampLoreBudget(patch.loreBudget)
  }
  if (patch.frequencyPenalty !== undefined)
    values.frequencyPenalty = patch.frequencyPenalty
  if (patch.presencePenalty !== undefined)
    values.presencePenalty = patch.presencePenalty
  return values
}

export async function updateGenerationSettings(
  raw: UpdateGenerationSettingsInput,
  ctx: ServiceContext
): Promise<ServiceResult> {
  const parsed = parseInput(updateGenerationSettingsInput, raw)
  if (!parsed.ok) return parsed
  const { id, patch } = parsed.data

  const db = await getDb()
  const [updated] = await db
    .update(stories)
    .set({
      ...generationColumns(patch),
      updatedAt: storyVersionBump(new Date().toISOString()),
    })
    .where(eq(stories.id, id))
    .returning()

  if (!updated) return fail("not_found", "Story not found.")

  commitStoryUpsert(await recordFor(updated), ctx.origin)
  return ok(null)
}

/**
 * Puts a story in Custom mode with `patch` applied, starting from the settings
 * it generates under now. A Custom story just takes the patch.
 *
 * A follower first has its profile's resolved settings written into its own
 * columns, so only the patched fields change. That overwrites the custom
 * settings the inspector's switch would return to, which is the point: an
 * agent asked to "try model X here" means this story's settings with X, not
 * whatever Custom held weeks ago.
 */
export async function customizeGenerationSettings(
  raw: UpdateGenerationSettingsInput,
  ctx: ServiceContext
): Promise<ServiceResult> {
  const parsed = parseInput(updateGenerationSettingsInput, raw)
  if (!parsed.ok) return parsed
  const { id, patch } = parsed.data

  const db = await getDb()
  const story = await db
    .select({ profileId: stories.profileId })
    .from(stories)
    .where(eq(stories.id, id))
    .limit(1)
    .then((rows) => rows[0])
  if (!story) return fail("not_found", "Story not found.")
  if (story.profileId === null) return updateGenerationSettings(raw, ctx)

  const profile = await db
    .select()
    .from(modelProfiles)
    .where(eq(modelProfiles.id, story.profileId))
    .limit(1)
    .then((rows) => rows[0])
  // A profile deleted since the read already froze its followers into Custom.
  const seed = profile
    ? customColumnsFromSettings(
        resolveProfileSettings(
          toProfileSettings(profile),
          await getGenerationBaseline()
        )
      )
    : { profileId: null }

  const updated = await db
    .update(stories)
    .set({
      ...seed,
      ...generationColumns(patch),
      updatedAt: storyVersionBump(new Date().toISOString()),
    })
    .where(eq(stories.id, id))
    .returning({ id: stories.id })
  if (updated.length === 0) return fail("not_found", "Story not found.")

  // No entities hint, as for setStoryProfile: the profile's follower count
  // moved too, and a device on the settings page prints it.
  commitChange(null)
  return ok(null)
}

/**
 * Which image model this story draws with.
 *
 * Its own operation rather than a field on updateGenerationSettings, because it
 * is not a generation setting: those columns are the ones a model profile can
 * override, and this one is deliberately outside that system — there are few
 * enough image models that bundling them into named profiles would be ceremony.
 * Keeping it separate is what lets a story that FOLLOWS a profile still pick
 * its own image model.
 *
 * Unvalidated against the catalog, for the same reason providerTag is: the
 * image catalog is a live remote list, and paying for a fetch on every change
 * to reject an id that the next request would reject anyway is a poor trade.
 */
export async function setStoryImageModel(
  raw: SetStoryImageModelInput,
  ctx: ServiceContext
): Promise<ServiceResult> {
  const parsed = parseInput(setStoryImageModelInput, raw)
  if (!parsed.ok) return parsed
  const { id, imageModelId } = parsed.data

  const db = await getDb()
  const [updated] = await db
    .update(stories)
    .set({
      imageModelId,
      updatedAt: storyVersionBump(new Date().toISOString()),
    })
    .where(eq(stories.id, id))
    .returning()

  if (!updated) return fail("not_found", "Story not found.")

  commitStoryUpsert(await recordFor(updated), ctx.origin)
  return ok(null)
}
