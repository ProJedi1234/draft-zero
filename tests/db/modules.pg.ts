import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"
import { asc, eq } from "drizzle-orm"

import { closeDb, getDb, migrateOnce, truncateAll } from "./harness"
import {
  fullManifestFixture,
  manifestFixture,
} from "@/lib/generation/engine/modules/fixtures"

const { NO_ORIGIN } = await import("@/lib/services/context")
const { createStory, deleteStory, duplicateStory } =
  await import("@/lib/services/stories")
const { storyModules } = await import("@/lib/db/schema")
const modules = await import("@/lib/generation/engine/modules/service")

beforeAll(migrateOnce)
beforeEach(truncateAll)
afterAll(closeDb)

async function story(): Promise<string> {
  const created = await createStory({ title: "Module fixture" }, NO_ORIGIN)
  if (!created.ok) throw Error(created.error)
  return created.data.id
}

const core = (version = "1.0.0") =>
  manifestFixture({ id: "core-state", version, name: "Core state" })

test("install, list, and resolve a module with its dependency", async () => {
  const storyId = await story()
  expect(
    await modules.installModule(
      { storyId, manifest: fullManifestFixture() },
      NO_ORIGIN
    )
  ).toMatchObject({
    ok: false,
    code: "conflict",
    error: "inventory needs core-state ^1.0.0, which is not installed.",
  })

  expect(
    await modules.installModule({ storyId, manifest: core() }, NO_ORIGIN)
  ).toMatchObject({ ok: true })
  const installed = await modules.installModule(
    { storyId, manifest: fullManifestFixture() },
    NO_ORIGIN
  )
  expect(installed).toMatchObject({
    ok: true,
    data: { moduleId: "inventory", version: "1.2.0", enabled: true },
  })

  const listed = await modules.listModules({ storyId }, NO_ORIGIN)
  expect(listed.ok && listed.data.modules.map((m) => m.moduleId)).toEqual([
    "core-state",
    "inventory",
  ])
  expect(listed.ok && listed.data.issues).toEqual([])

  const resolved = await modules.resolveStoryModules(storyId)
  expect(resolved.active.map((m) => m.id)).toEqual(["core-state", "inventory"])
  expect(resolved.active[1].skills[0].markdown).toBe(
    "# Carrying\nTrack weight."
  )

  expect(
    await modules.installModule({ storyId, manifest: core() }, NO_ORIGIN)
  ).toMatchObject({
    ok: false,
    code: "conflict",
    error: "Module core-state is already installed.",
  })
})

test("refuses changes that would strand an enabled dependent", async () => {
  const storyId = await story()
  await modules.installModule({ storyId, manifest: core() }, NO_ORIGIN)
  await modules.installModule(
    { storyId, manifest: fullManifestFixture() },
    NO_ORIGIN
  )
  const ref = { storyId, moduleId: "core-state" }

  expect(await modules.disableModule(ref, NO_ORIGIN)).toMatchObject({
    ok: false,
    code: "conflict",
    error: "inventory needs core-state, which is disabled.",
  })
  expect(await modules.uninstallModule(ref, NO_ORIGIN)).toMatchObject({
    ok: false,
    code: "conflict",
  })
  expect(
    await modules.updateModule({ storyId, manifest: core("2.0.0") }, NO_ORIGIN)
  ).toMatchObject({
    ok: false,
    code: "conflict",
    error: "inventory needs core-state ^1.0.0, but 2.0.0 is installed.",
  })

  // A compatible update goes through and keeps the enabled state.
  expect(
    await modules.updateModule({ storyId, manifest: core("1.4.0") }, NO_ORIGIN)
  ).toMatchObject({
    ok: true,
    data: { version: "1.4.0", enabled: true },
  })

  // Disabling the dependent first frees the dependency.
  expect(
    await modules.disableModule({ storyId, moduleId: "inventory" }, NO_ORIGIN)
  ).toMatchObject({
    ok: true,
    data: { enabled: false },
  })
  expect(await modules.disableModule(ref, NO_ORIGIN)).toMatchObject({
    ok: true,
  })
  expect((await modules.resolveStoryModules(storyId)).active).toEqual([])
  expect(
    await modules.enableModule({ storyId, moduleId: "inventory" }, NO_ORIGIN)
  ).toMatchObject({
    ok: false,
    code: "conflict",
  })
  expect(await modules.enableModule(ref, NO_ORIGIN)).toMatchObject({ ok: true })
  expect(
    await modules.enableModule({ storyId, moduleId: "inventory" }, NO_ORIGIN)
  ).toMatchObject({ ok: true })
})

test("keeps installs per story and drops them with the story", async () => {
  const first = await story()
  const second = await story()
  await modules.installModule({ storyId: first, manifest: core() }, NO_ORIGIN)
  expect((await modules.resolveStoryModules(second)).active).toEqual([])

  expect(
    await modules.uninstallModule(
      { storyId: second, moduleId: "core-state" },
      NO_ORIGIN
    )
  ).toMatchObject({
    ok: false,
    code: "not_found",
    error: "Module not installed.",
  })
  await deleteStory({ id: first }, NO_ORIGIN)
  const db = await getDb()
  expect(
    await db.select().from(storyModules).where(eq(storyModules.storyId, first))
  ).toEqual([])
})

test.each(["full", "opening"] as const)(
  "copies every module installation with a %s story copy",
  async (scope) => {
    const storyId = await story()
    expect(
      await modules.installModule({ storyId, manifest: core() }, NO_ORIGIN)
    ).toMatchObject({ ok: true })
    expect(
      await modules.installModule(
        { storyId, manifest: fullManifestFixture(), enabled: false },
        NO_ORIGIN
      )
    ).toMatchObject({ ok: true })
    const db = await getDb()
    await db.insert(storyModules).values({
      storyId,
      moduleId: "legacy-module",
      version: "1.0.0",
      manifestJson: '{"schemaVersion":99}',
      enabled: false,
      installedAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    })
    const rowsFor = (id: string) =>
      db
        .select()
        .from(storyModules)
        .where(eq(storyModules.storyId, id))
        .orderBy(asc(storyModules.moduleId))

    const source = await rowsFor(storyId)
    expect(source).toHaveLength(3)
    const copied = await duplicateStory({ id: storyId, scope }, NO_ORIGIN)
    if (!copied.ok) throw Error(copied.error)
    const copyId = copied.data.id
    expect(await rowsFor(copyId)).toEqual(
      source.map((row) => ({ ...row, storyId: copyId }))
    )
    expect(
      (await modules.resolveStoryModules(copyId)).active.map((m) => m.id)
    ).toEqual(["core-state"])

    expect(
      await modules.enableModule(
        { storyId: copyId, moduleId: "inventory" },
        NO_ORIGIN
      )
    ).toMatchObject({ ok: true })
    expect(await rowsFor(storyId)).toEqual(source)
  }
)

test("reports unknown stories, invalid input, and stored rows that stopped validating", async () => {
  expect(
    await modules.listModules({ storyId: "nope" }, NO_ORIGIN)
  ).toMatchObject({ ok: false, code: "not_found" })
  expect(
    await modules.installModule(
      { storyId: "nope", manifest: core() },
      NO_ORIGIN
    )
  ).toMatchObject({
    ok: false,
    code: "not_found",
    error: "Story not found.",
  })
  expect(
    await modules.installModule(
      { storyId: "bad id!", manifest: core() },
      NO_ORIGIN
    )
  ).toMatchObject({ ok: false, code: "invalid", error: "Invalid story id." })

  const storyId = await story()
  expect(
    await modules.installModule(
      { storyId, manifest: { ...core(), version: "one" } },
      NO_ORIGIN
    )
  ).toMatchObject({
    ok: false,
    code: "invalid",
    error: "Use a MAJOR.MINOR.PATCH version.",
  })

  await modules.installModule({ storyId, manifest: core() }, NO_ORIGIN)
  const db = await getDb()
  await db.update(storyModules).set({ manifestJson: '{"schemaVersion":99}' })
  const listed = await modules.listModules({ storyId }, NO_ORIGIN)
  expect(listed.ok && listed.data.issues.map((i) => i.kind)).toEqual([
    "invalid_manifest",
  ])
  const ref = { storyId, moduleId: "core-state" }
  expect(await modules.enableModule(ref, NO_ORIGIN)).toMatchObject({
    ok: false,
    code: "conflict",
  })
  // A broken row never blocks its repair.
  expect(
    await modules.updateModule({ storyId, manifest: core("1.0.1") }, NO_ORIGIN)
  ).toMatchObject({
    ok: true,
    data: { version: "1.0.1", enabled: true },
  })
  expect(
    (await modules.resolveStoryModules(storyId)).active.map((m) => m.id)
  ).toEqual(["core-state"])
  expect(await modules.uninstallModule(ref, NO_ORIGIN)).toMatchObject({
    ok: true,
  })
})

test("serializes concurrent installs per story", async () => {
  const storyId = await story()
  const results = await Promise.all(
    [0, 1, 2].map(() =>
      modules.installModule({ storyId, manifest: core() }, NO_ORIGIN)
    )
  )
  expect(results.filter((r) => r.ok)).toHaveLength(1)
  expect(results.filter((r) => !r.ok).map((r) => !r.ok && r.code)).toEqual([
    "conflict",
    "conflict",
  ])
})
