import { expect, test } from "bun:test"

import { checkManifest, diffCells } from "./diagnose"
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
