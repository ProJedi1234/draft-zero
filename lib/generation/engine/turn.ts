import {
  RequiredOperationError,
  type AgentMessage,
  type AgentRound,
  type AgentTool,
} from "./types"

export const STORY_WRITE_TOOL_NAME = "story_write"

const MAX_ROUNDS_PER_STAGE = 3
const MAX_CALLS_PER_ROUND = 4
const MAX_AGENT_TEXT = 4_096
const MAX_ARGUMENTS = 8_192
const MAX_DIRECTION = 2_000
export const MAX_PASSAGE_FEEDBACK = 16_384

const writeTool: AgentTool = {
  type: "function",
  function: {
    name: STORY_WRITE_TOOL_NAME,
    description:
      "Write and stream one narrator passage. The passage is returned for the output stage.",
    parameters: {
      type: "object",
      properties: {
        direction: {
          type: "string",
          maxLength: MAX_DIRECTION,
          description:
            "Optional guidance for the narrator about the next passage.",
        },
      },
      additionalProperties: false,
    },
  },
}

export type EngineStage = "input" | "output"

/** Why a call failed while its text still answers the agent. */
export type ToolFailure = "invalid" | "refused" | "timeout"

export interface EngineTool {
  definition: AgentTool
  stages: readonly EngineStage[]
  execute(
    args: Record<string, unknown>,
    context: {
      stage: EngineStage
      signal: AbortSignal
      passage?: string
      callId: string
      /**
       * Told when the returned text is a refusal, so observers never parse
       * the text, which may legitimately look like an error.
       */
      failed?: (kind: ToolFailure) => void
    }
  ): string | Promise<string>
}

interface EngineTurnInput {
  messages: readonly AgentMessage[]
  rejected?: (name: string, reason: ToolFailure) => void
  round: AgentRound
  write: (direction?: string) => Promise<string>
  signal: AbortSignal
  /** A function is re-read before every round, so tools bound mid-turn appear on the next round. */
  tools?: readonly EngineTool[] | (() => readonly EngineTool[])
}

/** The caller owns delivery and persistence. Callbacks should observe the turn's signal. */
export async function runEngineTurn({
  messages,
  round,
  write,
  signal,
  tools = [],
  rejected,
}: EngineTurnInput): Promise<string> {
  const transcript = [...messages]
  const seenCallIds = new Set<string>()

  async function writePassage(direction?: string): Promise<string> {
    signal.throwIfAborted()
    try {
      return await write(direction)
    } finally {
      signal.throwIfAborted()
    }
  }

  async function runStage(
    stage: EngineStage,
    passage?: string
  ): Promise<string | undefined> {
    for (let index = 0; index < MAX_ROUNDS_PER_STAGE; index++) {
      signal.throwIfAborted()
      // Calls dispatch only against what this round offered.
      const handlers = new Map(
        (typeof tools === "function" ? tools() : tools)
          .filter(
            (tool) =>
              tool.definition.function.name !== STORY_WRITE_TOOL_NAME &&
              tool.stages.includes(stage)
          )
          .map((tool) => [tool.definition.function.name, tool])
      )
      const offered = [...handlers.values()].map((tool) => tool.definition)
      if (stage === "input") offered.push(writeTool)
      let answer: Awaited<ReturnType<AgentRound>>
      try {
        answer = await round({
          messages: [...transcript],
          tools: offered,
          signal,
        })
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof RequiredOperationError) throw error
        return
      }
      signal.throwIfAborted()

      const { text, calls } = answer
      if (calls.length === 0 || calls.length > MAX_CALLS_PER_ROUND) return
      // Reject an ambiguous batch before dispatching any of its side effects.
      const ids = new Set(calls.map((call) => call.id))
      if (
        ids.size !== calls.length ||
        calls.some(
          (call) =>
            !call.id ||
            call.id.length > 128 ||
            seenCallIds.has(call.id) ||
            !/^[A-Za-z0-9_-]{1,64}$/.test(call.name)
        )
      )
        return

      transcript.push({
        role: "assistant",
        content: text === null ? null : limitText(text, MAX_AGENT_TEXT),
        tool_calls: calls.map((call) => ({
          id: call.id,
          type: "function",
          function: {
            name: call.name,
            arguments:
              call.arguments.length <= MAX_ARGUMENTS ? call.arguments : "{}",
          },
        })),
      })

      let written: string | undefined
      for (const call of calls) {
        signal.throwIfAborted()
        seenCallIds.add(call.id)
        const args = parseArguments(call.arguments)
        const handler = handlers.get(call.name)
        // Only echo tool names the server supplied. Other names are model text.
        const reject = (reason: ToolFailure) =>
          rejected?.(
            handler || call.name === STORY_WRITE_TOOL_NAME
              ? call.name
              : "unknown_tool",
            reason
          )
        let content: string
        if (written !== undefined) {
          reject("refused")
          content = toolError(
            "The input stage ended when the narrator wrote the passage."
          )
        } else if (!args) {
          reject("invalid")
          content = toolError(
            "Tool arguments must be a JSON object within the size limit."
          )
        } else if (stage === "input" && call.name === STORY_WRITE_TOOL_NAME) {
          const { direction } = args
          if (
            Object.keys(args).some((key) => key !== "direction") ||
            (direction !== undefined &&
              (typeof direction !== "string" ||
                direction.length > MAX_DIRECTION))
          ) {
            reject("invalid")
            content = toolError(
              `Supply only an optional narrator direction of up to ${MAX_DIRECTION} characters.`
            )
          } else {
            written = await writePassage(direction?.trim() || undefined)
            content = limitText(written, MAX_PASSAGE_FEEDBACK)
          }
        } else if (handler) {
          try {
            content = limitText(
              await handler.execute(args, {
                stage,
                signal,
                passage,
                callId: call.id,
              }),
              MAX_PASSAGE_FEEDBACK
            )
          } catch (error) {
            signal.throwIfAborted()
            if (error instanceof RequiredOperationError) throw error
            content = toolError("The tool failed.")
          }
          signal.throwIfAborted()
        } else {
          reject("refused")
          content = toolError("This tool is unavailable in the current stage.")
        }

        transcript.push({ role: "tool", tool_call_id: call.id, content })
      }
      if (written !== undefined) return written
    }
  }

  // A directed write gets its own output budget even on the last input round.
  const passage = await runStage("input")
  if (passage === undefined) return writePassage()
  if (passage.trim()) await runStage("output", passage)
  return passage
}

function parseArguments(text: string): Record<string, unknown> | null {
  if (text.length > MAX_ARGUMENTS) return null
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // A tool result lets the agent correct a malformed call on its next round.
  }
  return null
}

function toolError(error: string): string {
  return JSON.stringify({ error })
}

function limitText(text: string, max: number): string {
  const marker = "\n[truncated]"
  return text.length <= max ? text : text.slice(0, max - marker.length) + marker
}
