import { expect, test } from "bun:test"
import { parseStoryFeatures } from "./features"

test("old, absent and malformed feature columns read with every feature off", () => {
  for (const json of [
    null,
    "",
    "null",
    "invalid",
    '{"world":{"enabled":"yes"}}',
  ])
    expect(parseStoryFeatures(json)).toEqual({})
  expect(parseStoryFeatures('{"world":{"enabled":true}}')).toEqual({
    world: { enabled: true, pacing: "" },
  })
})

test("a stored agent model alone leaves the engine off", () => {
  expect(
    parseStoryFeatures('{"engine":{"agentModelId":"author/model"}}')
  ).toEqual({
    engine: { enabled: false, agentModelId: "author/model" },
  })
})

test("an invalid engine block leaves existing features readable", () => {
  expect(
    parseStoryFeatures(
      '{"world":{"enabled":true},"engine":{"enabled":true,"agentModelId":" "}}'
    )
  ).toEqual({ world: { enabled: true, pacing: "" } })
})
