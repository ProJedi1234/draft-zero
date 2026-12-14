import { expect, test } from "bun:test"

import { compareManifests } from "./compare"
import { fullManifestFixture, manifestFixture } from "./fixtures"
import { moduleManifest, type ModuleManifestInput } from "./manifest"

const parse = (input: ModuleManifestInput) => moduleManifest.parse(input)
const full = parse(fullManifestFixture())

test("an install lists every part as added", () => {
  expect(compareManifests(null, full)).toEqual([
    { op: "add", part: "permission", name: "state.read" },
    { op: "add", part: "permission", name: "state.write" },
    { op: "add", part: "dependency", name: "core-state" },
    { op: "add", part: "tool", name: "inventory_list", script: true },
    { op: "add", part: "hook", name: "tally" },
    { op: "add", part: "skill", name: "Carrying" },
    { op: "add", part: "file", name: "data/items.json" },
    { op: "add", part: "script", name: "scripts/count.js" },
  ])
})

test("an identical manifest changes nothing", () => {
  expect(compareManifests(full, parse(fullManifestFixture()))).toEqual([])
})

test("lists removals, changes and additions with notes", () => {
  const source = fullManifestFixture()
  const next = parse({
    ...source,
    name: "Pack",
    permissions: ["state.read"],
    dependencies: { "core-state": "^2.0.0" },
    resources: [
      { ...source.resources![0]!, content: '{"rope":2}' },
      { ...source.resources![1]!, content: "export default 22" },
    ],
    skills: [],
    hooks: [],
    scripts: [{ ...source.scripts![0]!, permissions: ["state.read"] }],
  })
  expect(compareManifests(full, next)).toEqual([
    { op: "change", part: "details", name: "Name", note: "Inventory → Pack" },
    { op: "remove", part: "permission", name: "state.write" },
    {
      op: "change",
      part: "dependency",
      name: "core-state",
      note: "^1.0.0 → ^2.0.0",
    },
    { op: "remove", part: "hook", name: "tally" },
    { op: "remove", part: "skill", name: "Carrying" },
    { op: "change", part: "file", name: "data/items.json" },
    {
      op: "change",
      part: "script",
      name: "scripts/count.js",
      note: "+1 chars",
    },
  ])
})

test("checks a changed state schema against stored values", () => {
  const field = (maximum: number) =>
    parse(
      manifestFixture({
        state: [
          {
            key: "purse",
            scope: "story",
            schema: { type: "integer", minimum: 0, maximum },
          },
        ],
      })
    )
  const stored = (values: unknown[]) => (scope: string, key: string) =>
    scope === "story" && key === "purse" ? values : []

  expect(compareManifests(field(100), field(50), stored([40]))).toEqual([
    {
      op: "change",
      part: "state",
      name: "purse",
      note: "The stored value fits.",
    },
  ])
  expect(compareManifests(field(100), field(50), stored([40, 70]))).toEqual([
    {
      op: "change",
      part: "state",
      name: "purse",
      note: "1 of 2 stored values do not fit the new schema.",
      warn: true,
    },
  ])
})

test("reports reordered hooks, which change run order", () => {
  const [tally] = fullManifestFixture().hooks!
  const again = { ...tally, id: "tally_again" }
  const before = parse({ ...fullManifestFixture(), hooks: [tally, again] })
  const after = parse({ ...fullManifestFixture(), hooks: [again, tally] })
  expect(compareManifests(before, after)).toEqual([
    { op: "change", part: "hook", name: "Order" },
  ])
})

test("reports a version-only bump", () => {
  const bumped = parse({ ...fullManifestFixture(), version: "9.9.9" })
  expect(compareManifests(full, bumped)).toEqual([
    {
      op: "change",
      part: "details",
      name: "Version",
      note: `${full.version} → 9.9.9`,
    },
  ])
})
