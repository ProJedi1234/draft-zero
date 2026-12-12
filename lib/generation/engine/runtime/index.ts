import type { StateField } from "../state/ops"
import {
  planModuleRuntime,
  type ModuleRuntimePlan,
  type PrepareModuleRuntimeInput,
} from "./prepare"
import {
  openModuleRuntime,
  type ModuleRuntime,
  type OpenModuleRuntimeInput,
} from "./runtime"
import type { RuntimeIssue } from "./types"

export interface PreparedModules {
  /** Module ids that will run, dependencies first. */
  readonly modules: readonly string[]
  /** Pass to `openEngineStateRun({ fields })`. */
  readonly stateFields: readonly StateField[]
  /** Resolution issues plus every module, tool, or hook the runtime left out. */
  readonly issues: readonly RuntimeIssue[]
  readonly plan: ModuleRuntimePlan
  /** Binds the plan to one open state run. Call once per run. */
  open(input: OpenModuleRuntimeInput): ModuleRuntime
}

/** Adapts a resolution once per run, before the state run opens. Pure. */
export function prepareModuleRuntime(
  input: PrepareModuleRuntimeInput
): PreparedModules {
  const plan = planModuleRuntime(input)
  return {
    modules: plan.modules.map((m) => m.manifest.id),
    stateFields: plan.stateFields,
    issues: plan.issues,
    plan,
    open: (options) => openModuleRuntime(plan, options),
  }
}

export {
  BuiltinRefusal,
  createBuiltinRegistry,
  DEFAULT_BUILTINS,
  type BuiltinContext,
  type BuiltinDefinition,
  type BuiltinRegistry,
} from "./builtins"
export type { PrepareModuleRuntimeInput } from "./prepare"
export type {
  FinishStatus,
  ModuleRuntime,
  ModuleStateHandle,
  OpenModuleRuntimeInput,
} from "./runtime"
export {
  DEFAULT_MODULE_GRANTS,
  DEFAULT_MODULE_RUNTIME_LIMITS,
  type ModuleRuntimeLimits,
  type RuntimeDiagnostic,
  type RuntimeIssue,
  type RuntimeIssueKind,
  type ScriptHost,
  type ScriptOutcome,
} from "./types"
