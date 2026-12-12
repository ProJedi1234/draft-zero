import "server-only"

import { and, desc, eq, inArray, isNull, lt, like } from "drizzle-orm"

import type { DrizzleDb, DrizzleTx } from "@/lib/db/client"
import {
  engineStateEffects,
  storyEntries,
  type StoryRow,
} from "@/lib/db/schema"
import { decodeOps } from "@/lib/generation/engine/state/ops"
import { STORY_TINTS } from "@/lib/story-tint"
import { parseStoryFeatures } from "@/lib/world/features"

// A leading ! keeps this owner outside the manifest module id grammar.
export const ATMOSPHERE_STATE_OWNER = "!atmosphere"
export const ATMOSPHERE_STATE_ADDRESS = {
  scope: "module",
  key: "check",
} as const
const EPOCH_KEY = "internalTintEpoch"

export type AtmosphereStory = Pick<
  StoryRow,
  "id" | "featuresJson" | "tintAuto" | "tintHue" | "tintStrength"
>

export function atmosphereEpoch(featuresJson: string | null): string | null {
  if (!featuresJson) return null
  try {
    const epoch: unknown = JSON.parse(featuresJson)?.[EPOCH_KEY]
    return typeof epoch === "string" ? epoch : null
  } catch {
    return null
  }
}

export function withAtmosphereEpoch(
  featuresJson: string | null,
  epoch: string
) {
  return JSON.stringify({
    ...parseStoryFeatures(featuresJson),
    [EPOCH_KEY]: epoch,
  })
}

export function atmosphereTint(id: unknown) {
  return STORY_TINTS.find((tint) => tint.id === id)
}

export function usesEngineAtmosphere(story: AtmosphereStory) {
  return (
    story.tintAuto &&
    parseStoryFeatures(story.featuresJson).engine?.enabled === true
  )
}

export async function readAtmosphereChecks(
  db: DrizzleDb | DrizzleTx,
  storyIds: string[],
  beforePosition?: number
) {
  const rows = await db
    .select({
      storyId: engineStateEffects.storyId,
      entryId: storyEntries.id,
      position: storyEntries.position,
      opsJson: engineStateEffects.opsJson,
    })
    .from(engineStateEffects)
    .innerJoin(
      storyEntries,
      and(
        eq(storyEntries.id, engineStateEffects.entryId),
        eq(storyEntries.storyId, engineStateEffects.storyId),
        eq(storyEntries.variantGroupId, engineStateEffects.variantGroupId)
      )
    )
    .where(
      and(
        inArray(engineStateEffects.storyId, storyIds),
        eq(storyEntries.isActive, true),
        isNull(storyEntries.deletedAt),
        beforePosition === undefined
          ? undefined
          : lt(storyEntries.position, beforePosition),
        like(engineStateEffects.opsJson, `%${ATMOSPHERE_STATE_OWNER}%`)
      )
    )
    .orderBy(desc(storyEntries.position))
  return rows.flatMap(({ opsJson, ...row }) => {
    const owned = decodeOps(opsJson).find(
      ({ moduleId }) => moduleId === ATMOSPHERE_STATE_OWNER
    )
    const check = owned?.op.type === "set" ? owned.op.value : null
    if (
      check === null ||
      typeof check !== "object" ||
      !("choice" in check) ||
      !("epoch" in check)
    )
      return []
    const { choice, epoch } = check
    if (
      typeof choice !== "string" ||
      (choice !== "keep" && !atmosphereTint(choice)) ||
      (epoch !== null && typeof epoch !== "string")
    )
      return []
    return [{ ...row, choice, epoch }]
  })
}

export function effectiveAtmosphere(
  story: AtmosphereStory,
  checks: Awaited<ReturnType<typeof readAtmosphereChecks>>
) {
  const epoch = atmosphereEpoch(story.featuresJson)
  const check = checks.find(
    (candidate) =>
      candidate.storyId === story.id &&
      candidate.epoch === epoch &&
      candidate.choice !== "keep"
  )
  const tint = atmosphereTint(check?.choice)
  return {
    tintHue: tint?.hue ?? story.tintHue,
    tintStrength: tint?.strength ?? story.tintStrength,
  }
}

export async function projectAtmospheres<T extends AtmosphereStory>(
  db: DrizzleDb | DrizzleTx,
  rows: T[]
): Promise<T[]> {
  const enabled = new Set(
    rows.filter(usesEngineAtmosphere).map((row) => row.id)
  )
  if (!enabled.size) return rows
  const checks = await readAtmosphereChecks(db, [...enabled])
  if (!checks.length) return rows
  const byStory = new Map<string, typeof checks>()
  for (const check of checks) {
    const existing = byStory.get(check.storyId)
    if (existing) existing.push(check)
    else byStory.set(check.storyId, [check])
  }
  return rows.map((row) =>
    enabled.has(row.id)
      ? { ...row, ...effectiveAtmosphere(row, byStory.get(row.id) ?? []) }
      : row
  )
}
