import { expect, mock, test } from "bun:test"

import { runEngineTurn, STORY_WRITE_TOOL_NAME, type EngineTool } from "./turn"
import {
  RequiredOperationError,
  type AgentCall,
  type AgentMessage,
  type AgentRound,
} from "./types"

const messages: AgentMessage[] = [{ role: "user", content: "Open the gate." }]
const passage = "The gate creaked open."

function call(
  id: string,
  name = STORY_WRITE_TOOL_NAME,
  args = "{}"
): AgentCall {
  return { id, name, arguments: args }
}

function script(...steps: AgentCall[][]) {
  return mock<AgentRound>(async () => ({
    text: null,
    calls: steps.shift() ?? [],
  }))
}

function tool(
  name: string,
  stages: EngineTool["stages"],
  execute: EngineTool["execute"]
): EngineTool {
  return {
    definition: {
      type: "function",
      function: { name, description: name, parameters: {} },
    },
    stages,
    execute,
  }
}

function run(
  round: AgentRound,
  options: Partial<Parameters<typeof runEngineTurn>[0]> = {}
) {
  const write = mock(async (_direction?: string) => passage)
  const signal = new AbortController().signal
  const result = runEngineTurn({ messages, round, write, signal, ...options })
  return { result, write, signal }
}

test("runs input tools, streams one passage, then runs output tools with the passage", async () => {
  const inspect = mock<EngineTool["execute"]>(() => "The gate is locked.")
  const update = mock<EngineTool["execute"]>(() => "Updated.")
  const inspectGate = call("inspect", "inspect_gate", '{"gate":"east"}')
  const directedWrite = call(
    "write",
    STORY_WRITE_TOOL_NAME,
    '{"direction":"Turn the key."}'
  )
  const round = script(
    [inspectGate],
    [
      directedWrite,
      call("duplicate-write"),
      call("early-update", "update_gate"),
    ],
    [call("update", "update_gate")],
    []
  )
  const { result, write, signal } = run(round, {
    tools: [
      tool("inspect_gate", ["input"], inspect),
      tool("update_gate", ["output"], update),
    ],
  })

  expect(await result).toBe(passage)
  expect(round.mock.calls).toHaveLength(4)
  expect(write.mock.calls).toEqual([["Turn the key."]])
  expect(inspect.mock.calls).toEqual([
    [
      { gate: "east" },
      { stage: "input", signal, passage: undefined, callId: "inspect" },
    ],
  ])
  expect(update.mock.calls).toEqual([
    [{}, { stage: "output", signal, passage, callId: "update" }],
  ])
  const [[input], [afterInspect], [output], [afterUpdate]] = round.mock.calls
  expect(input.tools.map(({ function: { name } }) => name)).toEqual([
    "inspect_gate",
    STORY_WRITE_TOOL_NAME,
  ])
  expect(output.tools.map(({ function: { name } }) => name)).toEqual([
    "update_gate",
  ])
  expect(afterInspect.messages.slice(-2)).toEqual([
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "inspect",
          type: "function",
          function: { name: "inspect_gate", arguments: inspectGate.arguments },
        },
      ],
    },
    { role: "tool", tool_call_id: "inspect", content: "The gate is locked." },
  ])
  expect(output.messages.slice(-3)).toEqual([
    { role: "tool", tool_call_id: "write", content: passage },
    {
      role: "tool",
      tool_call_id: "duplicate-write",
      content: expect.stringContaining("input stage ended"),
    },
    {
      role: "tool",
      tool_call_id: "early-update",
      content: expect.stringContaining("input stage ended"),
    },
  ])
  expect(afterUpdate.messages.at(-1)).toEqual({
    role: "tool",
    tool_call_id: "update",
    content: "Updated.",
  })
  expect(messages).toEqual([{ role: "user", content: "Open the gate." }])
})

test("reports malformed, unknown and failing tools so the agent can recover", async () => {
  const bad = mock(() => {
    throw new Error("private exception")
  })
  const round = script(
    [
      call("malformed", STORY_WRITE_TOOL_NAME, "[]"),
      call("bad-direction", STORY_WRITE_TOOL_NAME, '{"direction":null}'),
      call("unknown", "unknown"),
      call("fails", "fails"),
    ],
    [call("valid")]
  )
  const { result, write } = run(round, {
    tools: [tool("fails", ["input"], bad)],
  })

  expect(await result).toBe(passage)
  expect(write.mock.calls).toEqual([[undefined]])
  expect(round.mock.calls[1][0].messages.slice(-4)).toEqual([
    {
      role: "tool",
      tool_call_id: "malformed",
      content: expect.stringContaining("JSON object"),
    },
    {
      role: "tool",
      tool_call_id: "bad-direction",
      content: expect.stringContaining("optional narrator direction"),
    },
    {
      role: "tool",
      tool_call_id: "unknown",
      content: expect.stringContaining("unavailable"),
    },
    {
      role: "tool",
      tool_call_id: "fails",
      content: '{"error":"The tool failed."}',
    },
  ])
})

test("falls back once on a tool-free response or optional agent failure before narration", async () => {
  const finish = mock<AgentRound>(async () => ({
    text: "Agent text",
    calls: [],
  }))
  const fail = mock<AgentRound>(async () => {
    throw new Error("provider refused")
  })
  for (const round of [finish, fail]) {
    const { result, write } = run(round)
    expect(await result).toBe(passage)
    expect(write.mock.calls).toEqual([[undefined]])
    expect(round).toHaveBeenCalledTimes(1)
  }
})

test("keeps the narrated passage if the agent fails or asks to write in the output stage", async () => {
  const round = mock<AgentRound>(async ({ messages }) => {
    if (messages.at(-1)?.role === "user")
      return { text: null, calls: [call("write")] }
    if (messages.at(-1)?.content === passage)
      return { text: null, calls: [call("write-again")] }
    throw new Error("output provider failed")
  })
  const { result, write } = run(round)
  expect(await result).toBe(passage)
  expect(write).toHaveBeenCalledTimes(1)
  expect(round.mock.calls[2][0].messages.at(-1)?.content).toContain(
    "unavailable"
  )
})

test("rejects repeated call IDs before running any effects in the replayed batch", async () => {
  const effect = mock(() => "Done")
  const round = script(
    [call("effect-id", "effect")],
    [call("another-id", "effect"), call("effect-id", "effect")]
  )
  const { result, write } = run(round, {
    tools: [tool("effect", ["input"], effect)],
  })
  expect(await result).toBe(passage)
  expect(effect).toHaveBeenCalledTimes(1)
  expect(write.mock.calls).toEqual([[undefined]])
})

test("applies the call limit before dispatching any part of an oversized batch", async () => {
  const effect = mock(() => "Done")
  const round = script(
    Array.from({ length: 5 }, (_, index) => call(`call-${index}`, "effect"))
  )
  const { result, write } = run(round, {
    tools: [tool("effect", ["input"], effect)],
  })
  expect(await result).toBe(passage)
  expect(effect).toHaveBeenCalledTimes(0)
  expect(round).toHaveBeenCalledTimes(1)
  expect(write.mock.calls).toEqual([[undefined]])
})

test("bounds agent rounds and reserves time for output after the last input round", async () => {
  const effect = mock(() => "Done")
  const round = script(
    [call("input-1", "effect")],
    [call("input-2", "effect")],
    [call("write")],
    [call("output-1", "effect")],
    [call("output-2", "effect")],
    [call("output-3", "effect")],
    [call("over-budget", "effect")]
  )
  const tools = [tool("effect", ["input", "output"], effect)]
  const { result, write } = run(round, { tools })
  expect(await result).toBe(passage)
  expect(round).toHaveBeenCalledTimes(6)
  expect(effect).toHaveBeenCalledTimes(5)
  expect(write).toHaveBeenCalledTimes(1)
  expect(round.mock.calls[3][0].messages.at(-1)?.content).toBe(passage)

  const loops = script(
    ...Array.from({ length: 4 }, (_, index) => [
      call(`input-${index}`, "effect"),
    ])
  )
  const fallback = run(loops, { tools })
  expect(await fallback.result).toBe(passage)
  expect(loops).toHaveBeenCalledTimes(3)
  expect(fallback.write.mock.calls).toEqual([[undefined]])
})

test("bounds the working transcript while returning the complete narration", async () => {
  const huge = "x".repeat(24_000)
  const write = mock(async () => huge)
  const round = mock<AgentRound>(async ({ messages }) => {
    if (messages.at(-1)?.role === "user") {
      return {
        text: huge,
        calls: [
          call("huge-args", "unused", `{"value":"${huge}"}`),
          call("write"),
        ],
      }
    }
    return { text: null, calls: [] }
  })
  expect(await run(round, { write }).result).toBe(huge)
  const [assistant, invalid, feedback] =
    round.mock.calls[1][0].messages.slice(-3)
  expect(assistant.content).toHaveLength(4_096)
  expect(
    assistant.role === "assistant" &&
      assistant.tool_calls?.[0].function.arguments
  ).toBe("{}")
  expect(invalid.content).toContain("size limit")
  expect(feedback.content).toHaveLength(16_384)
  expect(feedback.content).toEndWith("[truncated]")
})

test("propagates a required failure and leaves narration unstarted", async () => {
  const declined = new RequiredOperationError("purchase declined")
  const purchase = tool("purchase", ["input"], () => {
    throw declined
  })
  const { result, write } = run(
    script([call("buy", "purchase"), call("write")]),
    { tools: [purchase] }
  )
  await expect(result).rejects.toBe(declined)
  expect(write).toHaveBeenCalledTimes(0)
})

test("never retries the narrator after it starts and fails", async () => {
  const failure = new Error("stream interrupted")
  const write = mock(async () => {
    throw failure
  })
  const round = script([call("write")], [call("retry")])
  await expect(run(round, { write }).result).rejects.toBe(failure)
  expect(round).toHaveBeenCalledTimes(1)
  expect(write).toHaveBeenCalledTimes(1)
})

test("skips output tools when the narrator returns no passage", async () => {
  const round = script([call("write")])
  const write = mock(async () => "  ")
  expect(await run(round, { write }).result).toBe("  ")
  expect(round).toHaveBeenCalledTimes(1)
  expect(write).toHaveBeenCalledTimes(1)
})

test("cancels before the first round and after an in-flight round resolves", async () => {
  const controller = new AbortController()
  const pending = Promise.withResolvers<Awaited<ReturnType<AgentRound>>>()
  const round = mock<AgentRound>(() => pending.promise)
  const { result, write } = run(round, { signal: controller.signal })
  expect(round.mock.calls[0][0].signal).toBe(controller.signal)
  const stopped = new Error("Stopped")
  controller.abort(stopped)
  pending.resolve({ text: null, calls: [call("write")] })
  await expect(result).rejects.toBe(stopped)
  expect(write).toHaveBeenCalledTimes(0)

  const aborted = run(round, { signal: controller.signal })
  await expect(aborted.result).rejects.toBe(stopped)
  expect(aborted.write).toHaveBeenCalledTimes(0)
  expect(round).toHaveBeenCalledTimes(1)
})

test("cancellation during narration skips the output stage", async () => {
  const controller = new AbortController()
  const stopped = new Error("Stopped while streaming")
  const write = mock(async () => {
    controller.abort(stopped)
    return passage
  })
  const round = script([call("write")])
  await expect(
    run(round, { signal: controller.signal, write }).result
  ).rejects.toBe(stopped)
  expect(round).toHaveBeenCalledTimes(1)
  expect(write).toHaveBeenCalledTimes(1)
})

test("rejected tool names come only from the offered tools", async () => {
  const rejected = mock((_name: string, _reason: string) => {})
  const { result } = run(
    script([
      call("unknown", "private_manuscript_fragment"),
      call("invalid", "inspect_gate", "not json"),
      call("made-up", "private_fragment", "not json"),
    ]),
    { rejected, tools: [tool("inspect_gate", ["input"], () => "")] }
  )
  await result
  expect(rejected.mock.calls).toEqual([
    ["unknown_tool", "refused"],
    ["inspect_gate", "invalid"],
    ["unknown_tool", "invalid"],
  ])
})
