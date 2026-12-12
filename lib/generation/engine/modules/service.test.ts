import { afterEach, beforeEach, expect, test } from "bun:test"

import { NO_ORIGIN } from "@/lib/services/context"
import { captureBus, installFakeDb } from "@/lib/services/test-support"

import { manifestFixture } from "./fixtures"

const db = installFakeDb()
const { releaseRun, reserveRun } = await import("@/lib/generation/live")
const {
  disableModule,
  enableModule,
  installModule,
  listModules,
  uninstallModule,
  updateModule,
} = await import("./service")

const storyId = "module-service-test-story"
const manifest = manifestFixture()
const ref = { storyId, moduleId: manifest.id }
const installed = {
  ...ref,
  version: manifest.version,
  manifestJson: JSON.stringify(manifest),
  enabled: true,
  installedAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
}
const conflict = {
  ok: false,
  code: "conflict",
  error: "A generation is running for this story — wait for it to finish.",
} as const

let bus: Awaited<ReturnType<typeof captureBus>>

beforeEach(async () => {
  db.reset()
  bus = await captureBus()
})

afterEach(() => {
  releaseRun(storyId)
  bus.stop()
})

test("refuses every installation mutation while generation holds the story", async () => {
  expect(reserveRun(storyId)).toBe(true)
  expect(await installModule({ storyId, manifest }, NO_ORIGIN)).toEqual(
    conflict
  )
  expect(await updateModule({ storyId, manifest }, NO_ORIGIN)).toEqual(conflict)
  expect(await enableModule(ref, NO_ORIGIN)).toEqual(conflict)
  expect(await disableModule(ref, NO_ORIGIN)).toEqual(conflict)
  expect(await uninstallModule(ref, NO_ORIGIN)).toEqual(conflict)
  expect(db.statements).toEqual([])
  expect(db.revalidated).toEqual([])
  expect(bus.events).toEqual([])

  db.next([{ id: storyId }])
  db.next([installed])
  expect(await listModules({ storyId }, NO_ORIGIN)).toMatchObject({
    ok: true,
    data: { modules: [{ moduleId: manifest.id }] },
  })
})

test("rechecks the reservation after reading the locked story's modules", async () => {
  db.next([{ id: storyId }])
  db.next({
    then(resolve: (rows: (typeof installed)[]) => void) {
      expect(reserveRun(storyId)).toBe(true)
      resolve([installed])
    },
  })

  expect(await disableModule(ref, NO_ORIGIN)).toEqual(conflict)
  expect(db.argsOf(0, "for")).toEqual(["update"])
  expect(db.statements.map((statement) => statement.root)).toEqual([
    "select",
    "select",
  ])
  expect(bus.events).toEqual([])
})

test("publishes one story change per successful installation mutation", async () => {
  const writes = [
    { rows: [], write: () => installModule({ storyId, manifest }, NO_ORIGIN) },
    {
      rows: [installed],
      write: () =>
        updateModule(
          { storyId, manifest: { ...manifest, description: "Revised" } },
          NO_ORIGIN
        ),
    },
    { rows: [installed], write: () => disableModule(ref, NO_ORIGIN) },
    {
      rows: [{ ...installed, enabled: false }],
      write: () => enableModule(ref, NO_ORIGIN),
    },
    { rows: [installed], write: () => uninstallModule(ref, NO_ORIGIN) },
  ]

  for (const [index, { rows, write }] of writes.entries()) {
    db.next([{ id: storyId }])
    db.next(rows)
    db.next([])
    expect((await write()).ok).toBe(true)
    expect(bus.events.slice(index)).toEqual([{ kind: "change", storyId }])
    expect(db.revalidated.slice(index)).toEqual(["/"])
  }
})

test("keeps timestamps and stays quiet for no-op updates and toggles", async () => {
  const disabledManifest = {
    ...manifest,
    dependencies: { first: "*", second: "*" },
  }
  const disabled = {
    ...installed,
    enabled: false,
    manifestJson: JSON.stringify(disabledManifest),
  }
  db.next([{ id: storyId }])
  db.next([disabled])
  db.next([{ id: storyId }])
  db.next([disabled])
  db.next([{ id: storyId }])
  db.next([installed])

  const update = await updateModule(
    {
      storyId,
      manifest: {
        ...disabledManifest,
        dependencies: { second: "*", first: "*" },
      },
    },
    NO_ORIGIN
  )
  for (const result of [
    update,
    await disableModule(ref, NO_ORIGIN),
    await enableModule(ref, NO_ORIGIN),
  ]) {
    expect(result).toMatchObject({
      ok: true,
      data: { updatedAt: installed.updatedAt },
    })
  }
  expect(db.statements.map((statement) => statement.root)).toEqual(
    Array(6).fill("select")
  )
  expect(db.revalidated).toEqual([])
  expect(bus.events).toEqual([])
})

test("stays quiet if the database rejects the write", async () => {
  const error = new Error("write failed")
  db.next([{ id: storyId }])
  db.next([])
  db.next({
    then(_resolve: unknown, reject: (reason: Error) => void) {
      reject(error)
    },
  })

  await expect(installModule({ storyId, manifest }, NO_ORIGIN)).rejects.toThrow(
    error.message
  )
  expect(db.revalidated).toEqual([])
  expect(bus.events).toEqual([])
})
