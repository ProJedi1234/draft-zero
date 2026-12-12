// Adapts a resolved module set into what one run needs: state fields for the
// state run, a bound plan of tools and hooks, and the issues that explain
// anything left out. Pure and deterministic for a given resolution.
//
// Permissions only ever narrow. A tool's ceiling is what it declares (and, for
// a script, what the script also declares). A hook's ceiling is its own list
// intersected with its target's and the run's grants. A handler needs every
// permission its builtin names, plus `state.read` when its offer reads state.
import { z } from "zod"

import type {
  HookEvent,
  ModuleHook,
  ModuleManifest,
  ModulePermission,
  ModuleTool,
} from "../modules/manifest"
import type { ModuleResolution } from "../modules/resolve"
import { createSkillCatalog, SkillCatalogError } from "../skills/catalog"
import { argumentProblem } from "../skills/schema"
import type { StateField, StateValue } from "../state/ops"
import type { EngineStage } from "../turn"
import {
  DEFAULT_BUILTINS,
  type BuiltinDefinition,
  type BuiltinRegistry,
} from "./builtins"
import { moduleDescriptor } from "./descriptor"
import {
  DEFAULT_MODULE_GRANTS,
  type RuntimeIssue,
  type ScriptHost,
} from "./types"

/** The stage a lifecycle hook's tool runs in. Events take their emitter's stage. */
export const HOOK_STAGES: Record<
  Exclude<HookEvent, "module.event">,
  EngineStage
> = {
  "turn.start": "input",
  "turn.beforeWrite": "input",
  "turn.afterWrite": "output",
  "turn.finish": "output",
}

export interface PlannedTool {
  moduleId: string
  tool: ModuleTool
  /** Null for a script handler. */
  builtin: BuiltinDefinition | null
  config: unknown
  /** The most this tool may exercise, before grants. */
  permissions: readonly ModulePermission[]
  /** What one run of the handler and its offer check require. */
  needs: readonly ModulePermission[]
}

export interface PlannedHook {
  moduleId: string
  hook: ModuleHook
  target:
    { kind: "tool"; tool: PlannedTool } | { kind: "script"; script: string }
  /** Hook, target, and grants intersected. */
  permissions: readonly ModulePermission[]
  /** The hook declares and is granted `narration.direct`. */
  directs: boolean
}

export interface ModulePlan {
  manifest: ModuleManifest
  tools: PlannedTool[]
  hooks: PlannedHook[]
}

export interface ModuleRuntimePlan {
  modules: readonly ModulePlan[]
  stateFields: readonly StateField[]
  issues: readonly RuntimeIssue[]
  grants: ReadonlySet<ModulePermission>
  scripts?: ScriptHost
}

export interface PrepareModuleRuntimeInput {
  /** From `resolveStoryModules`, read once at run start. */
  resolution: ModuleResolution
  /** Server-authorized permissions for this run. */
  grants?: readonly ModulePermission[]
  registry?: BuiltinRegistry
  /** Absent in production, so script tools and hooks stay unbound. */
  scripts?: ScriptHost
}

export function planModuleRuntime({
  resolution,
  grants = DEFAULT_MODULE_GRANTS,
  registry = DEFAULT_BUILTINS,
  scripts,
}: PrepareModuleRuntimeInput): ModuleRuntimePlan {
  const granted = new Set(grants)
  const issues: RuntimeIssue[] = [...resolution.issues]
  const blocked = new Set<string>()
  const modules: ModulePlan[] = []

  for (const manifest of resolution.active) {
    const moduleId = manifest.id
    const report = (
      kind: RuntimeIssue["kind"],
      message: string,
      part?: RuntimeIssue["part"]
    ) => issues.push({ moduleId, kind, message, ...(part ? { part } : {}) })

    const blockedDep = Object.keys(manifest.dependencies)
      .sort()
      .find((dep) => blocked.has(dep))
    if (blockedDep) {
      blocked.add(moduleId)
      report(
        "inactive_dependency",
        `${moduleId} needs ${blockedDep}, which cannot activate.`
      )
      continue
    }

    const tools: PlannedTool[] = []
    for (const tool of manifest.tools) {
      const planned = planTool(manifest, tool, registry, scripts)
      if ("issue" in planned)
        report(planned.issue[0], planned.issue[1], { tool: tool.name })
      else tools.push(planned)
    }

    const hooks: PlannedHook[] = []
    let requiredProblem: string | null = null
    for (const hook of manifest.hooks) {
      const planned = planHook(manifest, hook, tools, granted, scripts)
      if ("issue" in planned) {
        report(planned.issue[0], planned.issue[1], { hook: hook.id })
        if (hook.required) requiredProblem ??= planned.issue[1]
      } else hooks.push(planned)
    }
    if (requiredProblem) {
      blocked.add(moduleId)
      report(
        "required_hook_unbound",
        `${moduleId} cannot run without a required hook: ${requiredProblem}`
      )
      continue
    }

    try {
      createSkillCatalog([moduleDescriptor(manifest, tools, () => "")])
    } catch (error) {
      if (!(error instanceof SkillCatalogError)) throw error
      blocked.add(moduleId)
      report("invalid_skill", error.message)
      continue
    }
    modules.push({ manifest, tools, hooks })
  }

  const stateFields = modules.flatMap(({ manifest }) =>
    manifest.state.map((field): StateField => ({
      scope: field.scope,
      key: field.key,
      moduleId: manifest.id,
      schema: z.custom<StateValue>(
        (value) => argumentProblem(field.schema, value, "value") === null
      ),
    }))
  )

  return { modules, stateFields, issues, grants: granted, scripts }
}

type Planned<T> = T | { issue: [RuntimeIssue["kind"], string] }

const intersect = (
  a: readonly ModulePermission[],
  b: readonly ModulePermission[]
) => a.filter((permission) => b.includes(permission))

function planTool(
  manifest: ModuleManifest,
  tool: ModuleTool,
  registry: BuiltinRegistry,
  scripts: ScriptHost | undefined
): Planned<PlannedTool> {
  const reads: ModulePermission[] = tool.when ? ["state.read"] : []
  if (tool.handler.kind === "script") {
    if (!scripts)
      return {
        issue: [
          "script_unavailable",
          `Tool ${tool.name} runs script ${tool.handler.script}, and this server runs no module scripts.`,
        ],
      }
    const scriptId = tool.handler.script
    const script = manifest.scripts.find((s) => s.id === scriptId)!
    const permissions = intersect(tool.permissions, script.permissions)
    const missing = reads.filter((p) => !permissions.includes(p))
    if (missing.length > 0)
      return {
        issue: [
          "missing_permission",
          `Tool ${tool.name} and its script must list ${missing.join(", ")} to check its condition.`,
        ],
      }
    return {
      moduleId: manifest.id,
      tool,
      builtin: null,
      config: tool.config,
      permissions,
      needs: reads,
    }
  }
  const builtin = registry.get(tool.handler.name)
  if (!builtin)
    return {
      issue: [
        "unknown_builtin",
        `Tool ${tool.name} names builtin ${tool.handler.name}, which this server does not provide.`,
      ],
    }
  const parsed = builtin.config.safeParse(tool.config)
  if (!parsed.success)
    return {
      issue: [
        "invalid_config",
        `Tool ${tool.name}: ${parsed.error.issues[0]?.message ?? "invalid config"}.`,
      ],
    }
  const problem = builtin.check?.(parsed.data, manifest)
  if (problem)
    return { issue: ["invalid_config", `Tool ${tool.name}: ${problem}.`] }
  const needs = [...new Set([...builtin.permissions, ...reads])]
  const missing = needs.filter((p) => !tool.permissions.includes(p))
  if (missing.length > 0)
    return {
      issue: [
        "missing_permission",
        `Tool ${tool.name} must list ${missing.join(", ")} to use ${builtin.name}${tool.when ? " with a condition" : ""}.`,
      ],
    }
  return {
    moduleId: manifest.id,
    tool,
    builtin,
    config: parsed.data,
    permissions: tool.permissions,
    needs,
  }
}

function planHook(
  manifest: ModuleManifest,
  hook: ModuleHook,
  tools: readonly PlannedTool[],
  granted: ReadonlySet<ModulePermission>,
  scripts: ScriptHost | undefined
): Planned<PlannedHook> {
  const grantedList = [...granted]
  const directs =
    hook.permissions.includes("narration.direct") &&
    granted.has("narration.direct")
  if (hook.target.kind === "script") {
    if (!scripts)
      return {
        issue: [
          "script_unavailable",
          `Hook ${hook.id} runs script ${hook.target.script}, and this server runs no module scripts.`,
        ],
      }
    const scriptId = hook.target.script
    const script = manifest.scripts.find((s) => s.id === scriptId)!
    return {
      moduleId: manifest.id,
      hook,
      target: { kind: "script", script: scriptId },
      permissions: intersect(
        intersect(hook.permissions, script.permissions),
        grantedList
      ),
      directs,
    }
  }

  const name = hook.target.tool
  const tool = tools.find((planned) => planned.tool.name === name)
  if (!tool)
    return {
      issue: [
        "unbound_target",
        `Hook ${hook.id} targets tool ${name}, which is not bound.`,
      ],
    }
  if (hook.arguments === undefined) {
    const problem = argumentProblem(tool.tool.parameters, {}, "hook arguments")
    if (problem)
      return { issue: ["invalid_config", `Hook ${hook.id}: ${problem}.`] }
  }
  if (hook.event !== "module.event") {
    const stage = HOOK_STAGES[hook.event]
    if (!tool.tool.stages.includes(stage))
      return {
        issue: [
          "stage_mismatch",
          `Hook ${hook.id} runs ${name} in the ${stage} stage, which the tool does not declare.`,
        ],
      }
  }
  const missing = tool.needs.filter((p) => !hook.permissions.includes(p))
  if (missing.length > 0)
    return {
      issue: [
        "missing_permission",
        `Hook ${hook.id} must list ${missing.join(", ")} to run ${name}.`,
      ],
    }
  const denied = tool.needs.filter((p) => !granted.has(p))
  if (denied.length > 0)
    return {
      issue: [
        "not_granted",
        `Hook ${hook.id} needs ${denied.join(", ")}, which this run does not grant.`,
      ],
    }
  return {
    moduleId: manifest.id,
    hook,
    target: { kind: "tool", tool },
    permissions: intersect(
      intersect(hook.permissions, tool.permissions),
      grantedList
    ),
    directs,
  }
}
