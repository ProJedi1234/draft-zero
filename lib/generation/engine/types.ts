export interface AgentCall {
  id: string
  name: string
  arguments: string
}

export interface AgentTool {
  type: "function"
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export type AgentMessage =
  | {
      role: "system" | "user"
      content: string
      /** Ascending offsets into `content` that end a stable, cacheable prefix. */
      cacheBreaks?: number[]
    }
  | {
      role: "assistant"
      content: string | null
      tool_calls?: {
        id: string
        type: "function"
        function: { name: string; arguments: string }
      }[]
    }
  | { role: "tool"; tool_call_id: string; content: string }

export type AgentRound = (input: {
  messages: AgentMessage[]
  tools: AgentTool[]
  signal: AbortSignal
}) => Promise<{ text: string | null; calls: AgentCall[] }>

// A required turn operation declined or failed. The loop must propagate this
// through its optional-agent fallback so narration cannot bypass a precondition.
export class RequiredOperationError extends Error {}
