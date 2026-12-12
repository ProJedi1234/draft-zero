// lib/services/lorebook.ts — Lorebook writes, callable from a server action,
// a route handler or an MCP tool alike.
import "server-only"

import { and, eq, inArray, notInArray, sql } from "drizzle-orm"

import { getDb, type DrizzleTx } from "@/lib/db/client"
import { lockLoreStory, readCards } from "@/lib/db/lore"
import { toLorebookEntry } from "@/lib/db/mappers"
import {
  lorebookEntries,
  loreDismissals,
  loreRevisions,
  stories,
} from "@/lib/db/schema"
import { storyVersionBump } from "@/lib/db/story-version"
import {
  commitLorebookDelete,
  commitLorebookUpsert,
} from "@/lib/services/commit"
import type { ServiceContext } from "@/lib/services/context"
import {
  createLorebookEntryInput,
  deleteLorebookEntryInput,
  updateLorebookEntryInput,
  type CreateLorebookEntryInput,
  type DeleteLorebookEntryInput,
  type UpdateLorebookEntryInput,
} from "@/lib/services/lorebook.schema"
import { fail, ok, parseInput, type ServiceResult } from "@/lib/services/result"
import { liveEntries } from "@/lib/story/liveness"
import type { LorebookEntry } from "@/lib/types"

/**
 * Every mutator returns the row it wrote. That is what lets the client confirm
 * an optimistic patch against server truth instead of re-reading: the record
 * carries the server-minted updated_at the whole store arbitrates on, so the
 * confirm and the bus echo of the same write are the same fact and fold
 * idempotently.
 */
export async function createLorebookEntry(
  raw: CreateLorebookEntryInput,
  ctx: ServiceContext
): Promise<ServiceResult<{ record: LorebookEntry }>> {
  const parsed = parseInput(createLorebookEntryInput, raw)
  if (!parsed.ok) return parsed
  const input = parsed.data

  const id = input.id ?? crypto.randomUUID()
  const db = await getDb()
  const now = new Date().toISOString()

  const result = await db.transaction(async (tx) => {
    const story = await lockLoreStory(tx, { storyId: input.storyId })
    if (!story) return fail("not_found", "Story not found.")

    const [inserted] = await tx
      .insert(lorebookEntries)
      .values({
        id,
        storyId: input.storyId,
        name: input.name,
        category: input.category,
        keysJson: JSON.stringify(input.keys),
        content: input.content,
        npc: input.npc,
        autoUpdate: input.autoUpdate,
        wholeWord: input.wholeWord,
        enabled: input.enabled,
        alwaysActive: input.alwaysActive,
        priority: input.priority,
        createdAt: now,
        updatedAt: now,
      })
      // The retry's landing pad: the same id arriving twice is one write, and the
      // row already there is the answer both attempts wanted.
      .onConflictDoNothing({ target: lorebookEntries.id })
      .returning()
    if (!inserted) {
      const { cards } = await readCards(tx, input.storyId)
      const existing = cards.find((card) => card.id === id)
      return existing ? ok({ record: existing }) : missingCard()
    }

    await tx.delete(loreDismissals).where(
      and(
        eq(loreDismissals.storyId, input.storyId),
        sql`exists (
        select 1 from json_array_elements_text(${loreDismissals.namesJson}::json) as dismissed(name)
        where lower(trim(dismissed.name)) = lower(${input.name})
      )`
      )
    )
    return ok({ record: toLorebookEntry(inserted) })
  })
  if (result.ok) commitLorebookUpsert(result.data.record, ctx.origin)
  return result
}

/** Patch any mutable field. Bumps updated_at, which is the row's version. */
export async function updateLorebookEntry(
  raw: UpdateLorebookEntryInput,
  ctx: ServiceContext
): Promise<ServiceResult<{ record: LorebookEntry }>> {
  const parsed = parseInput(updateLorebookEntryInput, raw)
  if (!parsed.ok) return parsed
  const { id, patch } = parsed.data

  const values: Partial<typeof lorebookEntries.$inferInsert> = {}
  if (patch.name !== undefined) values.name = patch.name
  if (patch.category !== undefined) values.category = patch.category
  if (patch.keys !== undefined) values.keysJson = JSON.stringify(patch.keys)
  if (patch.content !== undefined) values.content = patch.content
  if (patch.npc !== undefined) values.npc = patch.npc
  if (patch.autoUpdate !== undefined) values.autoUpdate = patch.autoUpdate
  if (patch.wholeWord !== undefined) values.wholeWord = patch.wholeWord
  if (patch.enabled !== undefined) values.enabled = patch.enabled
  if (patch.alwaysActive !== undefined) values.alwaysActive = patch.alwaysActive
  if (patch.priority !== undefined) values.priority = patch.priority

  const db = await getDb()
  const result = await db.transaction(async (tx) => {
    const story = await lockLoreStory(tx, { cardId: id })
    if (!story) return missingCard()
    const data = await readCards(tx, story.id)
    const current = data.cards.find((card) => card.id === id)
    if (!current) return missingCard()

    const revisions = data.revisions.filter(
      (revision) => revision.loreEntryId === id
    )
    const auto = current.origin === "auto"
    const coupled = auto || revisions.length > 0
    const contentEdit =
      (patch.name !== undefined && patch.name !== current.name) ||
      (patch.category !== undefined && patch.category !== current.category) ||
      (patch.content !== undefined && patch.content !== current.content) ||
      (patch.keys !== undefined &&
        JSON.stringify(patch.keys) !== JSON.stringify(current.keys))
    const turningOff = current.autoUpdate && patch.autoUpdate === false

    if (coupled && (contentEdit || turningOff)) {
      const name = patch.name ?? current.name
      const keysJson = JSON.stringify(patch.keys ?? current.keys)
      const content = patch.content ?? current.content
      Object.assign(values, { name, keysJson, content })
      if (contentEdit && auto) {
        values.origin = "writer"
        values.anchorEntryId = null
      }

      const liveIds = new Set(
        liveEntries(data.entries).map((entry) => entry.id)
      )
      const kept =
        auto && !contentEdit
          ? revisions
              .filter((revision) => liveIds.has(revision.entryId))
              .map((revision) => revision.id)
          : []
      if (kept.length > 0) {
        await tx
          .update(loreRevisions)
          .set({ name, keysJson, content })
          .where(inArray(loreRevisions.id, kept))
      }
      if (kept.length < revisions.length) {
        await tx
          .delete(loreRevisions)
          .where(
            and(
              eq(loreRevisions.loreEntryId, id),
              kept.length > 0 ? notInArray(loreRevisions.id, kept) : undefined
            )
          )
      }
    } else if (!contentEdit && coupled) {
      // An unchanged field in a full-body PATCH may still differ from the base.
      delete values.name
      delete values.category
      delete values.keysJson
      delete values.content
    }

    const now = nextVersion(current.updatedAt)
    const updatedAt = coupled ? await bumpStory(tx, story.id, now) : now
    const [updated] = await tx
      .update(lorebookEntries)
      .set({ ...values, updatedAt })
      .where(eq(lorebookEntries.id, id))
      .returning()
    if (!updated) return missingCard()
    if (!coupled) return ok({ record: toLorebookEntry(updated) })

    const { cards } = await readCards(tx, story.id)
    const record = cards.find((card) => card.id === id)
    return record ? ok({ record }) : missingCard()
  })
  if (result.ok) commitLorebookUpsert(result.data.record, ctx.origin)
  return result
}

export async function deleteLorebookEntry(
  raw: DeleteLorebookEntryInput,
  ctx: ServiceContext
): Promise<ServiceResult<{ storyId: string; version: string }>> {
  const parsed = parseInput(deleteLorebookEntryInput, raw)
  if (!parsed.ok) return parsed
  const { id } = parsed.data

  const db = await getDb()
  const result = await db.transaction(async (tx) => {
    const story = await lockLoreStory(tx, { cardId: id })
    if (!story) return missingCard()
    const { rows, revisions, cards } = await readCards(tx, story.id)
    const base = rows.find((row) => row.id === id)
    if (!base) return missingCard()

    const visible = new Map(cards.map((card) => [card.id, card]))
    const namesById = new Map<string, string[]>()
    for (const rev of revisions) {
      const names = namesById.get(rev.loreEntryId) ?? []
      names.push(rev.name)
      namesById.set(rev.loreEntryId, names)
    }
    const current = visible.get(id) ?? base
    const names = [
      ...new Set([current.name, base.name, ...(namesById.get(id) ?? [])]),
    ]
    const normalize = (name: string) => name.trim().toLowerCase()
    const dismissed = new Set(names.map(normalize))
    const twins = rows.filter(
      (row) =>
        row.id !== id &&
        row.origin === "auto" &&
        !visible.has(row.id) &&
        [row.name, ...(namesById.get(row.id) ?? [])].some((name) =>
          dismissed.has(normalize(name))
        )
    )
    const ids = [id, ...twins.map((row) => row.id)]
    const coupled =
      base.origin === "auto" || namesById.has(id) || twins.length > 0
    const latest = twins.reduce(
      (version, row) => (version > row.updatedAt ? version : row.updatedAt),
      current.updatedAt
    )
    const now = nextVersion(latest)
    const version = coupled ? await bumpStory(tx, story.id, now) : now

    await tx.insert(loreDismissals).values({
      id: crypto.randomUUID(),
      storyId: story.id,
      namesJson: JSON.stringify(names),
      keysJson: JSON.stringify(current.keys),
      createdAt: version,
    })
    await tx.delete(lorebookEntries).where(inArray(lorebookEntries.id, ids))
    return ok({ storyId: story.id, version, ids })
  })
  if (!result.ok) return result
  const { storyId, version, ids } = result.data
  for (const deletedId of ids)
    commitLorebookDelete(deletedId, storyId, version, ctx.origin)
  return ok({ storyId, version })
}

function missingCard() {
  return fail("not_found", "Lorebook entry not found.")
}

function nextVersion(previous: string) {
  const now = new Date().toISOString()
  return now > previous ? now : new Date(Date.parse(previous) + 1).toISOString()
}

async function bumpStory(tx: DrizzleTx, storyId: string, now: string) {
  const [row] = await tx
    .update(stories)
    .set({ updatedAt: storyVersionBump(now) })
    .where(eq(stories.id, storyId))
    .returning({ version: stories.updatedAt })
  return row.version
}
