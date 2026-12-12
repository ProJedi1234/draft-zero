/**
 * Per-turn ceilings for the story agent, enforced by the context builder and
 * the provider adapter. The tool loop's own round and call caps live in turn.ts.
 */
export interface EngineLimits {
  /** Agent provider requests per turn, across the input and output stages. */
  maxRequests: number
  /** Completion tokens one agent request may ask for. */
  maxCompletionTokens: number
  /** Wall-clock deadline for one agent request. */
  roundDeadlineMs: number
  /** Characters of rendered story context in the agent's opening prompt. */
  maxPromptChars: number
  /** Characters of tool feedback the agent may see across the whole transcript. */
  maxFeedbackChars: number
  /** Stop starting agent requests once the turn's priced agent spend reaches this. Null means no cap. */
  maxCostUsd: number | null
}

export const DEFAULT_ENGINE_LIMITS: Readonly<EngineLimits> = Object.freeze({
  maxRequests: 6,
  maxCompletionTokens: 1_024,
  roundDeadlineMs: 90_000,
  maxPromptChars: 96_000,
  maxFeedbackChars: 49_152,
  maxCostUsd: null,
})

export function engineLimits(
  overrides: Partial<EngineLimits> = {}
): EngineLimits {
  const limits = { ...DEFAULT_ENGINE_LIMITS }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) Object.assign(limits, { [key]: value })
  }
  for (const key of [
    "maxRequests",
    "maxCompletionTokens",
    "roundDeadlineMs",
    "maxPromptChars",
    "maxFeedbackChars",
  ] as const) {
    if (!Number.isInteger(limits[key]) || limits[key] < 1) {
      throw new RangeError(`${key} must be a positive integer.`)
    }
  }
  if (
    limits.maxCostUsd !== null &&
    !(Number.isFinite(limits.maxCostUsd) && limits.maxCostUsd >= 0)
  ) {
    throw new RangeError("maxCostUsd must be a non-negative number or null.")
  }
  return limits
}

/** A per-turn limit refused an agent request before any provider call. */
export class EngineLimitError extends Error {}
