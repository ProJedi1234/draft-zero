// lib/generation/engine/modules/inspect.ts — Read-only views of a story's
// modules for authors: how they bind, what state they hold, what a published
// turn did, and what a candidate would do in a turn that never commits.
//
// Nothing here writes. A dry run opens the same read-only state snapshot a
// live turn opens and drops it without committing, and calls no model. Script
// hosts come from the live turn's `openScriptHost`, so bindings match a turn.
import "server-only"

import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  or,
} from "drizzle-orm"

import { getDb } from "@/lib/db/client"
import { readLiveLoreEntities } from "@/lib/db/lore"
import {
  engineStateEffects,
  generationCalls,
  stories,
  storyEntries,
} from "@/lib/db/schema"
import { fail, ok, type ServiceResult } from "@/lib/services/result"
import { parseStoryFeatures } from "@/lib/world/features"

import { prepareModuleRuntime, type ScriptHost } from "../runtime"
import { BuiltinRefusal } from "../runtime/builtins"
import type { RuntimeDiagnostic, RuntimeIssue } from "../runtime/types"
import { openScriptHost, scriptSandboxEnabled } from "../sandbox"
import { openEngineStateRun } from "../state"
import { decodeOps, type OwnedStateOp, type StateField } from "../state/ops"
import { readLiveEffects } from "../state/storage"
import type { EngineStage, ToolFailure } from "../turn"
import { RequiredOperationError } from "../types"
import {
  collectCells,
  diffCells,
  foldSharedState,
  type CellChange,
  type InspectedCell,
} from "./diagnose"
import type { ModuleManifest } from "./manifest"
import { resolveModules, type ModuleIssue } from "./resolve"
import { listModules, type ModuleRecord } from "./service"

const DRY_RUN_TIMEOUT_MS = 15_000
const MAX_RESULT_CHARS = 2_000
const MAX_LEDGER_ROWS = 200
const MAX_EFFECT_OPS = 64
/** Issues, tools and hooks a dry run lists. */
const MAX_LISTED = 100
const AGENT_KINDS = ["generate", "retry", "continue"] as const

/**
 * Whether this server runs module scripts: `off` when `STORY_MODULE_SCRIPTS`
 * is not `quickjs`, `unavailable` when it is but the engine failed to start.
 */
export type ScriptAvailability = "quickjs" | "off" | "unavailable"

export interface InspectionScripts {
  availability: ScriptAvailability
  /** Absent unless `availability` is `quickjs`. */
  host?: ScriptHost
}

/** What a script call answers when the caller did not opt in to running scripts. */
export const SCRIPTS_WITHHELD =
  "Scripts did not run: this dry run did not opt in to running them."

/**
 * Opens the script host the way a live turn does, so bindings report what a
 * turn would run. Without `run`, the host binds scripts but refuses to execute
 * them, which keeps reads and plain dry runs from running author code.
 */
export async function openInspectionScripts(options: {
  run: boolean
  signal?: AbortSignal
  env?: Record<string, string | undefined>
}): Promise<InspectionScripts> {
  if (!scriptSandboxEnabled(options.env)) return { availability: "off" }
  const host = await openScriptHost({
    seed: `inspect-${crypto.randomUUID()}`,
    clock: Date.now(),
    env: options.env,
    signal: options.signal,
  })
  if (!host) return { availability: "unavailable" }
  return {
    availability: "quickjs",
    host: options.run ? host : { run: withheldScript },
  }
}

async function withheldScript(): Promise<never> {
  throw new BuiltinRefusal(SCRIPTS_WITHHELD)
}

export interface ModuleOverview {
  engineEnabled: boolean
  records: ModuleRecord[]
  /** Enabled modules that resolve, dependencies first. */
  active: string[]
  /** Active modules the runtime binds. A live turn runs these when the engine is on and `turnBlocked` is null. */
  bound: string[]
  /** Why every live turn would fail before narration, such as a required hook that cannot bind. */
  turnBlocked: string | null
  /** Resolution, stored-row, and binding issues. */
  issues: RuntimeIssue[]
  prepared: ReturnType<typeof prepareModuleRuntime>
}

/**
 * Plans the story's installation the way a live turn does. Pass the same
 * `scripts` host the live turn uses, so bindings report what would run.
 */
export async function inspectStoryModules(
  storyId: string,
  scripts?: ScriptHost
): Promise<ServiceResult<ModuleOverview>> {
  const listed = await listModules({ storyId }, { origin: null })
  if (!listed.ok) return listed
  const db = await getDb()
  const [story] = await db
    .select({ featuresJson: stories.featuresJson })
    .from(stories)
    .where(eq(stories.id, storyId))
  const { modules: records, issues } = listed.data
  const prepared = prepareModuleRuntime({
    resolution: { active: resolveModules(records).active, issues },
    scripts,
  })
  return ok({
    engineEnabled: Boolean(
      parseStoryFeatures(story?.featuresJson ?? null).engine?.enabled
    ),
    records,
    active: resolveModules(records).active.map((m) => m.id),
    bound: [...prepared.modules],
    turnBlocked:
      prepared.issues.find((i) => i.kind === "required_hook_unbound")
        ?.message ?? null,
    issues: [...prepared.issues],
    prepared,
  })
}

/** The live state each bound module sees now, one entry per cell. */
export async function readStoryEngineState(
  storyId: string,
  scripts?: ScriptHost
): Promise<ServiceResult<{ modules: string[]; cells: InspectedCell[] }>> {
  const overview = await inspectStoryModules(storyId, scripts)
  if (!overview.ok) return overview
  const { prepared } = overview.data
  const state = await openEngineStateRun(await getDb(), {
    storyId,
    runId: `inspect-${crypto.randomUUID()}`,
    fields: prepared.stateFields,
  })
  return ok({
    modules: [...prepared.modules],
    cells: collectCells(
      prepared.modules.map((moduleId) => ({
        moduleId,
        cells: state.forModule(moduleId).read(),
      })),
      prepared.stateFields
    ),
  })
}

/**
 * The live story and entity cells of `fields`, and what each live passage
 * changed, read from one snapshot.
 */
export async function readSharedState(
  storyId: string,
  fields: readonly StateField[]
) {
  const db = await getDb()
  const { effects, entities } = await db.transaction(
    async (tx) => ({
      effects: await readLiveEffects(tx, storyId),
      entities: await readLiveLoreEntities(tx, storyId),
    }),
    { isolationLevel: "repeatable read", accessMode: "read only" }
  )
  return foldSharedState(
    effects.map((row) => ({
      entryId: row.entryId,
      ops: decodeOps(row.opsJson),
    })),
    fields,
    entities
  )
}

export interface LedgerRound {
  role: "agent" | "narrator" | "unlinked"
  id: string
  modelId: string
  status: string
  promptTokens: number | null
  completionTokens: number | null
  cachedPromptTokens: number | null
  costUsd: string | null
  createdAt: string
}

export interface PassageTurn {
  entryId: string
  variantGroupId: string
  source: string
  /** Committed state ops anchored to this take, at most 64. */
  effects: OwnedStateOp[]
  effectCount: number
  /**
   * `exact` when the run's ledger ids are known, from its trace or from agent
   * rows stamped with the run id. Otherwise, for rows written before run ids
   * were stamped, the window opens at the previous generated passage, and every
   * row but the linked narrator is `unlinked`, since it may belong to an
   * unpublished run.
   */
  attribution: "exact" | "window"
  rounds: LedgerRound[]
}

/**
 * What one live passage's turn left behind: its effects and the ledger rounds
 * of its run. `runLedger` supplies the run's row ids while its trace is in
 * memory. Otherwise agent rows stamped with the run id, which is an engine
 * passage's entry id, name the run. Older agent rows carry no run id, so their
 * rounds come from a window, since runs on a story never overlap and the
 * passage is written last.
 */
export async function readPassageTurn(
  storyId: string,
  position: number,
  runLedger?: (
    entryId: string
  ) => readonly { id: string; role: "agent" | "narrator" }[] | undefined
): Promise<ServiceResult<PassageTurn>> {
  const db = await getDb()
  const [entry] = await db
    .select({
      id: storyEntries.id,
      variantGroupId: storyEntries.variantGroupId,
      source: storyEntries.source,
      createdAt: storyEntries.createdAt,
    })
    .from(storyEntries)
    .where(
      and(
        eq(storyEntries.storyId, storyId),
        eq(storyEntries.position, position),
        eq(storyEntries.isActive, true),
        isNull(storyEntries.deletedAt)
      )
    )
  if (!entry)
    return fail("not_found", `No live passage at position ${position}.`)
  const [effect] = await db
    .select({ opsJson: engineStateEffects.opsJson })
    .from(engineStateEffects)
    .where(eq(engineStateEffects.entryId, entry.id))
  const ledger = runLedger?.(entry.id)
  const columns = {
    id: generationCalls.id,
    storyEntryId: generationCalls.storyEntryId,
    modelId: generationCalls.modelId,
    status: generationCalls.status,
    promptTokens: generationCalls.promptTokens,
    completionTokens: generationCalls.completionTokens,
    cachedPromptTokens: generationCalls.cachedPromptTokens,
    costUsd: generationCalls.costUsd,
    createdAt: generationCalls.createdAt,
  }
  const runRows = async () =>
    db
      .select(columns)
      .from(generationCalls)
      .where(
        and(
          eq(generationCalls.storyId, storyId),
          or(
            eq(generationCalls.storyEntryId, entry.id),
            and(
              eq(generationCalls.role, "agent"),
              eq(generationCalls.runId, entry.id)
            )
          )
        )
      )
      .orderBy(asc(generationCalls.createdAt))
  let stamped: Awaited<ReturnType<typeof runRows>> | null = null
  let rows: Awaited<ReturnType<typeof windowRows>>
  if (ledger) {
    rows =
      ledger.length === 0
        ? []
        : await db
            .select(columns)
            .from(generationCalls)
            .where(
              and(
                eq(generationCalls.storyId, storyId),
                inArray(
                  generationCalls.id,
                  ledger.map((r) => r.id)
                )
              )
            )
            .orderBy(asc(generationCalls.createdAt))
  } else if (entry.source !== "generated") rows = []
  else {
    const run = await runRows()
    // A narrator row alone is a direct turn, or an engine turn from before
    // agent rows were stamped; the window tells those apart.
    if (run.some((row) => row.storyEntryId !== entry.id)) stamped = run
    rows = stamped ?? (await windowRows())
  }

  // Without the run's ledger ids, the run is the agent-kind rows between the
  // previous generated passage and this one, newest kept when there are many.
  async function windowRows() {
    const [previous] = await db
      .select({ createdAt: storyEntries.createdAt })
      .from(storyEntries)
      .where(
        and(
          eq(storyEntries.storyId, storyId),
          eq(storyEntries.source, "generated"),
          lt(storyEntries.createdAt, entry.createdAt)
        )
      )
      .orderBy(desc(storyEntries.createdAt))
      .limit(1)
    const newest = await db
      .select(columns)
      .from(generationCalls)
      .where(
        and(
          eq(generationCalls.storyId, storyId),
          inArray(generationCalls.requestKind, [...AGENT_KINDS]),
          // Rounds stamped for another run belong to that run, not this one.
          or(
            isNull(generationCalls.runId),
            eq(generationCalls.runId, entry.id)
          ),
          previous
            ? gt(generationCalls.createdAt, previous.createdAt)
            : undefined,
          lte(generationCalls.createdAt, entry.createdAt)
        )
      )
      .orderBy(desc(generationCalls.createdAt))
      .limit(MAX_LEDGER_ROWS)
    return newest.reverse()
  }

  const roles = new Map(ledger?.map((r) => [r.id, r.role]))
  const ops = effect ? decodeOps(effect.opsJson) : []
  return ok({
    entryId: entry.id,
    variantGroupId: entry.variantGroupId,
    source: entry.source,
    effects: ops.slice(0, MAX_EFFECT_OPS),
    effectCount: ops.length,
    attribution: ledger || stamped ? "exact" : "window",
    rounds: rows.map(({ storyEntryId, ...round }) => ({
      role:
        roles.get(round.id) ??
        (storyEntryId === entry.id
          ? "narrator"
          : stamped
            ? "agent"
            : "unlinked"),
      ...round,
    })),
  })
}

export interface DryRunCall {
  tool: string
  stage: EngineStage
  args?: Record<string, unknown>
}

export interface DryRunStep {
  step: string
  stage?: EngineStage
  ok: boolean
  /** How a call that answered text failed, as its tool reported it. */
  failure?: ToolFailure
  /** Handler text, at most 2,000 characters. */
  result?: string
  error?: string
}

export interface DryRunReport {
  /**
   * The resolution conflict `module_write` would refuse this candidate for,
   * or null. A write can still be refused for a turn in progress.
   */
  wouldRefuse: string | null
  bound: string[]
  issues: RuntimeIssue[]
  tools: { name: string; stages: EngineStage[] }[]
  hooks: { module: string; id: string; event: string; required: boolean }[]
  steps: DryRunStep[]
  /** The narrator direction hooks would add, when a passage was simulated. */
  direction: string | null
  ready: boolean
  blocked: string | null
  diagnostics: RuntimeDiagnostic[]
  changes: CellChange[]
}

/**
 * Runs one simulated turn: `turn.start`, input-stage calls, narration of
 * `passage` (when given) through the hooks, output-stage calls, then
 * `turn.finish`. The candidate replaces or joins the installed set and is
 * enabled for the run. No model is called and no state is committed.
 */
export async function dryRunModuleTurn(input: {
  storyId: string
  candidate?: ModuleManifest
  calls: readonly DryRunCall[]
  passage?: string
  scripts?: ScriptHost
  /** The caller's cancellation, such as a closed MCP request. */
  signal?: AbortSignal
}): Promise<ServiceResult<DryRunReport>> {
  const { storyId, candidate, calls, passage, scripts } = input
  const listed = await listModules({ storyId }, { origin: null })
  if (!listed.ok) return listed
  const current = listed.data.modules
  const withCandidate = (enabled: boolean) =>
    candidate
      ? [
          ...current.filter((m) => m.moduleId !== candidate.id),
          { manifest: candidate, enabled },
        ]
      : current
  // The write keeps an installed module's enabled flag; the run enables it.
  const installed = current.find((m) => m.moduleId === candidate?.id)
  const next = withCandidate(true)
  const storedIssues = listed.data.issues.filter(
    (issue) =>
      issue.kind === "invalid_manifest" && issue.moduleId !== candidate?.id
  )
  const resolution = resolveModules(next)
  const prepared = prepareModuleRuntime({
    resolution: {
      active: resolution.active,
      issues: [...storedIssues, ...resolution.issues],
    },
    scripts,
  })

  const steps: DryRunStep[] = []
  const report = {
    wouldRefuse: candidate
      ? newIssue(current, withCandidate(installed?.enabled ?? true))
      : null,
    bound: [...prepared.modules],
    issues: prepared.issues.slice(0, MAX_LISTED),
    tools: prepared.plan.modules
      .flatMap((m) =>
        m.tools.map((t) => ({
          name: `${m.manifest.id}__${t.tool.name}`,
          stages: [...t.tool.stages],
        }))
      )
      .slice(0, MAX_LISTED),
    hooks: prepared.plan.modules
      .flatMap((m) =>
        m.hooks.map((h) => ({
          module: m.manifest.id,
          id: h.hook.id,
          event: h.hook.event,
          required: Boolean(h.hook.required),
        }))
      )
      .slice(0, MAX_LISTED),
    steps,
  }
  const unbound = prepared.issues.find(
    (issue) => issue.kind === "required_hook_unbound"
  )
  if (unbound)
    return ok({
      ...report,
      direction: null,
      ready: false,
      blocked: unbound.message,
      diagnostics: [],
      changes: [],
    })

  const state = await openEngineStateRun(await getDb(), {
    storyId,
    runId: `dry-${crypto.randomUUID()}`,
    fields: prepared.stateFields,
  })
  const snapshot = () =>
    collectCells(
      prepared.modules.map((moduleId) => ({
        moduleId,
        cells: state.begin().forModule(moduleId).read(),
      })),
      prepared.stateFields
    )
  const before = snapshot()
  const deadline = AbortSignal.timeout(DRY_RUN_TIMEOUT_MS)
  const signal = input.signal
    ? AbortSignal.any([deadline, input.signal])
    : deadline
  const runtime = prepared.open({
    state,
    storyId,
    runId: `dry-${crypto.randomUUID()}`,
    signal,
  })
  let direction: string | null = null
  let stopped = false
  let callIndex = 0

  async function step(name: string, body: () => Promise<string | void>) {
    try {
      const result = await body()
      steps.push({
        step: name,
        ok: true,
        ...(typeof result === "string" ? { result: clip(result) } : {}),
      })
    } catch (error) {
      stopped = true
      steps.push({ step: name, ok: false, error: describe(error, deadline) })
    }
  }

  async function call({ tool, stage, args = {} }: DryRunCall) {
    const offered = () =>
      runtime
        .tools()
        .find(
          (t) => t.definition.function.name === tool && t.stages.includes(stage)
        )
    const moduleId = tool.split("__")[0]
    if (!offered() && tool.includes("__")) {
      const load = runtime
        .tools()
        .find((t) => t.definition.function.name === "skill_load")
      if (load)
        await load.execute(
          { skill: moduleId },
          { stage, signal, passage, callId: `dry-load-${callIndex}` }
        )
    }
    const handler = offered()
    if (!handler) {
      steps.push({
        step: `call ${tool}`,
        stage,
        ok: false,
        error: `${tool} is not offered in the ${stage} stage. Check the tool list, its when condition, and the issues.`,
      })
      return
    }
    let failure: ToolFailure | undefined
    try {
      const result = await handler.execute(args, {
        stage,
        signal,
        passage,
        callId: `dry-${callIndex++}`,
        failed: (kind) => (failure ??= kind),
      })
      steps.push({
        step: `call ${tool}`,
        stage,
        ok: !failure,
        ...(failure ? { failure } : {}),
        result: clip(result),
      })
    } catch (error) {
      stopped = true
      steps.push({
        step: `call ${tool}`,
        stage,
        ok: false,
        error: describe(error, deadline),
      })
    }
  }

  await step("turn.start", () => runtime.start())
  for (const c of calls.filter((c) => c.stage === "input"))
    if (!stopped) await call(c)
  if (passage !== undefined && !stopped)
    await step("narration", async () => {
      await runtime.write(async (given) => {
        direction = given ?? null
        return passage
      })()
    })
  for (const c of calls.filter((c) => c.stage === "output"))
    if (!stopped) await call(c)
  const status = stopped ? "failed" : "completed"
  await step("turn.finish", () => runtime.finish({ status, passage, signal }))
  const readiness = runtime.readiness()
  return ok({
    ...report,
    direction,
    ready: readiness.ready,
    blocked: readiness.ready ? null : readiness.reason,
    diagnostics: [...runtime.diagnostics()],
    changes: diffCells(before, snapshot()),
  })
}

/** Mirrors the service's refusal: a resolution issue the current state lacks. */
function newIssue(
  current: readonly { manifest: ModuleManifest; enabled: boolean }[],
  next: readonly { manifest: ModuleManifest; enabled: boolean }[]
): string | null {
  const key = (issue: ModuleIssue) => `${issue.moduleId}\n${issue.message}`
  const before = new Set(resolveModules(current).issues.map(key))
  return (
    resolveModules(next).issues.find((i) => !before.has(key(i)))?.message ??
    null
  )
}

function describe(error: unknown, deadline: AbortSignal): string {
  if (error instanceof RequiredOperationError) return error.message
  if (deadline.aborted) return "The dry run timed out."
  return error instanceof DOMException && error.name === "AbortError"
    ? "The dry run was cancelled."
    : error instanceof Error
      ? clip(error.message)
      : "The step failed."
}

function clip(text: string): string {
  return text.length <= MAX_RESULT_CHARS
    ? text
    : `${text.slice(0, MAX_RESULT_CHARS - 1)}…`
}

/** Where each engine run's passage sits now; absent when it never published. */
export async function passagesForRuns(
  storyId: string,
  runIds: readonly string[]
): Promise<Map<string, { position: number; live: boolean }>> {
  if (runIds.length === 0) return new Map()
  const db = await getDb()
  const rows = await db
    .select({
      id: storyEntries.id,
      position: storyEntries.position,
      isActive: storyEntries.isActive,
      deletedAt: storyEntries.deletedAt,
    })
    .from(storyEntries)
    .where(
      and(
        eq(storyEntries.storyId, storyId),
        inArray(storyEntries.id, [...runIds])
      )
    )
  return new Map(
    rows.map((row) => [
      row.id,
      { position: row.position, live: row.isActive && row.deletedAt === null },
    ])
  )
}
