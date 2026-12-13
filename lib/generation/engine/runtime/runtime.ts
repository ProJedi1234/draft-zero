// One run's module runtime. Tool calls and hooks each run in their own state
// transaction: their writes, and the writes of every hook their events reach,
// apply together when the call finishes in time, or not at all.
//
// Every execution is admitted again where it runs, against the state it would
// write on top of: the stage, the tool's `when` condition and the builtin's
// `available` check, and the granted permissions. An earlier call in the same
// round therefore cannot leave a later one running on a stale offer.
//
// A required hook that fails, cannot run, or never gets to run makes
// `readiness()` refuse publication. Hooks that run before narration also throw
// `RequiredOperationError`, so no prose streams.
import { isDeepStrictEqual } from "node:util"

import type { trackTurn } from "../progress"
import type { HookEvent, ModulePermission } from "../modules/manifest"
import { createSkillCatalog, skillToolName } from "../skills/catalog"
import { createSkillSession, type SkillSessionLimits } from "../skills/session"
import type { EngineStateTransaction, EngineStateView } from "../state/overlay"
import type { EngineStage, EngineTool, ToolFailure } from "../turn"
import { RequiredOperationError } from "../types"
import { BuiltinRefusal, ToolTimeout } from "./builtins"
import { moduleDescriptor } from "./descriptor"
import {
  HOOK_STAGES,
  type ModulePlan,
  type ModuleRuntimePlan,
  type PlannedHook,
  type PlannedTool,
} from "./prepare"
import {
  DEFAULT_MODULE_RUNTIME_LIMITS,
  type ModuleRuntimeLimits,
  type RuntimeDiagnostic,
} from "./types"

/** The narrator's direction limit in `turn.ts`. */
const MAX_DIRECTION = 2_000

export interface ModuleStateHandle {
  begin(): EngineStateTransaction
}

export interface OpenModuleRuntimeInput {
  /** The run from `openEngineStateRun`, opened with the prepared `stateFields`. */
  state: ModuleStateHandle
  storyId: string
  runId: string
  /** The turn's signal. Tool calls and hooks before `turn.finish` stop with it. */
  signal: AbortSignal
  limits?: Partial<ModuleRuntimeLimits>
  skillLimits?: Partial<SkillSessionLimits>
  observer?: Pick<ReturnType<typeof trackTurn>, "hook" | "issue" | "skipped">
}

export type FinishStatus = "completed" | "stopped" | "failed"

export interface FinishOutcome {
  minutesElapsed?: number
  status: FinishStatus
  passage?: string
  /** Cancels finish hooks early, such as on shutdown. Each also has its own deadline. */
  signal?: AbortSignal
}

export interface ModuleRuntime {
  /** Module ids that run, dependencies first. */
  readonly modules: readonly string[]
  /** Pass as `runEngineTurn({ tools })`; it is re-read before every round. */
  tools(): readonly EngineTool[]
  /** Loadable modules for the agent's opening context; empty when none. */
  index(): string
  /** Runs `turn.start` hooks. A failed required hook throws `RequiredOperationError`. */
  start(): Promise<void>
  /**
   * Wraps the narrator callback. `turn.beforeWrite` hooks run first, and a
   * failed required one throws `RequiredOperationError` before any byte
   * streams. `narration.direct` hooks add to the direction. `turn.afterWrite`
   * hooks see the passage.
   */
  write(
    write: (direction?: string) => Promise<string>
  ): (direction?: string) => Promise<string>
  /**
   * Stops new tool calls, runs `turn.finish` hooks, then seals the runtime.
   * After Stop the hooks still run and are checked, but their writes are
   * discarded. Idempotent; never throws for a hook.
   */
  finish(outcome: FinishOutcome): Promise<void>
  /** Whether the staged state may be committed with the passage. */
  readiness(): { ready: true } | { ready: false; reason: string }
  usedWorldTime(): boolean
  diagnostics(): readonly RuntimeDiagnostic[]
}

interface Emitted {
  topic: string
  from: string
  payload: unknown
}

interface Invocation {
  moduleId: string
  target: PlannedHook["target"]
  /** Granted permissions within the caller's ceiling. */
  permissions: ReadonlySet<ModulePermission>
  args: Record<string, unknown>
  stage: EngineStage
  hook?: string
  event?: { name: HookEvent; topic?: string; from?: string; payload?: unknown }
  passage?: string
  signal: AbortSignal
  seed: string
}

export function openModuleRuntime(
  plan: ModuleRuntimePlan,
  input: OpenModuleRuntimeInput
): ModuleRuntime {
  const limits = { ...DEFAULT_MODULE_RUNTIME_LIMITS }
  for (const [key, value] of Object.entries(input.limits ?? {}))
    if (value !== undefined) limits[key as keyof ModuleRuntimeLimits] = value
  const byId = new Map(plan.modules.map((m) => [m.manifest.id, m]))
  const diagnostics: RuntimeDiagnostic[] = []
  const requiredFailures: string[] = []
  const hooksFor = (event: HookEvent) =>
    plan.modules.flatMap((m) => m.hooks.filter((h) => h.hook.event === event))
  const requiredFor = (event: HookEvent) =>
    hooksFor(event).filter((h) => h.hook.required)
  let phase: "open" | "finishing" | "closed" = "open"
  let finishing: Promise<void> | undefined
  let started = requiredFor("turn.start").length === 0
  let afterWritePending = false
  // Required delivery and its effects settle together at the outer invocation.
  const pendingDeliveries = new Set<EngineStateTransaction>()
  let usedWorldTime = false
  let hookRuns = 0
  let events = 0

  const note = (entry: RuntimeDiagnostic) => {
    diagnostics.push(entry)
    if (!entry.hook) input.observer?.issue(entry)
  }
  const effective = (permissions: readonly ModulePermission[]) =>
    new Set(permissions.filter((permission) => plan.grants.has(permission)))

  function requiredFailed(
    hook: PlannedHook,
    message: string,
    observed = false
  ): string {
    if (!observed) input.observer?.skipped(hook)
    const text = `${hook.moduleId} hook ${hook.hook.id}: ${message}`
    requiredFailures.push(text)
    note({
      moduleId: hook.moduleId,
      kind: "required_failed",
      hook: hook.hook.id,
      message,
    })
    return text
  }

  function subscribers(from: string, topic: string) {
    return hooksFor("module.event").filter(
      (hook) =>
        hook.moduleId !== from &&
        hook.hook.topic === topic &&
        (hook.hook.from === undefined || hook.hook.from === from)
    )
  }

  function checkRequired() {
    if (requiredFailures.length)
      throw new RequiredOperationError(requiredFailures[0])
    if (pendingDeliveries.size)
      throw new RequiredOperationError("A required event was not delivered.")
  }

  /** Why this tool may not run now, or null. Reads only through an authorized view. */
  function admission(
    planned: PlannedTool,
    stage: EngineStage,
    permissions: ReadonlySet<ModulePermission>,
    view: EngineStateView
  ): string | null {
    if (!planned.tool.stages.includes(stage))
      return `${planned.tool.name} does not run in the ${stage} stage.`
    const denied = planned.needs.filter((p) => !permissions.has(p))
    if (denied.length > 0)
      return `${planned.tool.name} needs ${denied.join(", ")}.`
    const { when } = planned.tool
    if (when) {
      const cell = view
        .read()
        .find(
          (c) => c.address.scope === when.scope && c.address.key === when.key
        )
      const holds =
        when.equals !== undefined
          ? cell !== undefined && isDeepStrictEqual(cell.value, when.equals)
          : (when.present ?? true) === (cell !== undefined)
      if (!holds) return `${planned.tool.name} is not available right now.`
    }
    if (
      planned.builtin?.available &&
      !planned.builtin.available({ config: planned.config, state: view })
    )
      return `${planned.tool.name} is not available right now.`
    return null
  }

  async function invoke(
    call: Invocation,
    tx: EngineStateTransaction,
    depth: number
  ): Promise<string> {
    call.signal.throwIfAborted()
    const owner = byId.get(call.moduleId)!
    const state = tx.forModule(call.moduleId)
    if (call.target.kind === "tool") {
      const problem = admission(
        call.target.tool,
        call.stage,
        call.permissions,
        state
      )
      if (problem) throw new BuiltinRefusal(problem)
    }
    const outbox: Emitted[] = []
    const emit = (topic: string, payload: unknown) => {
      call.signal.throwIfAborted()
      if (!call.permissions.has("events.emit"))
        throw new BuiltinRefusal("This call may not emit events.")
      const required = subscribers(call.moduleId, topic).find(
        (hook) => hook.hook.required
      )
      const refuse = (message: string): never => {
        if (required)
          throw new RequiredOperationError(requiredFailed(required, message))
        throw new BuiltinRefusal(message)
      }
      if (depth + 1 > limits.maxEventDepth)
        refuse("Events cannot nest that deeply.")
      if (events >= limits.maxEvents)
        refuse("Modules have emitted their events for this turn.")
      const json = JSON.stringify(payload ?? null)
      if (
        json === undefined ||
        new TextEncoder().encode(json).length > limits.maxEventPayloadBytes
      )
        refuse("The event payload is too large.")
      if (required) pendingDeliveries.add(tx)
      events++
      outbox.push({ topic, from: call.moduleId, payload: JSON.parse(json) })
    }

    let result: unknown
    if (call.target.kind === "tool" && call.target.tool.builtin) {
      const { builtin, config } = call.target.tool
      result = await builtin.execute({
        moduleId: call.moduleId,
        manifest: owner.manifest,
        config,
        args: call.args,
        state,
        emit,
        random: seededRandom(`${input.runId}\0${call.moduleId}\0${call.seed}`),
        stage: call.stage,
        hook: call.hook,
        event: call.event,
        passage: call.passage,
        signal: call.signal,
      })
    } else {
      result = await runScript(call, owner, state, emit)
    }
    if (typeof result !== "string")
      throw new TypeError("A module handler must return text.")
    call.signal.throwIfAborted()
    for (const event of outbox)
      await deliver(event, tx, depth + 1, call.stage, call.signal)
    return result
  }

  async function runScript(
    call: Invocation,
    owner: ModulePlan,
    state: EngineStateView,
    emit: (topic: string, payload: unknown) => void
  ): Promise<unknown> {
    const scriptId =
      call.target.kind === "script"
        ? call.target.script
        : call.target.tool.tool.handler.kind === "script"
          ? call.target.tool.tool.handler.script
          : undefined
    const script = owner.manifest.scripts.find((s) => s.id === scriptId)
    const host = plan.scripts
    if (!host || !script)
      throw new BuiltinRefusal("This server runs no module scripts.")
    const source = owner.manifest.resources.find(
      (r) => r.path === script.entry
    )!.content
    const outcome = await host.run({
      moduleId: call.moduleId,
      script: script.id,
      source,
      args: call.args,
      state: call.permissions.has("state.read") ? state.read() : [],
      event: call.event,
      passage: call.passage,
      signal: call.signal,
    })
    call.signal.throwIfAborted()
    if (outcome.ops?.length) {
      if (!call.permissions.has("state.write"))
        throw new BuiltinRefusal("This call may not write state.")
      const staged = state.stage(outcome.ops)
      if (!staged.ok) throw new BuiltinRefusal(staged.error)
    }
    for (const event of outcome.events ?? []) emit(event.topic, event.payload)
    return outcome.result
  }

  /**
   * Runs every subscriber in its own child transaction of the emitting call.
   * A required subscriber that cannot run or declines fails the turn.
   */
  async function deliver(
    event: Emitted,
    tx: EngineStateTransaction,
    depth: number,
    stage: EngineStage,
    signal: AbortSignal
  ) {
    for (const hook of subscribers(event.from, event.topic)) {
      const failed = (message: string) => {
        if (hook.hook.required)
          throw new RequiredOperationError(requiredFailed(hook, message, true))
        note({
          moduleId: hook.moduleId,
          kind: "hook_failed",
          hook: hook.hook.id,
          message,
        })
      }
      if (hookRuns >= limits.maxHookRuns) {
        input.observer?.skipped(hook)
        failed(`Dropped ${event.topic}: the hook budget is spent.`)
        continue
      }
      const finish = input.observer?.hook(hook)
      hookRuns++
      const child = tx.begin()
      const deadline = deadlineSignal(limits.hookTimeoutMs, signal)
      try {
        const result = await race(
          invoke(
            hookInvocation(hook, stage, deadline.signal, {
              event: {
                name: "module.event",
                topic: event.topic,
                from: event.from,
                payload: event.payload,
              },
            }),
            child,
            depth
          ),
          deadline.signal
        )
        deadline.signal.throwIfAborted()
        const committed = child.commit()
        if (!committed.ok) throw new BuiltinRefusal(committed.error)
        if (pendingDeliveries.delete(child)) pendingDeliveries.add(tx)
        finish?.("ok", result)
      } catch (error) {
        finish?.(hookFailure(error, deadline.signal, signal))
        if (error instanceof RequiredOperationError) throw error
        failed(describe(error, deadline.signal))
        signal.throwIfAborted()
      } finally {
        deadline.dispose()
      }
    }
  }

  function hookInvocation(
    hook: PlannedHook,
    stage: EngineStage,
    signal: AbortSignal,
    extra: Pick<Invocation, "event" | "passage">
  ): Invocation {
    return {
      moduleId: hook.moduleId,
      target: hook.target,
      permissions: new Set(hook.permissions),
      args: (hook.hook.arguments as Record<string, unknown> | undefined) ?? {},
      stage,
      hook: hook.hook.id,
      signal,
      seed: `hook:${hook.hook.id}:${hookRuns}`,
      ...extra,
    }
  }

  async function runTool(
    planned: PlannedTool,
    args: Record<string, unknown>,
    context: {
      stage: EngineStage
      signal: AbortSignal
      passage?: string
      callId: string
      failed?: (kind: ToolFailure) => void
    }
  ): Promise<string> {
    const refuse = (message: string, kind: ToolFailure = "refused") => {
      context.failed?.(kind)
      return toolError(message)
    }
    if (phase !== "open") return refuse("The turn has finished.")
    const tx = input.state.begin()
    try {
      const result = await invoke(
        {
          moduleId: planned.moduleId,
          target: { kind: "tool", tool: planned },
          permissions: effective(planned.permissions),
          args,
          stage: context.stage,
          passage: context.passage,
          signal: context.signal,
          seed: `call:${context.callId}`,
        },
        tx,
        0
      )
      context.signal.throwIfAborted()
      if (phase !== "open") {
        note({
          moduleId: planned.moduleId,
          kind: "call_discarded",
          tool: planned.tool.name,
          message: "The call finished after the turn did.",
        })
        return refuse("The turn has finished.")
      }
      const committed = tx.commit()
      if (!committed.ok) return refuse(committed.error)
      pendingDeliveries.delete(tx)
      return result
    } catch (error) {
      if (error instanceof BuiltinRefusal)
        return refuse(
          error.message,
          error instanceof ToolTimeout ? "timeout" : "refused"
        )
      throw error
    }
  }

  /**
   * Runs one lifecycle event's hooks in module order. Returns narration
   * directions. Blocking events throw on a required failure; the others
   * record it so `readiness()` refuses publication.
   */
  async function lifecycle(
    event: Exclude<HookEvent, "module.event">,
    extra: {
      passage?: string
      payload?: { status: FinishStatus }
      minutesElapsed?: number
      signal?: AbortSignal
      discard?: boolean
    }
  ): Promise<string[]> {
    const blocking = event === "turn.start" || event === "turn.beforeWrite"
    const outer = extra.signal ?? input.signal
    const directions: string[] = []
    for (const hook of hooksFor(event)) {
      const failed = (message: string) => {
        if (!hook.hook.required) {
          note({
            moduleId: hook.moduleId,
            kind: "hook_failed",
            hook: hook.hook.id,
            message,
          })
          return
        }
        const text = requiredFailed(hook, message, true)
        if (blocking) throw new RequiredOperationError(text)
      }
      if (outer.aborted) {
        input.observer?.hook(hook)("stopped")
        if (blocking) outer.throwIfAborted()
        failed("The turn stopped before the hook ran.")
        continue
      }
      if (hookRuns >= limits.maxHookRuns) {
        input.observer?.skipped(hook)
        failed("The hook budget is spent.")
        continue
      }
      const finish = input.observer?.hook(hook)
      hookRuns++
      const deadline = deadlineSignal(limits.hookTimeoutMs, outer)
      const tx = input.state.begin()
      const hasClock =
        extra.minutesElapsed !== undefined &&
        !input.signal.aborted &&
        hook.permissions.includes("world.read")
      const payload = hasClock
        ? { ...extra.payload, minutesElapsed: extra.minutesElapsed }
        : extra.payload
      try {
        const result = await race(
          invoke(
            hookInvocation(hook, HOOK_STAGES[event], deadline.signal, {
              passage: extra.passage,
              event: { name: event, payload },
            }),
            tx,
            0
          ),
          deadline.signal
        )
        deadline.signal.throwIfAborted()
        if (phase === "closed")
          throw new BuiltinRefusal("The turn has finished.")
        if (!extra.discard && !input.signal.aborted) {
          const committed = tx.commit()
          if (!committed.ok) throw new BuiltinRefusal(committed.error)
          if (hasClock) usedWorldTime = true
        }
        pendingDeliveries.delete(tx)
        if (hook.directs && result.trim())
          directions.push(limitText(result.trim(), limits.maxHookDirection))
        finish?.("ok", result)
      } catch (error) {
        finish?.(hookFailure(error, deadline.signal, outer))
        if (blocking) input.signal.throwIfAborted()
        if (error instanceof RequiredOperationError) {
          // A required subscriber already recorded its own failure.
          if (blocking) throw error
          if (hook.hook.required) requiredFailed(hook, error.message, true)
          continue
        }
        failed(describe(error, deadline.signal))
      } finally {
        deadline.dispose()
      }
    }
    return directions
  }

  const catalog = createSkillCatalog(
    plan.modules.map((m) => moduleDescriptor(m.manifest, m.tools, runTool))
  )
  const session = createSkillSession({
    catalog,
    grants: [...plan.grants],
    limits: input.skillLimits,
  })
  const offers = new Map(
    plan.modules.flatMap((m) =>
      m.tools.map(
        (t) => [skillToolName(m.manifest.id, t.tool.name), t] as const
      )
    )
  )

  /** The turn filters by stage itself; this checks conditions and grants. */
  function offered(planned: PlannedTool): boolean {
    try {
      const permissions = effective(planned.permissions)
      const view = input.state.begin().forModule(planned.moduleId)
      const stage = planned.tool.stages[0]
      return admission(planned, stage, permissions, view) === null
    } catch {
      return false
    }
  }

  return {
    modules: plan.modules.map((m) => m.manifest.id),
    tools: () =>
      phase === "open"
        ? session.tools().filter((tool) => {
            const planned = offers.get(tool.definition.function.name)
            return !planned || offered(planned)
          })
        : [],
    index: () => session.index(),
    async start() {
      await lifecycle("turn.start", {})
      started = true
    },
    write: (write) => async (direction) => {
      checkRequired()
      const directions = await lifecycle("turn.beforeWrite", {})
      checkRequired()
      const combined =
        [direction, ...directions]
          .filter((part): part is string => Boolean(part))
          .join("\n\n")
          .slice(0, MAX_DIRECTION) || undefined
      if (requiredFor("turn.afterWrite").length > 0) afterWritePending = true
      const passage = await write(combined)
      await lifecycle("turn.afterWrite", { passage })
      afterWritePending = false
      return passage
    },
    finish(outcome) {
      finishing ??= (async () => {
        phase = "finishing"
        if (afterWritePending) {
          // Stop still blocks publication, but the pending hooks did not fail.
          const stopped = outcome.status === "stopped" || input.signal.aborted
          for (const hook of requiredFor("turn.afterWrite")) {
            if (stopped) input.observer?.hook(hook)("stopped")
            requiredFailed(
              hook,
              "Narration ended before the hook ran.",
              stopped
            )
          }
        }
        afterWritePending = false
        try {
          await lifecycle("turn.finish", {
            passage: outcome.passage,
            payload: { status: outcome.status },
            minutesElapsed:
              outcome.status === "completed"
                ? outcome.minutesElapsed
                : undefined,
            signal: outcome.signal ?? new AbortController().signal,
            discard: outcome.status === "stopped" || input.signal.aborted,
          })
        } finally {
          phase = "closed"
        }
      })()
      return finishing
    },
    readiness() {
      if (phase !== "closed")
        return {
          ready: false,
          reason: "The module runtime has not finished the turn.",
        }
      if (!started)
        return {
          ready: false,
          reason: "Required turn.start hooks did not run.",
        }
      if (requiredFailures.length > 0)
        return { ready: false, reason: requiredFailures[0] }
      if (pendingDeliveries.size)
        return { ready: false, reason: "A required event was not delivered." }
      return { ready: true }
    },
    usedWorldTime: () => usedWorldTime,
    diagnostics: () => [...diagnostics],
  }
}

function hookFailure(
  error: unknown,
  deadline: AbortSignal,
  outer: AbortSignal
) {
  if (outer.aborted) return "stopped"
  if (deadline.aborted || error instanceof ToolTimeout) return "timeout"
  if (
    error instanceof BuiltinRefusal &&
    !error.message.startsWith("The script failed:")
  )
    return "refused"
  return "threw"
}

function describe(error: unknown, signal: AbortSignal): string {
  if (error instanceof BuiltinRefusal) return error.message
  if (signal.aborted) return "The hook timed out or was stopped."
  return "The hook failed."
}

function deadlineSignal(timeoutMs: number, outer: AbortSignal) {
  const controller = new AbortController()
  const forward = () => controller.abort(outer.reason)
  outer.addEventListener("abort", forward, { once: true })
  if (outer.aborted) forward()
  const timer = setTimeout(
    () => controller.abort(new Error("The hook timed out.")),
    timeoutMs
  )
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer)
      outer.removeEventListener("abort", forward)
    },
  }
}

/** Stops waiting when the signal aborts, even if the work ignores it. */
function race<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener("abort", stop, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener("abort", stop)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", stop)
        reject(error)
      }
    )
  })
}

/** FNV-1a into mulberry32, so a call's rolls repeat for the same run and call id. */
function seededRandom(seed: string): () => number {
  let hash = 0x811c9dc5
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  let state = hash >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

function toolError(error: string): string {
  return JSON.stringify({ error })
}

function limitText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}
