import "server-only"

import { and, count, desc, eq, gt, isNull, lt } from "drizzle-orm"

import {
  ATMOSPHERE_STATE_ADDRESS,
  ATMOSPHERE_STATE_OWNER,
  atmosphereEpoch,
  atmosphereTint,
  effectiveAtmosphere,
  readAtmosphereChecks,
  usesEngineAtmosphere,
  type AtmosphereStory,
} from "@/lib/db/atmosphere"
import { getDb, type DrizzleDb, type DrizzleTx } from "@/lib/db/client"
import { getAppSettings, listStoryRecords } from "@/lib/db/queries"
import {
  engineStateEffects,
  modelProfiles,
  stories,
  storyEntries,
} from "@/lib/db/schema"
import { storyVersionBump } from "@/lib/db/story-version"
import {
  atmosphereIsStopped,
  clearAtmosphereFailureStreak,
  liveIo,
  runAtmosphereForStory,
} from "@/lib/generation/atmosphere"
import { decodeOps } from "../state/ops"
import { TINT_MOODS } from "@/lib/generation/atmosphere-prompt"
import { publishStoryUpsert } from "@/lib/services/commit"
import { STORY_TINTS } from "@/lib/story-tint"
import { publishBus } from "@/lib/sync/bus"
import type { AtmospherePhase } from "@/lib/sync/types"

type Handle = DrizzleDb | DrizzleTx
type Choice = { passage: string; tintId: string }
type Snapshot = { epoch: string | null; previousCheck: string | null }

async function recentPassage(db: Handle, storyId: string) {
  const [entry] = await db
    .select({
      id: storyEntries.id,
      position: storyEntries.position,
      variantGroupId: storyEntries.variantGroupId,
      text: storyEntries.text,
    })
    .from(storyEntries)
    .where(
      and(
        eq(storyEntries.storyId, storyId),
        eq(storyEntries.isActive, true),
        isNull(storyEntries.deletedAt)
      )
    )
    .orderBy(desc(storyEntries.position))
    .limit(1)
  return entry
}

async function checkHistory(
  db: Handle,
  story: AtmosphereStory,
  beforePosition?: number
) {
  const epoch = atmosphereEpoch(story.featuresJson)
  const checks = await readAtmosphereChecks(db, [story.id], beforePosition)
  const lastCheck = checks.find((check) => check.epoch === epoch)
  return {
    lastCheck,
    snapshot: { epoch, previousCheck: lastCheck?.entryId ?? null },
    tint: effectiveAtmosphere(story, checks),
  }
}

async function checkIsDue(
  db: Handle,
  storyId: string,
  history: Awaited<ReturnType<typeof checkHistory>>,
  cadence: number,
  beforePosition?: number
) {
  if (!history.lastCheck || cadence <= 1) return true
  const [result] = await db
    .select({ count: count() })
    .from(storyEntries)
    .where(
      and(
        eq(storyEntries.storyId, storyId),
        eq(storyEntries.isActive, true),
        isNull(storyEntries.deletedAt),
        gt(storyEntries.position, history.lastCheck.position),
        beforePosition === undefined
          ? undefined
          : lt(storyEntries.position, beforePosition)
      )
    )
  return (result?.count ?? 0) + 1 >= cadence
}

async function saveCheck(
  tx: DrizzleTx,
  storyId: string,
  entryId: string,
  choice: Choice,
  expected: Snapshot
) {
  const [story] = await tx
    .select()
    .from(stories)
    .where(eq(stories.id, storyId))
    .for("update")
  if (!story || !usesEngineAtmosphere(story)) return null
  if (atmosphereEpoch(story.featuresJson) !== expected.epoch) return null
  const entry = await recentPassage(tx, storyId)
  if (entry?.id !== entryId || entry.text !== choice.passage) return null
  const history = await checkHistory(tx, story, entry.position)
  if (history.snapshot.previousCheck !== expected.previousCheck) return null

  const tint = atmosphereTint(choice.tintId)
  const painted = tint !== undefined && history.tint.tintHue !== tint.hue
  const op = {
    moduleId: ATMOSPHERE_STATE_OWNER,
    op: {
      type: "set",
      address: ATMOSPHERE_STATE_ADDRESS,
      value: { choice: painted ? tint.id : "keep", epoch: expected.epoch },
    },
  }
  // The story lock also serializes a late fallback with its passage writer.
  // Decode in JS because valid state strings can contain escaped NULs.
  const [effects] = await tx
    .select({ opsJson: engineStateEffects.opsJson })
    .from(engineStateEffects)
    .where(eq(engineStateEffects.entryId, entryId))
  if (!effects) return null
  const ops = decodeOps(effects.opsJson)
  if (ops.some((item) => item.moduleId === ATMOSPHERE_STATE_OWNER)) return null
  await tx
    .update(engineStateEffects)
    .set({ opsJson: JSON.stringify([...ops, op]) })
    .where(eq(engineStateEffects.entryId, entryId))
  return painted ? ("painted" as const) : ("kept" as const)
}

export function announceAtmosphere(
  storyId: string,
  phase: AtmospherePhase,
  message: string | null = null
) {
  publishBus({ kind: "atmosphere", storyId, phase, message })
}

export async function prepareAtmosphere(
  storyId: string,
  retryVariantGroupId?: string
) {
  if (atmosphereIsStopped(storyId)) return null
  const db = await getDb()
  const [row] = await db
    .select({ story: stories, profileZdr: modelProfiles.zdr })
    .from(stories)
    .leftJoin(modelProfiles, eq(modelProfiles.id, stories.profileId))
    .where(eq(stories.id, storyId))
  if (!row || !usesEngineAtmosphere(row.story)) return null

  const { story, profileZdr } = row
  let beforePosition: number | undefined
  if (retryVariantGroupId !== undefined) {
    const prior = await recentPassage(db, storyId)
    if (prior?.variantGroupId !== retryVariantGroupId) return null
    beforePosition = prior.position
  }
  const [settings, history] = await Promise.all([
    getAppSettings(),
    checkHistory(db, story, beforePosition),
  ])
  if (
    !(await checkIsDue(
      db,
      storyId,
      history,
      settings.atmosphere.passagesBetweenChecks,
      beforePosition
    ))
  )
    return null

  const current = STORY_TINTS.find((tint) => tint.hue === history.tint.tintHue)
  const palette = STORY_TINTS.map(
    (tint) => `${tint.id} (${TINT_MOODS[tint.id] ?? tint.label})`
  ).join(", ")
  let proposal: Choice | undefined
  return {
    requiresZdr:
      settings.requireZdr ||
      settings.atmosphere.zdr ||
      (profileZdr ?? story.zdr),
    properties: {
      atmosphere: {
        type: "string" as const,
        enum: ["keep", ...STORY_TINTS.map((tint) => tint.id)],
      },
    },
    instructions: [
      `Choose atmosphere using the published passage and its lasting scene mood. Palette: ${palette}.`,
      current
        ? `The current tint is ${current.id}. Use "keep" if it still fits. Hold steady through passing changes.`
        : "Choose the tint that best fits the setting and mood, even if several fit.",
    ].join(" "),
    propose(
      passage: string,
      rawChoice: unknown
    ): { ok: boolean; reason?: string } {
      if (!passage.trim())
        return { ok: false, reason: "Atmosphere needs a passage." }
      const tintId =
        rawChoice === "keep" ? "keep" : atmosphereTint(rawChoice)?.id
      if (!tintId) return { ok: false, reason: "Choose a palette id or keep." }
      proposal = { passage: passage.trim(), tintId }
      return { ok: true }
    },
    async commit(
      tx: DrizzleTx,
      { entryId, passage }: { entryId: string; passage: string }
    ) {
      if (proposal?.passage !== passage.trim()) return null
      const phase = await saveCheck(
        tx,
        storyId,
        entryId,
        proposal,
        history.snapshot
      )
      if (!phase) return null
      return () => {
        clearAtmosphereFailureStreak(storyId)
        announceAtmosphere(storyId, phase)
      }
    },
  }
}

/** Run the legacy provider policy against a single committed engine passage. */
export function scheduleAtmosphereFallback(storyId: string, entryId: string) {
  let expected: Snapshot | undefined
  void runAtmosphereForStory(storyId, {
    ...liveIo,
    async getStory() {
      const db = await getDb()
      const [story, entry, settings] = await Promise.all([
        db
          .select()
          .from(stories)
          .where(eq(stories.id, storyId))
          .then((rows) => rows[0]),
        recentPassage(db, storyId),
        getAppSettings(),
      ])
      if (!story || !usesEngineAtmosphere(story) || entry?.id !== entryId)
        return null
      const history = await checkHistory(db, story)
      if (history.lastCheck && history.lastCheck.position >= entry.position)
        return null
      if (
        !(await checkIsDue(
          db,
          storyId,
          history,
          settings.atmosphere.passagesBetweenChecks,
          entry.position
        ))
      )
        return null
      const view = await liveIo.getStory(storyId)
      if (view?.entries.at(-1)?.id !== entryId) return null
      expected = history.snapshot
      return view
    },
    async acceptChoice(story, choice) {
      const passage = story.entries.at(-1)?.text
      if (!expected || passage === undefined) return null
      const snapshot = expected
      const db = await getDb()
      const phase = await db.transaction(async (tx) => {
        const phase = await saveCheck(
          tx,
          storyId,
          entryId,
          {
            passage,
            tintId: choice === "keep" ? choice : choice.id,
          },
          snapshot
        )
        if (phase === "painted") {
          await tx
            .update(stories)
            .set({ updatedAt: storyVersionBump(new Date().toISOString()) })
            .where(eq(stories.id, storyId))
        }
        return phase
      })
      if (phase === "painted") {
        const [record] = await listStoryRecords({ storyId })
        if (record) publishStoryUpsert(record.row, null)
      }
      return phase
    },
  }).catch((error) => console.error("[atmosphere] fallback escaped", error))
}
