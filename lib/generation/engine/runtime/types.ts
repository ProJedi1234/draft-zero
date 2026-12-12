import type { HookEvent, ModulePermission } from "../modules/manifest"
import type { ModuleIssue } from "../modules/resolve"
import type { StateOp } from "../state/ops"
import type { StateCell } from "../state/overlay"

/** The permissions the shipped builtins implement. Anything else is denied. */
export const DEFAULT_MODULE_GRANTS: readonly ModulePermission[] = Object.freeze(
  ["state.read", "state.write", "events.emit", "narration.direct", "world.read"]
)

export interface ModuleRuntimeLimits {
  /** Hook executions per turn, event deliveries included. */
  maxHookRuns: number
  hookTimeoutMs: number
  /** Events emitted per turn. */
  maxEvents: number
  /** An event delivered to a hook that emits again is depth 2. */
  maxEventDepth: number
  maxEventPayloadBytes: number
  /** Characters a narration.direct hook adds to the narrator's direction. */
  maxHookDirection: number
}

export const DEFAULT_MODULE_RUNTIME_LIMITS: ModuleRuntimeLimits = Object.freeze(
  {
    maxHookRuns: 32,
    hookTimeoutMs: 5_000,
    maxEvents: 16,
    maxEventDepth: 2,
    maxEventPayloadBytes: 2_048,
    maxHookDirection: 500,
  }
)

export type RuntimeIssueKind =
  | ModuleIssue["kind"]
  | "unknown_builtin"
  | "invalid_config"
  | "missing_permission"
  | "not_granted"
  | "script_unavailable"
  | "invalid_skill"
  | "unbound_target"
  | "stage_mismatch"
  | "required_hook_unbound"

export interface RuntimeIssue {
  moduleId: string
  kind: RuntimeIssueKind
  message: string
  /** The tool or hook the issue drops, when it drops less than the module. */
  part?: { tool: string } | { hook: string }
}

export interface RuntimeDiagnostic {
  moduleId: string
  kind:
    | "hook_failed"
    | "hook_skipped"
    | "event_dropped"
    | "call_discarded"
    | "required_failed"
    | "required_pending"
  message: string
  hook?: string
  tool?: string
}

/**
 * The narrow seam for a future script sandbox. A script sees plain JSON and
 * returns plain JSON; the runtime applies its ops and events through the same
 * transaction and permission checks a builtin gets. No host ships today, so
 * script tools and hooks stay unbound and are reported as `script_unavailable`.
 */
export interface ScriptHost {
  run(input: {
    moduleId: string
    script: string
    /** The entry resource's text. */
    source: string
    args: Record<string, unknown>
    state: StateCell[]
    event?: {
      name: HookEvent
      topic?: string
      from?: string
      payload?: unknown
    }
    passage?: string
    signal: AbortSignal
  }): Promise<ScriptOutcome>
}

export interface ScriptOutcome {
  result: string
  ops?: StateOp[]
  events?: { topic: string; payload: unknown }[]
}
