// lib/generation/engine/trace.ts — A bounded, in-process record of recent
// engine turns. Web progress and MCP diagnostics share retention, not payloads.
//
// It keeps what explains a turn's outcome: which modules ran, what was left
// out, which tools were called and how they ended, and hook diagnostics. It
// never keeps prompts, prose, tool arguments, tool results, or their error text. A restart
// clears it; the ledger and committed effects are the durable record.
import { TURNS_PER_STORY, type TurnProgress } from "@/lib/story/turn-progress"
import type { trackTurn } from "./progress"
import type { RuntimeDiagnostic, RuntimeIssue } from "./runtime/types"
import { GUEST_TEXT_LEADS } from "./sandbox/quickjs"
import type { EngineStage, EngineTool, ToolFailure } from "./turn"

const MAX_STORIES = 64
const MAX_CALLS = 32
const MAX_ENTRIES = 32
const MAX_TEXT = 240

export interface TracedCall {
  tool: string
  stage: EngineStage
  ms: number
  /**
   * How the tool reported the call: `invalid` arguments, `refused`, or
   * `timeout`. `threw` when it threw. Never inferred from the result text.
   */
  outcome: "ok" | ToolFailure | "threw"
}

export interface TurnTrace {
  runId: string
  requestKind: string
  startedAt: string
  finishedAt?: string
  status?: "ok" | "error" | "aborted"
  /** The run's ledger rows, so a passage's rounds are exact while this trace lives. */
  ledger: { id: string; role: "agent" | "narrator" }[]
  /** At most 32; `moduleCount` has the total. */
  modules: string[]
  moduleCount: number
  issues: RuntimeIssue[]
  calls: TracedCall[]
  /** Calls past the cap, counted but not kept. */
  droppedCalls: number
  diagnostics: RuntimeDiagnostic[]
  /** Null when the runtime allowed committing its state. */
  blocked?: string | null
}

type Store = Map<string, { trace: TurnTrace; progress?: TurnProgress }[]>
const KEY = Symbol.for("draft-zero.engine-traces.v2")
const holder = globalThis as unknown as Record<symbol, Store | undefined>
const store: Store = (holder[KEY] ??= new Map())

/** Newest first. Copies, so callers cannot change the record. */
export function recentTurnTraces(storyId: string): TurnTrace[] {
  return structuredClone(
    (store.get(storyId) ?? []).map((item) => item.trace)
  ).reverse()
}

export function recentTurnProgress(storyId: string): TurnProgress[] {
  return structuredClone(
    (store.get(storyId) ?? []).flatMap(({ progress }) =>
      progress?.status ? [progress] : []
    )
  ).reverse()
}

export function clearTurnTraces(): void {
  store.clear()
}

export function startTurnTrace(input: {
  storyId: string
  runId: string
  requestKind: string
  progress?: TurnProgress
  observer?: ReturnType<typeof trackTurn>
}) {
  const trace: TurnTrace = {
    runId: input.runId,
    requestKind: input.requestKind,
    startedAt: new Date().toISOString(),
    modules: [],
    moduleCount: 0,
    issues: [],
    calls: [],
    droppedCalls: 0,
    ledger: [],
    diagnostics: [],
  }
  const list = store.get(input.storyId) ?? []
  store.delete(input.storyId)
  store.set(
    input.storyId,
    [...list, { trace, progress: input.progress }].slice(-TURNS_PER_STORY)
  )
  // Map order is insertion order, so the first key is the least recent story.
  while (store.size > MAX_STORIES) store.delete(store.keys().next().value!)

  const record = (call: TracedCall) => {
    if (trace.calls.length < MAX_CALLS) trace.calls.push(call)
    else trace.droppedCalls++
  }

  return {
    prepared(modules: readonly string[], issues: readonly RuntimeIssue[]) {
      trace.modules = modules.slice(0, MAX_ENTRIES)
      trace.moduleCount = modules.length
      trace.issues = issues.slice(0, MAX_ENTRIES).map(clipIssue)
    },
    /** Wraps a tool source so each execution is recorded. */
    tools(source: () => readonly EngineTool[]): () => readonly EngineTool[] {
      return () =>
        source().map((tool) => ({
          ...tool,
          async execute(args, context) {
            const started = performance.now()
            const finish = input.observer?.tool(
              tool.definition.function.name,
              args
            )
            let failure: ToolFailure | undefined
            const done = (outcome: TracedCall["outcome"]) =>
              record({
                tool: tool.definition.function.name,
                stage: context.stage,
                ms: Math.round(performance.now() - started),
                outcome,
              })
            try {
              const result = await tool.execute(args, {
                ...context,
                failed(kind) {
                  failure ??= kind
                  context.failed?.(kind)
                },
              })
              done(failure ?? "ok")
              finish?.(
                context.signal.aborted ? "stopped" : (failure ?? "ok"),
                result
              )
              return result
            } catch (cause) {
              done("threw")
              finish?.(context.signal.aborted ? "stopped" : "threw")
              throw cause
            }
          },
        }))
    },
    finish(outcome: {
      status: TurnTrace["status"]
      ledger: readonly { callId: string; role: "agent" | "narrator" }[]
      diagnostics: readonly RuntimeDiagnostic[]
      blocked: string | null
    }) {
      trace.finishedAt = new Date().toISOString()
      trace.status = outcome.status
      trace.ledger = outcome.ledger
        .slice(0, MAX_ENTRIES)
        .map(({ callId, role }) => ({ id: callId, role }))
      trace.diagnostics = outcome.diagnostics
        .slice(0, MAX_ENTRIES)
        .map((d) => ({ ...d, message: clip(withoutGuestText(d.message)) }))
      trace.blocked = outcome.blocked && clip(withoutGuestText(outcome.blocked))
    },
  }
}

/**
 * Why a turn did not publish, from app-controlled text only. The end frame
 * repeats the loop's error unless saving failed, so a different end error is
 * the save refusal (a fixed message or an engine state conflict), never
 * provider text.
 */
export function publicationRefusal(input: {
  publish: boolean
  loopError: string | null
  settled: "ok" | "error" | "aborted"
  endError: string | null
}): string | null {
  if (!input.publish) return input.loopError
  const echoed = input.settled === "error" ? input.loopError : null
  return input.endError !== echoed ? input.endError : null
}

/** A script's refusal text can echo the passage or state, so only its fixed lead-in stays. */
export function withoutGuestText(text: string): string {
  let cut: { at: number; lead: string } | undefined
  for (const lead of GUEST_TEXT_LEADS) {
    const at = text.indexOf(lead)
    if (at >= 0 && (!cut || at < cut.at)) cut = { at, lead }
  }
  return cut ? `${text.slice(0, cut.at + cut.lead.length - 1)}.` : text
}

function clipIssue(issue: RuntimeIssue): RuntimeIssue {
  return { ...issue, message: clip(issue.message) }
}

function clip(text: string): string {
  return text.length <= MAX_TEXT ? text : `${text.slice(0, MAX_TEXT - 1)}…`
}
