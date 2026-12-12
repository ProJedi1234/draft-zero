// Per-turn spend, split by role. Each provider request still owns one ledger
// row; this view adds cache-write tokens, which the ledger has no column for.
import type { GenerationUsage } from "@/lib/generation/types"
import type { SettledCallStatus } from "@/lib/types"

export type EngineRole = "agent" | "narrator"

/** One settled provider request, as its ledger row was written. */
export interface EngineCallRecord {
  role: EngineRole
  /** The ledger row id. */
  callId: string
  modelId: string
  status: SettledCallStatus
  generationId: string | null
  usage: GenerationUsage | null
  /** Prompt tokens written to the provider cache. Null when not reported. */
  cacheWriteTokens: number | null
}

export interface RoleSpend {
  requests: number
  promptTokens: number
  completionTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** Priced spend reported in-stream. Unpriced requests settle later via reconcile. */
  costUsd: number
  unpricedRequests: number
}

export interface TurnSpend {
  record(entry: EngineCallRecord): void
  /** Priced agent spend so far, for the per-turn cost cap. */
  agentCostUsd(): number
  summary(): Record<EngineRole | "total", RoleSpend>
  calls(): readonly EngineCallRecord[]
}

function empty(): RoleSpend {
  return {
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    unpricedRequests: 0,
  }
}

function add(spend: RoleSpend, entry: EngineCallRecord): void {
  const { usage } = entry
  spend.requests++
  spend.promptTokens += usage?.promptTokens ?? 0
  spend.completionTokens += usage?.completionTokens ?? 0
  spend.reasoningTokens += usage?.reasoningTokens ?? 0
  spend.cacheReadTokens += usage?.cachedPromptTokens ?? 0
  spend.cacheWriteTokens += entry.cacheWriteTokens ?? 0
  if (usage?.costUsd == null) spend.unpricedRequests++
  else spend.costUsd += usage.costUsd
}

export function createTurnSpend(): TurnSpend {
  const entries: EngineCallRecord[] = []
  return {
    record: (entry) => void entries.push(entry),
    agentCostUsd: () =>
      entries
        .filter((entry) => entry.role === "agent")
        .reduce((sum, entry) => sum + (entry.usage?.costUsd ?? 0), 0),
    summary() {
      const result = { agent: empty(), narrator: empty(), total: empty() }
      for (const entry of entries) {
        add(result[entry.role], entry)
        add(result.total, entry)
      }
      return result
    },
    calls: () => entries,
  }
}
