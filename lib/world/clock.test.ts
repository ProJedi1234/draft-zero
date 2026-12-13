import { expect, test } from "bun:test"

import { worldClockText } from "./clock"

test("worldClockText reads the clock on a 12-hour dial", () => {
  expect(worldClockText(0)).toBe("Day 1, 12:00 AM")
  expect(worldClockText(2 * 1440 + 21 * 60 + 40)).toBe("Day 3, 9:40 PM")
  expect(worldClockText(12 * 60 + 5)).toBe("Day 1, 12:05 PM")
})
