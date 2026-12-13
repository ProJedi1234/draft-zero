import { expect, test } from "bun:test"
import { z } from "zod"

import type { OwnedStateOp, StateAddress } from "../state/ops"
import { checkManifest, diffCells, foldSharedState } from "./diagnose"
import { manifestFixture } from "./fixtures"

test("checkManifest lists every problem with its path", () => {
  const checked = checkManifest({
    ...manifestFixture(),
    id: "Bad!",
    version: "x",
  })
  expect(checked.ok).toBe(false)
  if (checked.ok) return
  expect(checked.problems).toEqual([
    "id: A module id is lowercase letters and digits in words joined by single hyphens.",
    "version: Use a MAJOR.MINOR.PATCH version.",
  ])
  expect(checkManifest(manifestFixture()).ok).toBe(true)
})

test("diffCells reports sets, changes and deletions", () => {
  const cell = (key: string, value: unknown) => ({
    owner: "m",
    address: { scope: "module" as const, key },
    value,
  })
  expect(
    diffCells([cell("a", 1), cell("b", 1)], [cell("a", 2), cell("c", 1)]).map(
      (c) => [c.address.key, c.before?.value, c.after?.value]
    )
  ).toEqual([
    ["a", 1, 2],
    ["c", undefined, 1],
    ["b", 1, undefined],
  ])
})

test("diffCells compares whole values before bounding them", () => {
  const long = (end: string) => ({
    owner: "m",
    address: { scope: "module" as const, key: "log" },
    value: "x".repeat(3_000) + end,
  })
  const [change] = diffCells([long("a")], [long("b")])
  expect(change.before?.preview).toBeDefined()
  expect(change.after?.value).toBeUndefined()
  expect(change.after?.preview?.length).toBe(2_000)
})

test("diffCells ignores reordered object keys", () => {
  const cell = (value: unknown) => ({
    owner: "m",
    address: { scope: "module" as const, key: "pack" },
    value,
  })
  expect(diffCells([cell({ a: 1, b: 2 })], [cell({ b: 2, a: 1 })])).toEqual([])
})

test("foldSharedState keeps shared cells and reports each passage's changes", () => {
  const field = (scope: "story" | "entity" | "module", key: string) => ({
    scope,
    key,
    moduleId: "purse",
    schema: z.any(),
  })
  const set = (
    address: StateAddress,
    value: number,
    extra: { moduleId?: string; entityIncarnation?: string } = {}
  ): OwnedStateOp => ({
    moduleId: "purse",
    op: { type: "set", address, value },
    ...extra,
  })
  const coins: StateAddress = { scope: "story", key: "coins" }
  const debt: StateAddress = { scope: "entity", entityId: "tam", key: "debt" }
  const live = "00000000-0000-4000-8000-000000000001"
  const gone = "00000000-0000-4000-8000-000000000002"
  const { cells, turns } = foldSharedState(
    [
      {
        entryId: "p1",
        ops: [
          set(coins, 100),
          set({ scope: "module", key: "ledger" }, 1),
          set(coins, 999, { moduleId: "intruder" }),
          set(debt, 5, { entityIncarnation: gone }),
        ],
      },
      {
        entryId: "p2",
        ops: [set(coins, 60), set(debt, 7, { entityIncarnation: live })],
      },
      { entryId: "p3", ops: [set(coins, 60)] },
    ],
    [
      field("story", "coins"),
      field("entity", "debt"),
      field("module", "ledger"),
    ],
    new Map([["tam", live]])
  )
  expect(cells.map((c) => [c.address.key, c.value])).toEqual([
    ["coins", 60],
    ["debt", 7],
  ])
  const summary = (id: string) =>
    turns.get(id)?.map((c) => [c.address.key, c.before?.value, c.after?.value])
  expect(summary("p1")).toEqual([["coins", undefined, 100]])
  expect(summary("p2")).toEqual([
    ["coins", 100, 60],
    ["debt", undefined, 7],
  ])
  expect(turns.has("p3")).toBe(false)
})
