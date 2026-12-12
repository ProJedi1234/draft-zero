import { z } from "zod"
import { afterAll, beforeAll, expect, test } from "bun:test"

import { closeDb, getDb, migrateOnce } from "./harness"

const { persistGeneratedEntry } = await import("@/lib/db/entry-writes")
const { getStory, listStoryRecords } = await import("@/lib/db/queries")
const { prepareAtmosphere } =
  await import("@/lib/generation/engine/first-party/atmosphere")
const { openEngineStateRun } = await import("@/lib/generation/engine/state")
const { NO_ORIGIN } = await import("@/lib/services/context")
const { redoStoryOp, undoStoryOp } = await import("@/lib/services/history")
const { createStory, setStoryTintAuto, updateStoryMeta, updateStoryTint } =
  await import("@/lib/services/stories")

beforeAll(migrateOnce)
afterAll(closeDb)

test("checks count on the active take and manual tint survives its history", async () => {
  const db = await getDb()
  const story = await createStory({ title: "Atmosphere fixture" }, NO_ORIGIN)
  if (!story.ok) throw new Error(story.error)
  const { id: storyId } = story.data
  const enabled = await updateStoryMeta(
    { id: storyId, patch: { features: { engine: { enabled: true } } } },
    NO_ORIGIN
  )
  expect(enabled.ok).toBe(true)

  async function publishTint(
    passage: string,
    choice: string,
    retryVariantGroupId?: string
  ) {
    const atmosphere = await prepareAtmosphere(storyId, retryVariantGroupId)
    if (!atmosphere) throw new Error("Atmosphere check wasn't due")
    expect(atmosphere.propose(passage, choice).ok).toBe(true)
    const entryId = crypto.randomUUID()
    const state = await openEngineStateRun(db, {
      storyId,
      runId: entryId,
      retryVariantGroupId,
      fields: [
        {
          moduleId: "journal",
          scope: "module",
          key: "note",
          schema: z.string(),
        },
      ],
    })
    const staged = state.begin()
    const note = staged.forModule("journal")
    expect(
      note.stage([
        {
          type: "set",
          address: { scope: "module", key: "note" },
          value: "!atmosphere\u0000",
        },
      ]).ok
    ).toBe(true)
    expect(staged.commit().ok).toBe(true)
    const published = await persistGeneratedEntry(storyId, passage, {
      entryId,
      variantGroupId: retryVariantGroupId,
      async commitEffects(tx, anchor) {
        await state.commit(tx, anchor)
        expect(await atmosphere.commit(tx, { entryId, passage })).toBeFunction()
      },
    })
    if (!published.ok) throw new Error(published.error)
    return published.data.entry
  }

  const first = await publishTint("The bay held its breath.", "lagoon")
  expect(await prepareAtmosphere(storyId)).toBeNull()
  await db.transaction(
    async (tx) => {
      const [before] = await listStoryRecords({ storyId, tx })
      expect(before?.row.tintHue).toBe(200)
      await publishTint(
        "The coals burned through the night.",
        "ember",
        first.variantGroupId
      )
      expect(await listStoryRecords({ storyId, tx })).toEqual([before!])
      const [after] = await listStoryRecords({ storyId })
      expect(after?.version).not.toBe(before?.version)
      expect(after?.row.tintHue).toBe(25)
    },
    { isolationLevel: "repeatable read" }
  )
  expect((await getStory(storyId))?.tintHue).toBe(25)
  expect((await listStoryRecords({ storyId }))[0]?.row.tintHue).toBe(25)

  expect((await undoStoryOp({ storyId }, NO_ORIGIN)).ok).toBe(true)
  expect((await getStory(storyId))?.tintHue).toBe(200)
  expect((await redoStoryOp({ storyId }, NO_ORIGIN)).ok).toBe(true)
  expect((await getStory(storyId))?.tintHue).toBe(25)

  const pinned = await setStoryTintAuto({ id: storyId, auto: false }, NO_ORIGIN)
  expect(pinned.ok && pinned.data.record.tintHue).toBe(25)
  expect(await prepareAtmosphere(storyId)).toBeNull()
  expect((await undoStoryOp({ storyId }, NO_ORIGIN)).ok).toBe(true)
  expect((await getStory(storyId))?.tintHue).toBe(25)
  const automatic = await setStoryTintAuto(
    { id: storyId, auto: true },
    NO_ORIGIN
  )
  expect(automatic.ok && automatic.data.record.tintHue).toBe(25)
  expect((await getStory(storyId))?.tintHue).toBe(25)

  await publishTint("The harbour disappeared into darkness.", "abyss")
  const disabled = await updateStoryMeta(
    { id: storyId, patch: { features: { engine: { enabled: false } } } },
    NO_ORIGIN
  )
  expect(disabled.ok && disabled.data.record.tintHue).toBe(255)
  expect(
    (await updateStoryTint({ id: storyId, patch: { hue: 60 } }, NO_ORIGIN)).ok
  ).toBe(true)
  const reenabled = await updateStoryMeta(
    { id: storyId, patch: { features: { engine: { enabled: true } } } },
    NO_ORIGIN
  )
  expect(reenabled.ok && reenabled.data.record.tintHue).toBe(60)
  expect((await getStory(storyId))?.tintHue).toBe(60)
})

test("the full and delta cursors include a write stamped in the read's first millisecond", async () => {
  const { setSystemTime } = await import("bun:test")
  const { GET } = await import("@/app/api/store/snapshot/route")
  const url = "http://localhost/api/store/snapshot"
  const stamp = new Date("2030-09-06T12:00:00.081Z")
  setSystemTime(stamp)
  try {
    for (const query of ["", "?since=2030-09-06T12:00:00.080Z"]) {
      const before = await (await GET(new Request(url + query))).json()
      expect(before.serverTime).toBe("2030-09-06T12:00:00.080Z")
      const story = await createStory({ title: "Cursor boundary" }, NO_ORIGIN)
      if (!story.ok) throw new Error(story.error)
      const after = await (
        await GET(new Request(url + "?since=" + before.serverTime))
      ).json()
      expect(after.rows).toContainEqual(
        expect.objectContaining({
          id: story.data.id,
          version: stamp.toISOString(),
        })
      )
    }
  } finally {
    setSystemTime()
  }
})
