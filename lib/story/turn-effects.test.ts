import { expect, test } from "bun:test"

import {
  describeTurn,
  formatMinutes,
  formatValue,
  humanizeKey,
  valueRows,
} from "./turn-effects"

const names = new Map([["tam", "Tamsin"]])
const nameOf = (id: string) => names.get(id)

test("humanizeKey reads snake and camel case as words", () => {
  expect(humanizeKey("last_moment")).toBe("Last moment")
  expect(humanizeKey("lastMoment")).toBe("Last moment")
  expect(humanizeKey("purse")).toBe("Purse")
})

test("formatValue reads lists of counted items", () => {
  expect(formatValue(1240)).toBe("1,240")
  expect(
    formatValue([
      { item: "ration", qty: 3 },
      { item: "cutter", qty: 1 },
    ])
  ).toBe("ration ×3, cutter")
  expect(formatValue([])).toBe("None")
  expect(formatValue([{ name: "horse", age: 6, injured: true }])).toBe(
    "Name horse, Age 6, Injured Yes"
  )
  expect(formatValue([{ name: "horse", age: 1 }])).toBe("Name horse, Age 1")
})

test("valueRows gives an object one row per field", () => {
  expect(valueRows("body", { hunger: 40, fatigue: 70 })).toEqual([
    { label: "Hunger", text: "40" },
    { label: "Fatigue", text: "70" },
  ])
  expect(valueRows("purse", 1240)).toEqual([{ label: "Purse", text: "1,240" }])
})

test("describeTurn names what moved, in order", () => {
  const line = describeTurn(
    {
      changes: [
        {
          moduleId: "purse",
          scope: "story",
          key: "purse",
          before: 1280,
          after: 1240,
        },
        {
          moduleId: "bonds",
          scope: "entity",
          entityId: "tam",
          key: "bond",
          before: { trust: 59, affection: 48, last: "a" },
          after: { trust: 62, affection: 48, last: "b" },
        },
        {
          moduleId: "purse",
          scope: "story",
          key: "holdings",
          before: [],
          after: ["x"],
        },
      ],
      minutes: 35,
      memories: ["tam", "tam", "gone"],
    },
    ["Warden Okafor"],
    nameOf
  )
  expect(line).toBe(
    "Purse −40 · Tamsin trust +3 · Holdings changed · +35 min · New card: Warden Okafor · New memory: Tamsin"
  )
})

test("describeTurn skips entities it cannot name and stays empty for nothing", () => {
  expect(
    describeTurn(
      {
        changes: [
          {
            moduleId: "bonds",
            scope: "entity",
            entityId: "gone",
            key: "bond",
            after: 1,
          },
        ],
      },
      [],
      nameOf
    )
  ).toBe("")
  expect(describeTurn(undefined, [], nameOf)).toBe("")
})

test("describeTurn folds a long list but keeps the time", () => {
  const changes = Array.from({ length: 8 }, (_, i) => ({
    moduleId: "m",
    scope: "story" as const,
    key: `k${i}`,
    before: 0,
    after: 1,
  }))
  expect(describeTurn({ changes, minutes: 35 }, [], nameOf)).toEndWith(
    "K4 +1 · +35 min · +3 more"
  )
})

test("formatMinutes spells out long spans", () => {
  expect(formatMinutes(35)).toBe("+35 min")
  expect(formatMinutes(80)).toBe("+1 h 20 min")
  expect(formatMinutes(1500)).toBe("+1 d 1 h")
})
