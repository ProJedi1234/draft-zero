import { expect, test } from "bun:test"
import { parseJsonResponse } from "@/lib/generation/json-response"

test("accepts a single fenced model answer without extracting JSON from commentary", () => {
  const json = '{"ops":[]}'
  const block = "```json\n" + json + "\n```"
  expect(parseJsonResponse(json)).toEqual({ ops: [] })
  expect(parseJsonResponse(" " + block + "\n")).toEqual({ ops: [] })
  const extra = "Commentary\n" + block
  expect(() => parseJsonResponse(extra)).toThrow()
})
