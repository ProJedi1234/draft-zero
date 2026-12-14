// lib/db/cost-queries.ts — Read layer for the spend ledger.
//
// Kept apart from lib/db/queries.ts because these are aggregates over
// generation_calls rather than reads of the manuscript, and because every cost
// surface in the app imports from exactly one place.
//
// Two rules hold in every query here:
//
//   1. `status <> 'streaming'` — a call still in flight has no cost yet, and a
//      row orphaned by a dead process would otherwise sit in a total forever.
//   2. Money is summed IN SQL and cast to text. It never becomes a JS number.
//      Per-call prices carry eight or nine decimal places and the whole point of
//      the ledger is that a few thousand of them add up to a figure the writer
//      compares against a credit balance; a float would drift in exactly the
//      digit being checked.
//
// NULL and 0 are different answers everywhere below. NULL is "OpenRouter never
// priced this call"; the counts of those rows come back beside every total so
// the UI can say "$0.42+" instead of presenting an undercount as exact.

import { and, asc, eq, isNull, ne, sql } from "drizzle-orm"

import {
  kindsForPart,
  rolesForPart,
  SPEND_PART_BY_KIND,
  SPEND_PART_BY_ROLE,
  SPEND_PARTS,
  SPEND_PURPOSE_BY_PART,
  SPEND_PURPOSES,
} from "@/lib/spend-purpose"
import { zonedDayStart } from "@/lib/time-zone"
import type {
  EntrySpendRow,
  GlobalCostSummary,
  ImageModelSpendRow,
  ModelShareRow,
  ModelSpendRow,
  PurposeSpendRow,
  SpendDay,
  SpendPart,
  SpendPurpose,
  StoryCostProfile,
  StorySpendRow,
  TurnSpendRow,
} from "@/lib/types"

import { getDb } from "./client"
import { generationCalls, storyEntries, stories } from "./schema"

/** Rows that have resolved — the only ones any figure is built from. */
const settled = ne(generationCalls.status, "streaming")

/**
 * The picture itself, and only it. "illustrate-prompt" is deliberately on the
 * other side of this line: it is a token-billed text call like any other, and
 * the whole reason the kinds are distinct is so dollars-per-image and
 * dollars-per-token never end up in one figure (see GenerationRequestKind).
 */
const imageCall = eq(generationCalls.requestKind, "illustrate")

/** The filtered-sum twin of `totalUsd`, for the picture slice of a window. */
const imageUsd = sql<string>`coalesce(sum(${generationCalls.costUsd}) filter (where ${generationCalls.requestKind} = 'illustrate'), 0)::text`

/** `coalesce(sum(cost_usd), 0)::text` — the house total. */
const totalUsd = sql<string>`coalesce(sum(${generationCalls.costUsd}), 0)::text`

const callCount = sql<number>`count(*)::int`

const unpricedCount = sql<number>`count(*) filter (where ${generationCalls.costUsd} is null)::int`

/**
 * A token total. float8, not int: sum() of an int column is a bigint, and an
 * ::int cast of it overflows past 2.1B tokens. float8 is exact far beyond that.
 */
function tokenSum(
  column:
    | typeof generationCalls.promptTokens
    | typeof generationCalls.completionTokens
) {
  return sql<number>`coalesce(sum(${column}), 0)::float8`
}

/**
 * Cache figures. NULL when no row reported the column, because a provider that
 * never says is not one with a 0% hit rate. The prompt total covers only rows
 * that reported reads, so the rate is not diluted by providers that stay silent.
 */
const cacheColumns = {
  cachedPromptTokens: sql<
    number | null
  >`sum(${generationCalls.cachedPromptTokens})::float8`,
  cacheWriteTokens: sql<
    number | null
  >`sum(${generationCalls.cacheWriteTokens})::float8`,
  cacheReportedPromptTokens: sql<number>`coalesce(sum(${generationCalls.promptTokens}) filter (where ${generationCalls.cachedPromptTokens} is not null), 0)::float8`,
}

/**
 * A calendar day key from an ISO-8601 `text` timestamp, bucketed in `timeZone`.
 *
 * Bucketing needs a real conversion, so unlike everything else in this module
 * it cannot stay on the raw text. Only the GROUP BY pays: the range predicates
 * still compare plain ISO strings, so the (created_at) index scans and this
 * runs over rows already narrowed to the window.
 */
function dayKey(timeZone: string) {
  return sql<string>`to_char(${generationCalls.createdAt}::timestamptz at time zone ${timeZone}::text, 'YYYY-MM-DD')`
}

/**
 * `case when role = 'agent' then 'agent' else case request_kind … end end`,
 * from the shared maps, with each part mapped through `to`.
 */
function partCase(to: (part: SpendPart) => string) {
  // Inlined rather than bound: the values are code constants, never input.
  const roles = Object.entries(SPEND_PART_BY_ROLE).map(
    ([role, part]) => `when '${role}' then '${to(part)}'`
  )
  const kinds = Object.entries(SPEND_PART_BY_KIND).map(
    ([kind, part]) => `when '${kind}' then '${to(part)}'`
  )
  return sql.raw(
    `case "generation_calls"."role" ${roles.join(" ")} else case "generation_calls"."request_kind" ${kinds.join(" ")} end end`
  )
}

function quoted(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(", ")
}

/** The calls that land on one ledger line, as a FILTER predicate. */
function partFilter(part: SpendPart) {
  const roles = rolesForPart(part)
  const kinds = kindsForPart(part)
  const arms = [
    roles.length > 0 && `"generation_calls"."role" in (${quoted(roles)})`,
    kinds.length > 0 &&
      `("generation_calls"."role" is null and "generation_calls"."request_kind" in (${quoted(kinds)}))`,
  ].filter(Boolean)
  return sql.raw(`(${arms.length > 0 ? arms.join(" or ") : "false"})`)
}

/**
 * Purpose totals, each purpose's lines, and the models behind it, summed in
 * one GROUPING SETS pass so no figure is ever added up in JS.
 */
async function readPerPurpose(
  db: Awaited<ReturnType<typeof getDb>>,
  scope: ReturnType<typeof and>
): Promise<PurposeSpendRow[]> {
  const rows = await db
    .select({
      purpose: sql<SpendPurpose | null>`${partCase(
        (part) => SPEND_PURPOSE_BY_PART[part]
      )}`.as("purpose"),
      part: sql<SpendPart | null>`${partCase((part) => part)}`.as("part"),
      modelId: sql<string | null>`${generationCalls.modelId}`.as("model"),
      costUsd: totalUsd,
      calls: callCount,
      unpricedCalls: unpricedCount,
    })
    .from(generationCalls)
    .where(scope)
    .groupBy(
      sql`grouping sets ((purpose), (purpose, part), (purpose, "generation_calls"."model_id"))`
    )
    .orderBy(sql`sum(${generationCalls.costUsd}) desc nulls last`)

  return SPEND_PURPOSES.flatMap((purpose) => {
    const mine = rows.filter((row) => row.purpose === purpose)
    const total = mine.find((row) => row.part === null && row.modelId === null)
    if (!total) return []
    const figure = (row: (typeof rows)[number]) => ({
      costUsd: row.costUsd,
      calls: row.calls,
      unpricedCalls: row.unpricedCalls,
    })
    return [
      {
        purpose,
        ...figure(total),
        parts: SPEND_PARTS.flatMap((part) => {
          const row = mine.find((r) => r.part === part && r.modelId === null)
          return row ? [{ part, ...figure(row) }] : []
        }),
        models: mine
          .filter((row) => row.part === null && row.modelId !== null)
          .map((row) => ({ modelId: row.modelId as string, ...figure(row) })),
      },
    ]
  })
}

/**
 * Every surviving passage and what its slot cost: the take that opened it, the
 * re-rolls tried in it, the agent rounds behind them, and the world passes it
 * caused.
 */
async function readPerTurn(
  db: Awaited<ReturnType<typeof getDb>>,
  storyId: string
): Promise<TurnSpendRow[]> {
  const slot = storyEntries.variantGroupId
  const sumOf = (part: SpendPart) =>
    sql<
      string | null
    >`(sum(${generationCalls.costUsd}) filter (where ${partFilter(part)}))::text`

  return db
    .select({
      entryId: storyEntries.id,
      position: storyEntries.position,
      takeUsd: sumOf("take"),
      rerollUsd: sumOf("reroll"),
      agentUsd: sumOf("agent"),
      rerolls: sql<number>`(count(${generationCalls.id}) filter (where ${partFilter("reroll")}))::int`,
      worldUsd: sumOf("world"),
      cardsUsd: sumOf("cards"),
      // count(id), not count(*): a passage with no calls still yields one
      // all-NULL joined row, and that is not an unpriced call.
      unpricedCalls: sql<number>`(count(${generationCalls.id}) filter (where ${generationCalls.costUsd} is null))::int`,
    })
    .from(storyEntries)
    .leftJoin(
      generationCalls,
      and(
        eq(generationCalls.storyId, storyId),
        settled,
        // One key, so the join can hash. The columns never overlap: only
        // background calls and agent rounds carry a subject, and neither
        // becomes a passage.
        eq(
          sql`coalesce(${generationCalls.subjectGroupId}, ${generationCalls.origVariantGroupId})`,
          slot
        )
      )
    )
    .where(
      and(
        eq(storyEntries.storyId, storyId),
        isNull(storyEntries.deletedAt),
        eq(storyEntries.isActive, true),
        eq(storyEntries.source, "generated")
      )
    )
    .groupBy(storyEntries.id)
    .orderBy(asc(storyEntries.position))
}

/**
 * Everything the story-header ledger shows, in five parallel round trips.
 *
 * `perEntry` is the native sparkline's data and is deliberately LEFT-joined from the
 * manuscript side: a passage with no ledger row (imported, pre-ledger, or from
 * a call the recorder missed) is a point with an unknown cost, not a point at
 * zero and not a missing point.
 */
export async function getStoryCostProfile(
  storyId: string
): Promise<StoryCostProfile> {
  const db = await getDb()
  const scope = and(eq(generationCalls.storyId, storyId), settled)

  const [totals, perModel, perEntry, perPurpose, perTurn] = await Promise.all([
    db
      .select({
        totalUsd,
        calls: callCount,
        unpricedCalls: unpricedCount,
        abortedCalls: sql<number>`count(*) filter (where ${generationCalls.status} = 'aborted')::int`,
        promptTokens: tokenSum(generationCalls.promptTokens),
        completionTokens: tokenSum(generationCalls.completionTokens),
        ...cacheColumns,
      })
      .from(generationCalls)
      .where(scope)
      .then((rows) => rows[0]),
    db
      .select({
        modelId: generationCalls.modelId,
        costUsd: totalUsd,
        calls: callCount,
      })
      .from(generationCalls)
      .where(scope)
      .groupBy(generationCalls.modelId)
      .orderBy(sql`sum(${generationCalls.costUsd}) desc nulls last`),
    db
      .select({
        entryId: storyEntries.id,
        position: storyEntries.position,
        costUsd: sql<string | null>`sum(${generationCalls.costUsd})::text`,
      })
      .from(storyEntries)
      .leftJoin(
        generationCalls,
        and(
          eq(generationCalls.storyId, storyId),
          settled,
          // The narrator row by its entry, agent rounds by their run: an
          // engine passage's entry id is its run id.
          eq(
            sql`coalesce(${generationCalls.runId}, ${generationCalls.storyEntryId})`,
            storyEntries.id
          )
        )
      )
      .where(
        and(
          eq(storyEntries.storyId, storyId),
          isNull(storyEntries.deletedAt),
          eq(storyEntries.isActive, true),
          eq(storyEntries.source, "generated")
        )
      )
      .groupBy(storyEntries.id)
      .orderBy(asc(storyEntries.position)),
    readPerPurpose(db, scope),
    readPerTurn(db, storyId),
  ])

  return {
    totalUsd: totals?.totalUsd ?? "0",
    calls: totals?.calls ?? 0,
    unpricedCalls: totals?.unpricedCalls ?? 0,
    abortedCalls: totals?.abortedCalls ?? 0,
    promptTokens: totals?.promptTokens ?? 0,
    completionTokens: totals?.completionTokens ?? 0,
    cachedPromptTokens: totals?.cachedPromptTokens ?? null,
    cacheWriteTokens: totals?.cacheWriteTokens ?? null,
    cacheReportedPromptTokens: totals?.cacheReportedPromptTokens ?? 0,
    perModel: perModel satisfies ModelShareRow[],
    perEntry: perEntry satisfies EntrySpendRow[],
    perPurpose,
    perTurn,
  }
}

/**
 * The "where am I right now" figures. One pass over the ledger with three
 * filtered sums, because they differ only in their lower bound and a scan of a
 * few thousand rows is cheaper than three of them.
 *
 * Spans deleted stories on purpose: story_id is SET NULL, not cascade, so
 * deleting a manuscript does not un-spend what it cost.
 */
export async function getGlobalCostSummary(
  timeZone: string
): Promise<GlobalCostSummary> {
  const db = await getDb()
  const today = zonedDayStart(0, timeZone)
  // Seven days INCLUDING today, which is what "this week" means to someone
  // looking at a spend figure.
  const weekStart = zonedDayStart(6, timeZone)

  const row = await db
    .select({
      todayUsd: sql<string>`coalesce(sum(${generationCalls.costUsd}) filter (where ${generationCalls.createdAt} >= ${today}), 0)::text`,
      weekUsd: sql<string>`coalesce(sum(${generationCalls.costUsd}) filter (where ${generationCalls.createdAt} >= ${weekStart}), 0)::text`,
      allTimeUsd: totalUsd,
      todayImageUsd: sql<string>`coalesce(sum(${generationCalls.costUsd}) filter (where ${generationCalls.requestKind} = 'illustrate' and ${generationCalls.createdAt} >= ${today}), 0)::text`,
      weekImageUsd: sql<string>`coalesce(sum(${generationCalls.costUsd}) filter (where ${generationCalls.requestKind} = 'illustrate' and ${generationCalls.createdAt} >= ${weekStart}), 0)::text`,
      allTimeImageUsd: imageUsd,
      unpricedCalls: unpricedCount,
      // Counted per window for the same reason the sums are: a "+" on today's
      // figure has to mean "today contains something unpriced", not "the ledger
      // does somewhere".
      todayUnpricedCalls: sql<number>`count(*) filter (where ${generationCalls.costUsd} is null and ${generationCalls.createdAt} >= ${today})::int`,
      weekUnpricedCalls: sql<number>`count(*) filter (where ${generationCalls.costUsd} is null and ${generationCalls.createdAt} >= ${weekStart})::int`,
      todayImageUnpricedCalls: sql<number>`count(*) filter (where ${generationCalls.costUsd} is null and ${generationCalls.requestKind} = 'illustrate' and ${generationCalls.createdAt} >= ${today})::int`,
      weekImageUnpricedCalls: sql<number>`count(*) filter (where ${generationCalls.costUsd} is null and ${generationCalls.requestKind} = 'illustrate' and ${generationCalls.createdAt} >= ${weekStart})::int`,
      allTimeImageUnpricedCalls: sql<number>`count(*) filter (where ${generationCalls.costUsd} is null and ${generationCalls.requestKind} = 'illustrate')::int`,
    })
    .from(generationCalls)
    .where(settled)
    .then((rows) => rows[0])

  return {
    todayUsd: row?.todayUsd ?? "0",
    weekUsd: row?.weekUsd ?? "0",
    allTimeUsd: row?.allTimeUsd ?? "0",
    todayImageUsd: row?.todayImageUsd ?? "0",
    weekImageUsd: row?.weekImageUsd ?? "0",
    allTimeImageUsd: row?.allTimeImageUsd ?? "0",
    unpricedCalls: row?.unpricedCalls ?? 0,
    todayUnpricedCalls: row?.todayUnpricedCalls ?? 0,
    weekUnpricedCalls: row?.weekUnpricedCalls ?? 0,
    todayImageUnpricedCalls: row?.todayImageUnpricedCalls ?? 0,
    weekImageUnpricedCalls: row?.weekImageUnpricedCalls ?? 0,
    allTimeImageUnpricedCalls: row?.allTimeImageUnpricedCalls ?? 0,
  }
}

/**
 * Spend per local day over the last `days` days, oldest first, empty days
 * absent. "Local" is `timeZone`, the same clock the caller's window bounds and
 * captions come from.
 *
 * Zero-filling is the caller's job: a `generate_series` join is more machinery
 * than a sparkline is worth, and a chart that wants gaps drawn as gaps would
 * have to undo it.
 *
 * `timeZone` has no default: a defaulted "UTC" is the bug this replaced.
 */
export async function getSpendByDay(
  timeZone: string,
  days = 30
): Promise<SpendDay[]> {
  const db = await getDb()
  const since = zonedDayStart(Math.max(0, days - 1), timeZone)
  // GROUP BY 1, never the expression again: the zone is a bound parameter, so
  // repeating it emits $1 in the SELECT and $2 in the GROUP BY, which Postgres
  // rejects as different expressions. The ordinal needs `day` to stay first.
  return db
    .select({
      day: dayKey(timeZone),
      costUsd: totalUsd,
      imageUsd,
      calls: callCount,
    })
    .from(generationCalls)
    .where(and(settled, sql`${generationCalls.createdAt} >= ${since}`))
    .groupBy(sql`1`)
    .orderBy(sql`1 asc`)
}

/**
 * All-time spend per story, biggest first.
 *
 * Grouped on orig_story_id, the FK-free copy of the id stamped at mint and
 * never nulled. story_id would collapse every deleted story into one NULL
 * group, and the title snapshot can't split them back apart without also
 * splitting a live story that was ever renamed. The original id is stable
 * through rename and deletion alike: one line per story that ever existed.
 *
 * The title is coalesced through three sources so a deleted story keeps an
 * honest line rather than vanishing — the money left the account whatever
 * became of the manuscript.
 */
export async function getSpendByStory(): Promise<StorySpendRow[]> {
  const db = await getDb()

  return db
    .select({
      // stories.id, not generationCalls.storyId: within an orig group the FK is
      // uniformly the same id or uniformly NULL (SET NULL hits every row in one
      // statement), and the joined column is already in the GROUP BY.
      storyId: stories.id,
      title: sql<string>`coalesce(${stories.title}, max(${generationCalls.storyTitle}), 'Deleted story')`,
      isDeleted: sql<boolean>`(${stories.id} is null)`,
      costUsd: totalUsd,
      calls: callCount,
    })
    .from(generationCalls)
    .leftJoin(stories, eq(stories.id, generationCalls.storyId))
    .where(settled)
    .groupBy(generationCalls.origStoryId, stories.id, stories.title)
    .orderBy(sql`sum(${generationCalls.costUsd}) desc nulls last`)
}

/**
 * All-time spend per TEXT model, biggest first. Image models are excluded and
 * get their own query below: a row here is read in tokens, and an image call
 * has none — it would sit in this list as "0/0" and drag per-image dollars
 * into a per-token ranking. No index on model_id and none wanted: this groups
 * a few thousand rows in memory, which is free, and an index would be write
 * cost on every generation for it.
 */
export async function getSpendByModel(): Promise<ModelSpendRow[]> {
  const db = await getDb()

  return db
    .select({
      modelId: generationCalls.modelId,
      costUsd: totalUsd,
      calls: callCount,
      promptTokens: tokenSum(generationCalls.promptTokens),
      completionTokens: tokenSum(generationCalls.completionTokens),
      ...cacheColumns,
    })
    .from(generationCalls)
    .where(and(settled, ne(generationCalls.requestKind, "illustrate")))
    .groupBy(generationCalls.modelId)
    .orderBy(sql`sum(${generationCalls.costUsd}) desc nulls last`)
}

/**
 * All-time spend per image model, biggest first, in the units a picture is
 * billed in: a count of images and an average price per image.
 *
 * The average is over PRICED pictures only — `avg` skips NULLs on its own —
 * and comes back NULL when none were, which the formatter renders as "—"
 * rather than a made-up $0. Computed in SQL like every other money figure:
 * dividing two floats in JS would drift in the digit being read.
 */
export async function getSpendByImageModel(): Promise<ImageModelSpendRow[]> {
  const db = await getDb()

  return db
    .select({
      modelId: generationCalls.modelId,
      costUsd: totalUsd,
      images: callCount,
      avgUsd: sql<string | null>`avg(${generationCalls.costUsd})::text`,
      unpricedImages: unpricedCount,
    })
    .from(generationCalls)
    .where(and(settled, imageCall))
    .groupBy(generationCalls.modelId)
    .orderBy(sql`sum(${generationCalls.costUsd}) desc nulls last`)
}

/**
 * Spend since an ISO instant, optionally scoped to one story — the "session so
 * far" readout.
 *
 * There is no session concept in the schema and it does not need one: a session
 * is a client-side fact (an ISO string pinned in sessionStorage at boot), and
 * every question it answers is answered by a timestamp bound. The
 * (story_id, created_at) index serves the scoped form directly.
 */
export async function getSpendSince(
  sinceIso: string,
  storyId?: string
): Promise<{ costUsd: string; calls: number; unpricedCalls: number }> {
  const db = await getDb()

  const row = await db
    .select({
      costUsd: totalUsd,
      calls: callCount,
      unpricedCalls: unpricedCount,
    })
    .from(generationCalls)
    .where(
      and(
        settled,
        sql`${generationCalls.createdAt} >= ${sinceIso}`,
        storyId ? eq(generationCalls.storyId, storyId) : undefined
      )
    )
    .then((rows) => rows[0])

  return {
    costUsd: row?.costUsd ?? "0",
    calls: row?.calls ?? 0,
    unpricedCalls: row?.unpricedCalls ?? 0,
  }
}
