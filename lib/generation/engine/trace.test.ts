import { beforeEach, expect, test } from "bun:test"

import {
  clearTurnTraces,
  publicationRefusal,
  recentTurnTraces,
  startTurnTrace,
} from "./trace"
import type { EngineTool } from "./turn"

beforeEach(clearTurnTraces)

function tool(
  name: string,
  answer: EngineTool["execute"] | (() => string)
): EngineTool {
  return {
    definition: {
      type: "function",
      function: { name, description: "", parameters: { type: "object" } },
    },
    stages: ["input"],
    execute: answer,
  }
}

test("records call outcomes without arguments or results", async () => {
  const trace = startTurnTrace({
    storyId: "s",
    runId: "r",
    requestKind: "continue",
  })
  trace.prepared(["bell"], [])
  const tools = trace.tools(() => [
    tool("bell__ring", () => "secret result"),
    tool("bell__mark", (_args, { failed }) => {
      failed?.("refused")
      return JSON.stringify({ error: "Not now." })
    }),
    // Successful text that only looks like a refusal.
    tool("bell__file", () => '{"error":"x"}'),
    tool("bell__slow", (_args, { failed }) => {
      failed?.("timeout")
      return JSON.stringify({ error: "The script ran out of time." })
    }),
    tool("bell__args", (_args, { failed }) => {
      failed?.("invalid")
      return JSON.stringify({ error: "by must be 1." })
    }),
    tool("bell__boom", () => {
      throw new Error("boom")
    }),
  ])()
  const context = {
    stage: "input" as const,
    signal: new AbortController().signal,
    callId: "c",
  }
  await tools[0].execute({ secret: "argument" }, context)
  await tools[1].execute({}, context)
  await tools[2].execute({}, context)
  await tools[3].execute({}, context)
  const outer: string[] = []
  await tools[4].execute({}, { ...context, failed: (k) => outer.push(k) })
  expect(outer).toEqual(["invalid"])
  await expect(tools[5].execute({}, context)).rejects.toThrow("boom")
  trace.finish({
    status: "ok",
    diagnostics: [
      {
        moduleId: "bell",
        kind: "hook_failed",
        hook: "h",
        message: "The script failed: Error: secret passage",
      },
      {
        moduleId: "bell",
        kind: "hook_failed",
        hook: "h",
        message:
          'The script returned an invalid outcome: Unrecognized key: "secret The script failed: x" at the top level.',
      },
    ],
    blocked:
      "bell hook h: The script returned an invalid state op: secret value",
    ledger: [{ callId: "row-1", role: "agent" }],
  })

  const [recorded] = recentTurnTraces("s")
  expect(recorded.calls.map((c) => [c.tool, c.outcome])).toEqual([
    ["bell__ring", "ok"],
    ["bell__mark", "refused"],
    ["bell__file", "ok"],
    ["bell__slow", "timeout"],
    ["bell__args", "invalid"],
    ["bell__boom", "threw"],
  ])
  expect(JSON.stringify(recorded)).not.toContain("Not now")
  expect(JSON.stringify(recorded)).not.toContain("by must be")
  expect(JSON.stringify(recorded)).not.toContain("secret")
  expect(recorded.ledger).toEqual([{ id: "row-1", role: "agent" }])
  expect(recorded).toMatchObject({
    status: "ok",
    modules: ["bell"],
    diagnostics: [
      { kind: "hook_failed", message: "The script failed." },
      {
        kind: "hook_failed",
        message: "The script returned an invalid outcome.",
      },
    ],
    blocked: "bell hook h: The script returned an invalid state op.",
  })
})

test("keeps the newest turns per story, newest first", () => {
  for (let i = 0; i < 10; i++)
    startTurnTrace({ storyId: "s", runId: `r${i}`, requestKind: "continue" })
  expect(recentTurnTraces("s").map((t) => t.runId)).toEqual([
    "r9",
    "r8",
    "r7",
    "r6",
    "r5",
    "r4",
    "r3",
    "r2",
  ])
  expect(recentTurnTraces("other")).toEqual([])
})

test("publicationRefusal keeps save refusals and drops provider errors", () => {
  const saved = "Generation finished but the passage couldn't be saved."
  const refusal = (
    settled: "ok" | "error" | "aborted",
    loopError: string | null,
    endError: string | null,
    publish = true
  ) => publicationRefusal({ publish, settled, loopError, endError })
  expect(refusal("ok", null, null)).toBeNull()
  expect(refusal("ok", null, saved)).toBe(saved)
  expect(refusal("aborted", null, saved)).toBe(saved)
  expect(refusal("error", "upstream said no", saved)).toBe(saved)
  expect(refusal("error", "upstream said no", "upstream said no")).toBeNull()
  expect(refusal("error", "hook gate failed", "hook gate failed", false)).toBe(
    "hook gate failed"
  )
})
