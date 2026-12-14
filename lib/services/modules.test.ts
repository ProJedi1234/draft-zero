import { beforeEach, afterEach, expect, test } from "bun:test"

import { manifestFixture } from "@/lib/generation/engine/modules/fixtures"
import { NO_ORIGIN } from "@/lib/services/context"
import { captureBus, installFakeDb } from "@/lib/services/test-support"

const db = installFakeDb()
const {
  installStoryModule,
  listModuleExamples,
  reviewModuleChange,
  uninstallStoryModule,
  updateStoryModule,
} = await import("./modules")

const storyId = "modules-service-test-story"
const manifest = manifestFixture()
const installed = {
  storyId,
  moduleId: manifest.id,
  version: manifest.version,
  manifestJson: JSON.stringify(manifest),
  enabled: true,
  installedAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
}

let bus: Awaited<ReturnType<typeof captureBus>>

beforeEach(async () => {
  db.reset()
  bus = await captureBus()
})

afterEach(() => bus.stop())

test("installs a valid manifest and publishes the story change", async () => {
  db.next([{ id: storyId }])
  db.next([])
  db.next([])
  expect(await installStoryModule({ storyId, manifest }, NO_ORIGIN)).toEqual({
    ok: true,
    data: { moduleId: "inventory", version: "1.2.0", enabled: true },
  })
  expect(bus.events).toEqual([{ kind: "change", storyId }])
})

test("refuses an invalid manifest with its first problem and a path", async () => {
  expect(
    await installStoryModule(
      { storyId, manifest: { ...manifest, version: "one" } },
      NO_ORIGIN
    )
  ).toEqual({
    ok: false,
    code: "invalid",
    error: "version: Use a MAJOR.MINOR.PATCH version.",
  })
  expect(db.statements).toEqual([])
})

test("refuses an update whose manifest names another module", async () => {
  expect(
    await updateStoryModule(
      { storyId, moduleId: "economy", manifest },
      NO_ORIGIN
    )
  ).toEqual({
    ok: false,
    code: "invalid",
    error: "This manifest is for inventory, not economy.",
  })
  expect(db.statements).toEqual([])
})

test("uninstalls and reports a module that is not installed", async () => {
  db.next([{ id: storyId }])
  db.next([installed])
  db.next([])
  expect(
    await uninstallStoryModule({ storyId, moduleId: "inventory" }, NO_ORIGIN)
  ).toEqual({ ok: true, data: { moduleId: "inventory" } })
  expect(bus.events).toEqual([{ kind: "change", storyId }])

  db.next([{ id: storyId }])
  db.next([])
  expect(
    await uninstallStoryModule({ storyId, moduleId: "inventory" }, NO_ORIGIN)
  ).toEqual({ ok: false, code: "not_found", error: "Module not installed." })
})

test("packs the three reference modules as examples", async () => {
  const result = await listModuleExamples()
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.data.examples.map((e) => [e.id, e.name])).toEqual([
    ["economy", "Coin and trade"],
    ["physiology", "Body and weather"],
    ["relationships", "Bonds"],
  ])
})

test("reviews an invalid manifest as an update with every problem", async () => {
  db.next([{ id: storyId }])
  db.next([installed])
  const result = await reviewModuleChange(
    {
      storyId,
      manifest: {
        ...manifest,
        version: "one",
        tools: [{ name: "story_write" }],
      },
    },
    NO_ORIGIN
  )
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.data.review).toMatchObject({
    action: "update",
    moduleId: "inventory",
    name: "Inventory",
    fromVersion: "1.2.0",
    scripts: "off",
    refused: null,
    test: null,
  })
  expect(result.data.review.problems[0]).toBe(
    "version: Use a MAJOR.MINOR.PATCH version."
  )
  expect(result.data.review.problems.length).toBeGreaterThan(1)
})

test("a review takes a manifest or an uninstall, never both", async () => {
  expect(
    await reviewModuleChange(
      { storyId, manifest, uninstall: "inventory" },
      NO_ORIGIN
    )
  ).toEqual({
    ok: false,
    code: "invalid",
    error: "Review a manifest or an uninstall, not both.",
  })
  expect(await reviewModuleChange({ storyId }, NO_ORIGIN)).toMatchObject({
    ok: false,
    code: "invalid",
  })
})

test("refuses to run scripts on a server that runs none", async () => {
  db.next([{ id: storyId }])
  db.next([])
  expect(
    await reviewModuleChange({ storyId, manifest, runScripts: true }, NO_ORIGIN)
  ).toEqual({
    ok: false,
    code: "conflict",
    error: "This server runs no module scripts.",
  })
})
