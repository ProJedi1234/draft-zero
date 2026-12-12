// lib/generation/types.ts — Provider-agnostic generation contract.
// Pure types: isomorphic, no imports beyond the domain contract.

import type { LoreTrigger } from "@/lib/generation/lorebook"
import type { GenerationRequestKind, GenerationSettings } from "@/lib/types"

/** A lorebook entry selected into context, with why. */
export interface ActiveLoreEntry {
  id: string
  name: string
  content: string
  priority: number
  /** The trigger key that matched, or null when included via alwaysActive. */
  matchedKey: string | null
  /** Rounds of cascade from a scan source; 0 is a direct match or always-on. */
  depth: number
  /** What put it in context — a scan source or another entry — or null for always-on. */
  triggeredBy: LoreTrigger | null
  /**
   * True when this entry's activation does not depend on the story window, so
   * it is sent in the cacheable head of the prompt rather than beside the
   * recent prose. See composeContext.
   */
  stable: boolean
}

/**
 * The sections a prompt is assembled from, in the order they are sent.
 *
 * "system" never appears in renderPrompt — it rides the system message — but it
 * is part of what the budget pays for, so it is a section like any other.
 */
export type ContextSectionId =
  "system" | "memory" | "lore" | "summary" | "story" | "world" | "authorsNote"

/** One labelled piece of the rendered user turn. See promptBlocks. */
export interface PromptBlock {
  section: ContextSectionId
  /** Lore only: which entry this block renders. */
  loreId?: string
  text: string
}

/**
 * What each trimmable source offered against what survived the budget.
 *
 * Recorded because the composed context cannot answer it after the fact: an
 * entry that did not fit is simply absent, and absent is indistinguishable from
 * "never triggered". This is the difference between a viewer that shows what
 * was sent and one that can tell a writer their lorebook is being dropped.
 */
export interface ContextFit {
  /** Lore entries the scan triggered, before the budget had its say. */
  loreMatched: number
  /** How many of those were stable — the cacheable head's share of them. */
  loreStableMatched: number
  /** Characters of manuscript prose the story offered… */
  storyChars: number
  /** …and how many of them the budget had room for. */
  storyCharsKept: number
}

/** Fully composed generation context — everything a provider needs, provider-agnostic. */
export interface ComposedContext {
  /** Volatile living-world blocks. Absent in older saved contexts. */
  world?: string[]
  /** Already resolved: the story's override, or the built-in default. Sent as the system message. */
  systemPrompt: string
  memory: string
  /**
   * Ordered priority DESC (then id ASC). Already trimmed to its share of the
   * story's contextWindow token budget — entries that did not fit are absent.
   */
  lore: ActiveLoreEntry[]
  /**
   * The rolling recap of prose that has already fallen out of the window, or ""
   * when none has. Untrimmable, like memory: it is charged as fixed overhead and
   * kept whole, because its length is governed where it is WRITTEN — the
   * summarizer is given a word target — rather than here.
   */
  summary: string
  /**
   * Recent story prose window, trimmed from the tail to whatever the
   * contextWindow budget had left over (authors note NOT baked in — renderPrompt
   * injects it).
   */
  storyText: string
  authorsNote: string
  /** Deterministic seed: entryCount at composition time + variant. Drives mock fixture choice. */
  seed: number
  /**
   * estimateTokens of the system prompt + renderPrompt(ctx) — for the inspector
   * context meter. composeContext trims until this is <= the story's
   * contextWindow; it can still exceed it when the fixed overhead (system
   * prompt, memory, author's note) alone does not fit, since none of that is
   * trimmable.
   */
  approxTokens: number
  /** What the budget could not fit — for the context viewer. */
  fit: ContextFit
  /**
   * Where this turn's prose window actually began, and the step the anchor
   * moves in. Recorded by composeContext rather than recomputed, so the writer
   * path and the summarizer can never disagree about which prose has fallen out
   * of view. `windowStart` is an offset into the joined manuscript; 0 means
   * nothing was trimmed and there is nothing to summarize.
   */
  trim: { windowStart: number; quantum: number }
}

export interface GenerationRequest {
  context: ComposedContext
  settings: GenerationSettings
  signal?: AbortSignal
  /**
   * Which story is being billed. Sent so the route can open a ledger row before
   * the first byte — the client is never the recorder, but it is the only place
   * that knows which manuscript the request belongs to. Optional because the
   * offline mock records nothing.
   */
  storyId?: string
  /** Which move triggered this, for the ledger. */
  requestKind?: GenerationRequestKind
}

/**
 * Exact token counts, from the provider rather than estimated. OpenRouter sends
 * these once, in the FINAL stream chunk, so nothing can show them mid-flight —
 * see the `reasoning` event for what is available while the model is still
 * working.
 */
export interface GenerationUsage {
  promptTokens: number
  completionTokens: number
  /** Tokens spent thinking. 0 on a model that did not reason. */
  reasoningTokens: number
  /**
   * What OpenRouter charged for this call, USD. Null when it declined to price
   * it, and null on the offline mock — a fabricated number here would be
   * indistinguishable from a record once it reached the ledger.
   */
  costUsd: number | null
  /** Prompt tokens served from cache. A subset of promptTokens, not an addition. */
  cachedPromptTokens: number | null
  /** Prompt tokens written to the provider cache. Null when not reported. */
  cacheWriteTokens: number | null
  /** Upstream split, for the "why was this expensive" breakdown only. */
  upstreamPromptCostUsd: number | null
  upstreamCompletionCostUsd: number | null
  /** True when the call rode a Bring-Your-Own-Key configuration. */
  isByok: boolean | null
}

/**
 * One thing the provider has to say. The stream used to be bare strings, which
 * left the client unable to tell "the request is in flight" from "the model has
 * been reasoning for eight seconds" — both looked like silence, and the UI had
 * nothing truthful to show for the wait.
 *
 * `reasoning` deliberately carries a CHARACTER COUNT and not the text. Hiding
 * the model's reasoning from the manuscript and knowing that it is happening are
 * separable concerns, and dropping the deltas outright gave up both. Nothing
 * downstream can reconstruct the reasoning from a number, so the "the manuscript
 * only ever receives prose" rule still holds by construction.
 */
/**
 * `meta` is the identity of the call, sent as early as it is known and never
 * repeated. It exists because usage rides the FINAL chunk exclusively: a
 * generation the writer stops has real tokens billed against it and no usage
 * event at all, so the only way to ever learn what it cost is to have kept the
 * handle OpenRouter answers questions about. `callId` is our own ledger row, so
 * the client can link the passage it is about to persist back to the money.
 */
export type GenerationEvent =
  | { type: "reasoning"; chars: number }
  | { type: "text"; value: string }
  | { type: "usage"; usage: GenerationUsage }
  | {
      type: "meta"
      /** OpenRouter's generation id, or null before/without one. */
      generationId: string | null
      /** The ledger row. Null on the offline mock, which records nothing. */
      callId: string | null
    }

export interface GenerationProvider {
  /**
   * Yields generation events. Concatenating every `text` event's value gives the
   * full continuation. Stops promptly on signal abort.
   */
  generate(request: GenerationRequest): AsyncIterable<GenerationEvent>
}

// ---------------------------------------------------------------------------
// Decision models
//
// A second kind of provider call, and deliberately not a variant of the first.
// A decision model is handed the thing to judge and a set of typed questions,
// and answers with probabilities rather than prose — there is no completion to
// stream, no temperature, and no prompt in the sense the rest of this file
// means it. Modelling it as "a completion whose output happens to be one word"
// is what the LLM tint picker already does, and the strictness that costs
// (see parseChoice in atmosphere.ts) is the thing these types remove.

/**
 * What one choice option means, as the provider takes it.
 *
 * A sentence is enough when the options are easy to tell apart. When they are
 * not, the provider's guidance is to send labelled fields — what the option
 * covers, what belongs to its neighbours instead, and a few examples. The
 * field names are ours; the provider reads them as labels, not as a schema.
 */
export type DecisionGuidance =
  string | Readonly<Record<string, string | readonly string[]>>

/**
 * What a question is allowed to say for itself.
 *
 * The provider accepts a string, an object or an array anywhere guidance is
 * taken. This app sends strings everywhere except a choice option, which may
 * need fields to separate it from its neighbours (see DecisionGuidance), and
 * the type says exactly that rather than widening to `unknown`.
 */
export type DecisionQuestion =
  | {
      type: "noul"
      instructions: string
      /** What true and false each mean. Both or neither — one alone is rejected. */
      criteria?: { true: string; false: string }
    }
  | {
      type: "choice"
      instructions: string
      /** Option key → what that option means. The keys ARE the legal answers. */
      criteria: Record<string, DecisionGuidance>
    }
  | {
      type: "score"
      instructions: string
      /** Ordered levels, 2–10 of them, answered as an index into this list. */
      criteria: readonly string[]
    }

/** P(true) for a `noul`. No confidence field — one number describes a coin. */
export interface NoulAnswer {
  type: "noul"
  noul: number
}

export interface ChoiceAnswer {
  type: "choice"
  /** The argmax, always one of the `criteria` keys that were sent. */
  choice: string
  /**
   * How peaked the distribution is, 0–1, and NOT simply the winner's
   * probability — a flat spread scores low even when one option edges ahead.
   * Optional because the provider's schema marks it so.
   */
  confidence?: number
  /** The full distribution over every option sent. Sums to 1. */
  probabilities?: Record<string, number>
}

export interface ScoreAnswer {
  type: "score"
  /** The expected value Σ level × P(level), so it is fractional, not an index. */
  score: number
  confidence?: number
  legend?: Record<string, unknown>
  probabilities?: Record<string, number>
}

export type DecisionAnswer = NoulAnswer | ChoiceAnswer | ScoreAnswer

/**
 * One decision call's reply.
 *
 * `usage` and `generationId` are the same two handles a completion returns and
 * are shaped identically on purpose: the ledger, the usage page and the cost
 * queries do not care which kind of call produced a row, and this is what lets
 * them go on not caring.
 */
export interface DecisionResult {
  answers: Record<string, DecisionAnswer>
  generationId: string | null
  usage: GenerationUsage | null
}
