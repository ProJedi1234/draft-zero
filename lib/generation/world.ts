import "server-only"

import { parseJsonResponse } from "@/lib/generation/json-response"

import { eq } from "drizzle-orm"

import { getDb, type DrizzleTx } from "@/lib/db/client"
import { getAppSettings, getStoryFull } from "@/lib/db/queries"
import { stories, worldPatches } from "@/lib/db/schema"
import { readWorldData } from "@/lib/db/world"
import { recordCallStarted, settleCall } from "@/lib/generation/calls"
import { resolveKeyForModel } from "@/lib/generation/key"
import { firstMatchingKey } from "@/lib/generation/lorebook"
import { completeOnce, mapOpenRouterError } from "@/lib/generation/openrouter"
import type { SummaryIo } from "@/lib/generation/summarize"
import { DEFAULT_SUMMARIZER_MODEL_ID } from "@/lib/generation/summary-prompt"
import {
  renderWorldRequest,
  WORLD_SYSTEM_PROMPT,
} from "@/lib/generation/world-prompt"
import { publishWorldChange } from "@/lib/services/commit"
import { worldPassOutput, type WorldOp } from "@/lib/services/world.schema"
import type { LorebookEntry, Story } from "@/lib/types"
import { parseStoryFeatures } from "@/lib/world/features"
import {
  foldWorld,
  isNpc,
  worldPrefix,
  type WorldPatch,
} from "@/lib/world/fold"

export const WORLD_NPCS_MAX = 8

export function presentWorldNpcs<
  T extends Pick<
    LorebookEntry,
    "id" | "npc" | "category" | "enabled" | "priority" | "wholeWord" | "keys"
  >,
>(
  lore: readonly T[],
  playerTurn: string,
  passage: string,
  tieBreak: (a: T, b: T) => number = (a, b) => a.id.localeCompare(b.id)
): T[] {
  const text = `${playerTurn}\n${passage}`.toLowerCase()
  return lore
    .filter(
      (entry) =>
        isNpc(entry) && entry.enabled && firstMatchingKey(entry, text) !== null
    )
    .sort((a, b) => b.priority - a.priority || tieBreak(a, b))
    .slice(0, WORLD_NPCS_MAX)
}

export function worldClockInitialized(patches: readonly WorldPatch[]): boolean {
  return patches.some((patch) =>
    patch.ops.some(
      (op) => op.type === "set-clock" || op.type === "advance-clock"
    )
  )
}

export function worldOps(
  answer: ReturnType<typeof worldPassOutput.parse>,
  clockInitialized: boolean
): WorldOp[] {
  const ops: WorldOp[] = [
    clockInitialized
      ? { type: "advance-clock", minutes: answer.minutesElapsed }
      : { type: "set-clock", minutes: answer.minuteOfDay ?? 480 },
  ]
  for (const npc of answer.npcs) {
    ops.push({
      type: "set-mind",
      loreEntryId: npc.loreEntryId,
      mind: npc.mind,
    })
    for (const memory of npc.memories)
      ops.push({
        type: "add-memory",
        loreEntryId: npc.loreEntryId,
        memory: { id: crypto.randomUUID(), ...memory },
      })
  }
  return ops
}

export async function commitWorldPatch(
  tx: DrizzleTx,
  storyId: string,
  entryId: string,
  ops: readonly WorldOp[]
): Promise<boolean> {
  const inserted = await tx
    .insert(worldPatches)
    .values({
      id: crypto.randomUUID(),
      storyId,
      entryId,
      source: "world",
      opsJson: JSON.stringify(ops),
      createdAt: new Date().toISOString(),
    })
    .onConflictDoNothing()
    .returning({ id: worldPatches.id })
  return inserted.length > 0
}

export interface WorldIo {
  getStory(storyId: string): Promise<Story | null>
  load(
    storyId: string,
    throughPosition?: number
  ): ReturnType<typeof readWorldData>
  settings: SummaryIo["settings"]
  apiKey: SummaryIo["apiKey"]
  complete: SummaryIo["complete"]
  openCall: SummaryIo["openCall"]
  settle: SummaryIo["settle"]
  store(
    storyId: string,
    entryId: string,
    ops: WorldOp[],
    revision: string
  ): Promise<boolean | "stale">
  announce(storyId: string): void
}

export const liveWorldIo: WorldIo = {
  getStory: getStoryFull,
  async load(storyId, throughPosition) {
    return readWorldData(await getDb(), storyId, throughPosition)
  },
  settings: getAppSettings,
  apiKey: resolveKeyForModel,
  complete: completeOnce,
  openCall: recordCallStarted,
  settle: settleCall,
  async store(storyId, entryId, ops, revision) {
    const db = await getDb()
    return db.transaction(async (tx) => {
      const [story] = await tx
        .select()
        .from(stories)
        .where(eq(stories.id, storyId))
        .for("update")
      if (!story || !parseStoryFeatures(story.featuresJson).world?.enabled)
        return false
      const data = await readWorldData(tx, storyId)
      const entry = data.entries.find((entry) => entry.id === entryId)
      // A slow answer must not attach itself to a deleted or superseded take.
      if (!entry || entry.deletedAt !== null || !entry.isActive) return false
      if (
        data.patches.some(
          (patch) => patch.entryId === entryId && patch.source === "world"
        )
      )
        return false
      if (
        worldPrefix(data.entries, data.patches, entry.position).revision !==
        revision
      )
        return "stale"
      return commitWorldPatch(tx, storyId, entryId, ops)
    })
  },
  announce: publishWorldChange,
}

const globalWorld = globalThis as unknown as {
  __draftZeroWorld?: {
    failures: Map<string, number>
    tripped: Set<string>
  }
}
const registry = (globalWorld.__draftZeroWorld ??= {
  failures: new Map(),
  tripped: new Set(),
})

export function worldBreakerTripped(storyId: string): boolean {
  return registry.tripped.has(storyId)
}

export interface WorldWork {
  pending: Set<string>
  attempted: Set<string>
  retried: Set<string>
  catchUpRemaining: number
}

export async function runWorldStep(
  storyId: string,
  work: WorldWork,
  requested: ReadonlySet<string>,
  io: WorldIo
): Promise<void> {
  try {
    if (worldBreakerTripped(storyId)) {
      work.pending.clear()
      return
    }
    const story = await io.getStory(storyId)
    if (!story?.features.world?.enabled) {
      for (const id of requested) work.pending.delete(id)
      return
    }
    const data = await io.load(storyId)
    const generated = new Set(
      story.entries
        .filter((entry) => entry.source === "generated")
        .map((entry) => entry.id)
    )
    const patched = new Set(
      data.patches
        .filter((patch) => patch.source === "world")
        .map((patch) => patch.entryId)
    )
    const candidates = data.entries
      .filter(
        (entry) =>
          entry.isActive &&
          entry.deletedAt === null &&
          generated.has(entry.id) &&
          !patched.has(entry.id)
      )
      .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
    const available = new Set(candidates.map((entry) => entry.id))
    for (const id of requested) if (!available.has(id)) work.pending.delete(id)
    const target = candidates.find((entry) => requested.has(entry.id))
    if (!target) return
    const earlier =
      work.catchUpRemaining > 0
        ? candidates.find(
            (entry) =>
              entry.position < target.position && !work.attempted.has(entry.id)
          )
        : undefined
    const next = earlier ?? target
    if (earlier) work.catchUpRemaining--
    work.pending.delete(next.id)
    work.attempted.add(next.id)
    const prefix = data.entries.some(
      (entry) =>
        entry.position > next.position &&
        entry.isActive &&
        entry.deletedAt === null
    )
      ? await io.load(storyId, next.position)
      : data
    const outcome = await worldOnce(story, prefix, next.id, io)
    // Later passages would be computed on a gap; the next turn retries.
    if (outcome === "failed") work.pending.clear()
    if (outcome === "stale" && !work.retried.has(next.id)) {
      work.retried.add(next.id)
      work.pending.add(next.id)
    }
  } catch (error) {
    console.error("[world]", mapOpenRouterError(error).message)
    noteFailure(storyId)
    work.pending.clear()
  }
}

async function worldOnce(
  story: Story,
  data: Awaited<ReturnType<WorldIo["load"]>>,
  entryId: string,
  io: WorldIo
): Promise<"stale" | "failed" | void> {
  const storyId = story.id
  const passageIndex = story.entries.findIndex(
    (entry) => entry.id === entryId && entry.source === "generated"
  )
  if (
    passageIndex === -1 ||
    !data.entries.some(
      (entry) =>
        entry.id === entryId && entry.isActive && entry.deletedAt === null
    )
  )
    return
  if (
    data.patches.some(
      (patch) => patch.entryId === entryId && patch.source === "world"
    )
  )
    return
  const passage = story.entries[passageIndex]
  const previous = story.entries[passageIndex - 1]
  const playerTurn = previous?.source === "user" ? previous.text : ""
  const present = presentWorldNpcs(data.lore, playerTurn, passage.text)
  // Only the prefix belongs in this passage's input if another turn landed meanwhile.
  const prefix = worldPrefix(
    data.entries,
    data.patches,
    passage.position ?? Infinity
  )
  const state = foldWorld(storyId, prefix.entries, data.lore, prefix.patches)
  const clockInitialized = worldClockInitialized(prefix.patches)
  const { summarizer } = await io.settings()
  const modelId = summarizer.modelId ?? DEFAULT_SUMMARIZER_MODEL_ID
  const key = io.apiKey(modelId)
  if (key === null) return
  const callId = crypto.randomUUID()
  await io.openCall({
    id: callId,
    storyId,
    origStoryId: storyId,
    storyTitle: story.title,
    requestKind: "world",
    modelId,
    thinking: summarizer.thinking,
    providerName: summarizer.providerTag,
    subjectGroupId: passage.variantGroupId,
  })
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 60_000)
  let result: Awaited<ReturnType<WorldIo["complete"]>> | undefined
  let status: "ok" | "error" | "aborted" = "error"
  try {
    result = await io.complete({
      system: WORLD_SYSTEM_PROMPT,
      user: renderWorldRequest({
        pacing: story.features.world?.pacing ?? "",
        state,
        clockInitialized,
        playerTurn,
        passage: passage.text,
        present,
      }),
      modelId,
      thinking: summarizer.thinking,
      providerTag: summarizer.providerTag,
      temperature: summarizer.temperature,
      maxTokens: summarizer.maxTokens ?? 4096,
      zdr: summarizer.zdr || story.settings.zdr,
      key,
      signal: abort.signal,
    })
    const answer = worldPassOutput.parse(parseJsonResponse(result.text))
    const ids = new Set(present.map((entry) => entry.id))
    const uniqueIds = new Set(answer.npcs.map((npc) => npc.loreEntryId))
    if (
      result.truncated ||
      uniqueIds.size !== answer.npcs.length ||
      uniqueIds.size !== ids.size ||
      answer.npcs.some((npc) => !ids.has(npc.loreEntryId))
    )
      throw new Error("Invalid world answer.")
    const stored = await io.store(
      storyId,
      entryId,
      worldOps(answer, clockInitialized),
      prefix.revision
    )
    if (stored === true) io.announce(storyId)
    status = "ok"
    registry.failures.delete(storyId)
    if (stored === "stale") return "stale"
  } catch (error) {
    status = abort.signal.aborted ? "aborted" : "error"
    console.error("[world]", mapOpenRouterError(error).message)
    noteFailure(storyId)
    return "failed"
  } finally {
    clearTimeout(timer)
    await io.settle(callId, {
      status,
      generationId: result?.generationId ?? null,
      usage: result?.usage ?? null,
    })
  }
}

function noteFailure(storyId: string): void {
  const failures = (registry.failures.get(storyId) ?? 0) + 1
  registry.failures.set(storyId, failures)
  if (failures >= 3) {
    registry.tripped.add(storyId)
    console.error("[world] stopped", storyId)
  }
}

/** Settings changed, so earlier strikes were against a different model. */
export function clearWorldBreaker(): void {
  registry.failures.clear()
  registry.tripped.clear()
}
