import "server-only"

import { parseJsonResponse } from "@/lib/generation/json-response"

import { createHash } from "node:crypto"
import { and, asc, desc, eq, gt, inArray, isNull, lte } from "drizzle-orm"

import { getDb, type DrizzleTx } from "@/lib/db/client"
import { readCards, withCardSnapshot } from "@/lib/db/lore"
import { parseKeys, toAppSettings } from "@/lib/db/mappers"
import { getAppSettings } from "@/lib/db/queries"
import {
  appSettings,
  lorebookEntries,
  loreDismissals,
  lorePasses,
  loreRevisions,
  modelProfiles,
  stories,
  storyEntries,
} from "@/lib/db/schema"
import { storyVersionBump } from "@/lib/db/story-version"
import { recordCallStarted, settleCall } from "@/lib/generation/calls"
import {
  buildCardsRequest,
  CARDS_SYSTEM_PROMPT,
  renderCardsRequest,
} from "@/lib/generation/cards-prompt"
import { validateCardOps } from "@/lib/generation/cards-validation"
import { resolveKeyForModel } from "@/lib/generation/key"
import { completeOnce, mapOpenRouterError } from "@/lib/generation/openrouter"
import type { SummaryIo } from "@/lib/generation/summarize"
import { DEFAULT_SUMMARIZER_MODEL_ID } from "@/lib/generation/summary-prompt"
import { foldCards } from "@/lib/lore/fold"
import { normalizeCardName } from "@/lib/lore/keys"
import { cardPassOutput, type CardOp } from "@/lib/services/cards.schema"
import {
  publishCardsStopped,
  publishLorebookUpsert,
} from "@/lib/services/commit"
import type { LorebookEntryRecord } from "@/lib/store/records"
import { liveEntries } from "@/lib/story/liveness"
import type { AppSettings } from "@/lib/types"
import { parseStoryFeatures } from "@/lib/world/features"

export interface CardsIo {
  load(storyId: string, entryId: string): ReturnType<typeof loadLiveCards>
  apiKey: SummaryIo["apiKey"]
  complete: SummaryIo["complete"]
  openCall: SummaryIo["openCall"]
  settle: SummaryIo["settle"]
  store(
    storyId: string,
    entryId: string,
    expected: { since: number | null; requestHash: string },
    ops: readonly CardOp[]
  ): Promise<LorebookEntryRecord[] | "stale" | null>
  announce(record: LorebookEntryRecord): void
  announceStopped(storyId: string): void
}

const passageColumns = {
  id: storyEntries.id,
  position: storyEntries.position,
  source: storyEntries.source,
  text: storyEntries.text,
}
const storyColumns = {
  id: stories.id,
  title: stories.title,
  memory: stories.memory,
  featuresJson: stories.featuresJson,
  cardsSincePosition: stories.cardsSincePosition,
  zdr: stories.zdr,
  profileId: stories.profileId,
}
type CardStory = Pick<typeof stories.$inferSelect, keyof typeof storyColumns>

async function readSettings(tx: DrizzleTx): Promise<AppSettings> {
  const [row] = await tx.select().from(appSettings).where(eq(appSettings.id, 1))
  return row ? toAppSettings(row) : getAppSettings()
}

async function readCardPass(tx: DrizzleTx, story: CardStory, entryId: string) {
  const features = parseStoryFeatures(story.featuresJson)
  if (!features.cards?.enabled) return null
  const live = and(
    eq(storyEntries.storyId, story.id),
    eq(storyEntries.isActive, true),
    isNull(storyEntries.deletedAt)
  )
  const [entry] = await tx
    .select({
      position: storyEntries.position,
      variantGroupId: storyEntries.variantGroupId,
    })
    .from(storyEntries)
    .where(
      and(
        live,
        eq(storyEntries.id, entryId),
        eq(storyEntries.source, "generated")
      )
    )
  if (!entry) return null

  const passes = await tx
    .select({
      position: storyEntries.position,
      candidatesJson: lorePasses.candidatesJson,
    })
    .from(lorePasses)
    .innerJoin(storyEntries, eq(storyEntries.id, lorePasses.entryId))
    .where(
      and(
        live,
        eq(lorePasses.storyId, story.id),
        lte(storyEntries.position, entry.position)
      )
    )
    .orderBy(desc(storyEntries.position))
  const since = story.cardsSincePosition
  const readThrough = Math.max(since ?? -1, passes[0]?.position ?? -1)
  if (readThrough >= entry.position) return null

  const context = await tx
    .select(passageColumns)
    .from(storyEntries)
    .where(and(live, lte(storyEntries.position, readThrough)))
    .orderBy(desc(storyEntries.position))
    .limit(3)
  const passages = await tx
    .select(passageColumns)
    .from(storyEntries)
    .where(
      and(
        live,
        gt(storyEntries.position, readThrough),
        lte(storyEntries.position, entry.position)
      )
    )
    .orderBy(asc(storyEntries.position))
  const lore = await readCards(tx, story.id)
  const dismissalRows = await tx
    .select()
    .from(loreDismissals)
    .where(eq(loreDismissals.storyId, story.id))
    .orderBy(asc(loreDismissals.id))
  const settings = await readSettings(tx)
  const prefix = lore.entries.filter(
    (anchor) => anchor.position <= entry.position
  )
  const cards = foldCards(lore.rows, lore.revisions, prefix, lore.storyVersion)
  const dismissals = dismissalRows.map((row) => ({
    names: parseKeys(row.namesJson),
    keys: parseKeys(row.keysJson),
  }))
  const instructions = features.cards.instructions
  const plan = buildCardsRequest({
    entries: [...context.reverse(), ...passages],
    readThrough,
    instructions: instructions.trim()
      ? instructions
      : settings.cards.defaultInstructions,
    memory: story.memory,
    cards,
    dismissals,
    offered: new Set(
      passes.flatMap(({ candidatesJson }) =>
        parseKeys(candidatesJson).map(normalizeCardName)
      )
    ),
    settings: settings.cards,
  })
  if (!plan) return null
  return {
    entry,
    since,
    lore,
    prefix,
    plan,
    cards,
    dismissals,
    settings,
    features,
  }
}

function newestRevisions(
  revisions: Awaited<ReturnType<typeof readCards>>["revisions"],
  anchors: Awaited<ReturnType<typeof readCards>>["entries"]
): Map<string, number> {
  const positions = new Map(
    liveEntries(anchors).map(({ id, position }) => [id, position])
  )
  const newest = new Map<string, number>()
  for (const { loreEntryId, entryId } of revisions) {
    const position = positions.get(entryId)
    if (
      position !== undefined &&
      position > (newest.get(loreEntryId) ?? -Infinity)
    )
      newest.set(loreEntryId, position)
  }
  return newest
}

async function loadLiveCards(storyId: string, entryId: string) {
  return withCardSnapshot(await getDb(), async (tx) => {
    const [story] = await tx
      .select(storyColumns)
      .from(stories)
      .where(eq(stories.id, storyId))
    if (!story) return null
    const pass = await readCardPass(tx, story, entryId)
    if (!pass?.plan.shouldRun) return null
    // A followed profile replaces the Custom story's stored retention flag.
    const profile = story.profileId
      ? await tx
          .select({ zdr: modelProfiles.zdr })
          .from(modelProfiles)
          .where(eq(modelProfiles.id, story.profileId))
      : []
    return {
      title: story.title,
      plan: pass.plan,
      since: pass.since,
      variantGroupId: pass.entry.variantGroupId,
      settings: {
        cards: pass.settings.cards,
        summarizer: pass.settings.summarizer,
      },
      zdr: (profile[0]?.zdr ?? story.zdr) || pass.settings.requireZdr,
      cards: pass.cards,
      dismissals: pass.dismissals,
      newestRevisionPosition: newestRevisions(pass.lore.revisions, pass.prefix),
    }
  })
}

function requestHash(request: string): string {
  return createHash("sha256").update(request).digest("hex")
}

export const liveCardsIo: CardsIo = {
  load: loadLiveCards,
  apiKey: resolveKeyForModel,
  complete: completeOnce,
  openCall: recordCallStarted,
  settle: settleCall,
  async store(storyId, entryId, expected, ops) {
    const db = await getDb()
    return db.transaction(async (tx) => {
      const [story] = await tx
        .select(storyColumns)
        .from(stories)
        .where(eq(stories.id, storyId))
        .for("update")
      if (!story || story.cardsSincePosition !== expected.since) return null
      const pass = await readCardPass(tx, story, entryId)
      if (!pass) return null
      if (
        requestHash(renderCardsRequest(pass.plan.request)) !==
        expected.requestHash
      )
        return "stale"

      // Later passages stay out of the model's prefix but can claim a name
      // or update the same card before this delayed answer acquires the lock.
      const changes = validateCardOps(
        ops,
        pass.plan,
        [...pass.lore.cards, ...pass.cards],
        pass.dismissals,
        newestRevisions(pass.lore.revisions, pass.lore.entries)
      )
      // A writer card can have a newer clock than its story until its first revision.
      const revising = new Set(
        changes.flatMap(({ op }) =>
          op.type === "update" ? [op.loreEntryId] : []
        )
      )
      let floor = Date.now()
      for (const row of pass.lore.rows) {
        if (revising.has(row.id))
          floor = Math.max(floor, Date.parse(row.updatedAt) + 1)
      }
      const now = new Date(floor).toISOString()
      const [{ version }] = await tx
        .update(stories)
        .set({ updatedAt: storyVersionBump(now) })
        .where(eq(stories.id, storyId))
        .returning({ version: stories.updatedAt })

      const creates: (typeof lorebookEntries.$inferInsert)[] = []
      const revisions: (typeof loreRevisions.$inferInsert)[] = []
      for (const { op, entryId: anchor, name, keys, content } of changes) {
        const snapshot = {
          storyId,
          name,
          keysJson: JSON.stringify(keys),
          content,
          createdAt: version,
        }
        if (op.type === "create") {
          creates.push({
            ...snapshot,
            id: crypto.randomUUID(),
            anchorEntryId: anchor,
            category: op.category,
            origin: "auto",
            autoUpdate: true,
            wholeWord: true,
            priority: 40,
            enabled: true,
            alwaysActive: false,
            npc:
              op.category === "character" &&
              pass.features.world?.enabled === true,
            updatedAt: version,
          })
        } else {
          revisions.push({
            ...snapshot,
            id: crypto.randomUUID(),
            loreEntryId: op.loreEntryId,
            entryId: anchor,
          })
        }
      }

      if (creates.length) await tx.insert(lorebookEntries).values(creates)
      if (revisions.length) {
        await tx.insert(loreRevisions).values(revisions)
        await tx
          .update(lorebookEntries)
          .set({ updatedAt: version })
          .where(
            inArray(
              lorebookEntries.id,
              revisions.map(({ loreEntryId }) => loreEntryId)
            )
          )
      }
      await tx.insert(lorePasses).values({
        id: crypto.randomUUID(),
        storyId,
        entryId,
        candidatesJson: JSON.stringify(pass.plan.request.candidates),
        createdAt: version,
      })

      const touched = new Set([
        ...creates.map(({ id }) => id),
        ...revisions.map(({ loreEntryId }) => loreEntryId),
      ])
      if (!touched.size) return []
      return (await readCards(tx, storyId)).cards.filter(({ id }) =>
        touched.has(id)
      )
    })
  },
  announce: publishLorebookUpsert,
  announceStopped: publishCardsStopped,
}

const globalCards = globalThis as unknown as {
  __draftZeroCards?: {
    failures: Map<string, number>
    tripped: Set<string>
    epoch: number
  }
}
const registry = (globalCards.__draftZeroCards ??= {
  failures: new Map(),
  tripped: new Set(),
  epoch: 0,
})

export function resetCardsBreaker(): void {
  registry.failures.clear()
  registry.tripped.clear()
  registry.epoch++
}

export async function runCardsStep(
  storyId: string,
  entryId: string,
  io: CardsIo
): Promise<"stale" | void> {
  if (registry.tripped.has(storyId)) return
  const data = await io.load(storyId, entryId)
  if (!data) return
  const { cards, summarizer } = data.settings
  const model = cards.modelId === null ? summarizer : cards
  const modelId = model.modelId ?? DEFAULT_SUMMARIZER_MODEL_ID
  const key = io.apiKey(modelId)
  if (key === null) return

  const user = renderCardsRequest(data.plan.request)
  const epoch = registry.epoch
  const callId = crypto.randomUUID()
  await io.openCall({
    id: callId,
    storyId,
    origStoryId: storyId,
    storyTitle: data.title,
    requestKind: "cards",
    modelId,
    thinking: model.thinking,
    providerName: model.providerTag,
    subjectGroupId: data.variantGroupId,
  })
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 60_000)
  let result: Awaited<ReturnType<CardsIo["complete"]>> | undefined
  let status: "ok" | "error" | "aborted" = "error"
  let answer: { ops: unknown[] }
  try {
    result = await io.complete({
      system: CARDS_SYSTEM_PROMPT,
      user,
      modelId,
      thinking: model.thinking,
      providerTag: model.providerTag,
      temperature: summarizer.temperature,
      maxTokens: 4096,
      zdr: model.zdr || data.zdr,
      key,
      signal: abort.signal,
    })
    if (result.truncated) throw new Error("Truncated cards answer.")
    const parsed = cardPassOutput.safeParse(parseJsonResponse(result.text))
    if (!parsed.success) throw new Error("Invalid cards answer.")
    answer = parsed.data
    status = "ok"
    registry.failures.delete(storyId)
  } catch (error) {
    status = abort.signal.aborted ? "aborted" : "error"
    console.error("[cards]", mapOpenRouterError(error).message)
    if (epoch === registry.epoch) {
      const failures = (registry.failures.get(storyId) ?? 0) + 1
      registry.failures.set(storyId, failures)
      if (failures >= 3) {
        registry.tripped.add(storyId)
        io.announceStopped(storyId)
      }
    }
    return
  } finally {
    clearTimeout(timer)
    await io.settle(callId, {
      status,
      generationId: result?.generationId ?? null,
      usage: result?.usage ?? null,
    })
  }

  const changes = validateCardOps(
    answer.ops,
    data.plan,
    data.cards,
    data.dismissals,
    data.newestRevisionPosition
  )
  const stored = await io.store(
    storyId,
    entryId,
    { since: data.since, requestHash: requestHash(user) },
    changes.map(({ op }) => op)
  )
  if (stored === "stale") return "stale"
  for (const record of stored ?? []) io.announce(record)
}
