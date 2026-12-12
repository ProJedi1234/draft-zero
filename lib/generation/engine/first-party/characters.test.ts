import { expect, test } from "bun:test"

import type { LorebookEntry } from "@/lib/types"
import type { ToolFailure } from "../turn"
import { characterLookup } from "./characters"

test("character_lookup reports a bad query out of band", async () => {
  const card = {
    id: "c1",
    storyId: "s",
    name: "Mara",
    enabled: true,
    category: "character",
  } as LorebookEntry
  const tool = characterLookup("s", [card])
  const failures: ToolFailure[] = []
  const context = {
    stage: "input" as const,
    signal: new AbortController().signal,
    callId: "c",
    failed: (kind: ToolFailure) => failures.push(kind),
  }
  expect(JSON.parse(await tool.execute({ query: "mara" }, context))).toEqual({
    matches: [{ id: "c1", name: "Mara" }],
  })
  expect(failures).toEqual([])
  await tool.execute({ query: " " }, context)
  expect(failures).toEqual(["invalid"])
})
