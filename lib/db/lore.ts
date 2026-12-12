import {
  and,
  eq,
  exists,
  getTableColumns,
  ilike,
  is,
  or,
  sql,
  type SQL,
} from "drizzle-orm"
import { alias, PgTransaction } from "drizzle-orm/pg-core"

import type { DrizzleDb, DrizzleTx } from "@/lib/db/client"
import { parseKeys, toLorebookEntry } from "@/lib/db/mappers"
import {
  lorebookEntries,
  loreRevisions,
  stories,
  storyEntries,
} from "@/lib/db/schema"
import { foldCards, type CardRow, type LoreRevision } from "@/lib/lore/fold"

export function withCardSnapshot<T>(
  db: DrizzleDb | DrizzleTx,
  read: (tx: DrizzleTx) => Promise<T>
): Promise<T> {
  return isTransaction(db)
    ? read(db)
    : db.transaction(read, { isolationLevel: "repeatable read" })
}

function isTransaction(db: DrizzleDb | DrizzleTx): db is DrizzleTx {
  return is(db, PgTransaction)
}

const creationAnchor = alias(storyEntries, "creation_anchor")
const revisionAnchor = alias(storyEntries, "revision_anchor")

function anchorColumns<T extends typeof creationAnchor | typeof revisionAnchor>(
  table: T
): Pick<T, "id" | "position" | "variantGroupId" | "isActive" | "deletedAt"> {
  return {
    id: table.id,
    position: table.position,
    variantGroupId: table.variantGroupId,
    isActive: table.isActive,
    deletedAt: table.deletedAt,
  }
}

function cardRows(db: DrizzleTx, filter: SQL | undefined, pattern?: string) {
  return db
    .select({
      storyId: stories.id,
      storyTitle: stories.title,
      storyVersion: stories.updatedAt,
      card: getTableColumns(lorebookEntries),
      revision: getTableColumns(loreRevisions),
      creationAnchor: anchorColumns(creationAnchor),
      revisionAnchor: anchorColumns(revisionAnchor),
      baseMatch:
        pattern === undefined
          ? sql<boolean>`false`
          : sql<boolean>`(${ilike(lorebookEntries.name, pattern)} OR ${ilike(lorebookEntries.content, pattern)})`,
      revisionMatch:
        pattern === undefined
          ? sql<boolean>`false`
          : sql<boolean>`(${ilike(loreRevisions.name, pattern)} OR ${ilike(loreRevisions.content, pattern)})`,
    })
    .from(stories)
    .leftJoin(lorebookEntries, eq(lorebookEntries.storyId, stories.id))
    .leftJoin(loreRevisions, eq(loreRevisions.loreEntryId, lorebookEntries.id))
    .leftJoin(
      creationAnchor,
      eq(creationAnchor.id, lorebookEntries.anchorEntryId)
    )
    .leftJoin(revisionAnchor, eq(revisionAnchor.id, loreRevisions.entryId))
    .where(filter)
}

type JoinedRow = Awaited<ReturnType<typeof cardRows>>[number]

function foldRows(joined: readonly JoinedRow[], beforePosition?: number) {
  const storyVersion = joined[0]?.storyVersion ?? ""
  const base = new Map<string, CardRow>()
  const revisions: LoreRevision[] = []
  const anchors = new Map<string, NonNullable<JoinedRow["creationAnchor"]>>()
  for (const row of joined) {
    if (row.card && !base.has(row.card.id)) {
      base.set(row.card.id, toLorebookEntry(row.card))
    }
    if (row.revision) {
      const { id, loreEntryId, entryId, name, keysJson, content, createdAt } =
        row.revision
      revisions.push({
        id,
        loreEntryId,
        entryId,
        name,
        keys: parseKeys(keysJson),
        content,
        createdAt,
      })
    }
    if (row.creationAnchor)
      anchors.set(row.creationAnchor.id, row.creationAnchor)
    if (row.revisionAnchor)
      anchors.set(row.revisionAnchor.id, row.revisionAnchor)
  }
  const rows = [...base.values()]
  const entries = [...anchors.values()]
  return {
    rows,
    revisions,
    entries,
    cards: foldCards(
      rows,
      revisions,
      beforePosition === undefined
        ? entries
        : entries.filter((entry) => entry.position < beforePosition),
      storyVersion
    ),
    storyVersion,
  }
}

/** Read the story clock, snapshots and just their anchors from the same snapshot. */
export async function readCards(db: DrizzleDb | DrizzleTx, storyId: string) {
  return withCardSnapshot(db, async (tx) =>
    foldRows(await cardRows(tx, eq(stories.id, storyId)))
  )
}

export async function readCard(db: DrizzleDb, id: string) {
  return withCardSnapshot(
    db,
    async (tx) =>
      foldRows(await cardRows(tx, eq(lorebookEntries.id, id))).cards[0] ?? null
  )
}

/** Keep card identity stable through revisions and distinct across deletions. */
export async function readLiveLoreEntities(
  tx: DrizzleTx,
  storyId: string,
  beforePosition?: number
) {
  const rows = await cardRows(tx, eq(stories.id, storyId))
  const live = new Set(
    foldRows(rows, beforePosition).cards.map((card) => card.id)
  )
  const identities = new Map<string, string>()
  for (const { card } of rows) {
    if (card && live.has(card.id))
      identities.set(card.id, card.stateIncarnation)
  }
  return identities
}

/** Every writer takes this lock before inspecting state a card pass can change. */
export async function lockLoreStory(
  tx: DrizzleTx,
  scope: { storyId: string } | { cardId: string }
) {
  const storyId =
    "storyId" in scope
      ? scope.storyId
      : tx
          .select({ storyId: lorebookEntries.storyId })
          .from(lorebookEntries)
          .where(eq(lorebookEntries.id, scope.cardId))
  const [row] = await tx
    .select({ id: stories.id })
    .from(stories)
    .where(eq(stories.id, storyId))
    .for("update")
  return row
}

export interface LoreMatch {
  id: string
  storyId: string
  storyTitle: string
  name: string
  content: string
}

/** Find candidates in SQL, then keep only matches in the currently visible text. */
export async function searchCards(
  db: DrizzleDb,
  pattern: string,
  storyId: string | undefined,
  limit: number
): Promise<LoreMatch[]> {
  return withCardSnapshot(db, async (tx) => {
    const candidateRevision = alias(loreRevisions, "candidate_revision")
    const joined = await cardRows(
      tx,
      and(
        storyId === undefined ? undefined : eq(stories.id, storyId),
        or(
          ilike(lorebookEntries.name, pattern),
          ilike(lorebookEntries.content, pattern),
          exists(
            tx
              .select({ id: candidateRevision.id })
              .from(candidateRevision)
              .where(
                and(
                  eq(candidateRevision.loreEntryId, lorebookEntries.id),
                  or(
                    ilike(candidateRevision.name, pattern),
                    ilike(candidateRevision.content, pattern)
                  )
                )
              )
          )
        )
      ),
      pattern
    )
    const groups = Map.groupBy(joined, (row) => row.storyId)
    const results: LoreMatch[] = []
    for (const id of [...groups.keys()].sort()) {
      const rows = groups.get(id)!
      const storyTitle = rows[0].storyTitle
      const matchedText = new Set<string>()
      for (const row of rows) {
        if (row.baseMatch && row.card)
          matchedText.add(
            JSON.stringify([row.card.id, row.card.name, row.card.content])
          )
        if (row.revisionMatch && row.revision)
          matchedText.add(
            JSON.stringify([
              row.revision.loreEntryId,
              row.revision.name,
              row.revision.content,
            ])
          )
      }
      for (const { id, storyId, name, content } of foldRows(rows).cards) {
        if (!matchedText.has(JSON.stringify([id, name, content]))) continue
        results.push({ id, storyId, storyTitle, name, content })
        if (results.length === limit) return results
      }
    }
    return results
  })
}
