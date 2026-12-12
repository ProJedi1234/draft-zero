// lib/generation/engine/modules/resolve.ts — Which installed modules a story
// actually runs. Pure, so the service can check a change before writing it and
// phase 3 can resolve a snapshot without a database.
import type { ModuleManifest } from "./manifest"
import { satisfies } from "./version"

export interface InstalledModule {
  manifest: ModuleManifest
  enabled: boolean
}

export type ModuleIssueKind =
  | "missing_dependency"
  | "disabled_dependency"
  | "version_mismatch"
  | "inactive_dependency"
  | "cycle"
  | "tool_conflict"
  | "invalid_manifest"

export interface ModuleIssue {
  moduleId: string
  kind: ModuleIssueKind
  message: string
}

export interface ModuleResolution {
  /**
   * Active modules, each after every module it depends on. Order is depth
   * first from enabled ids in sorted order, so it is stable for one state.
   */
  active: ModuleManifest[]
  /** One entry per enabled module that could not activate. */
  issues: ModuleIssue[]
}

export function resolveModules(
  installed: readonly InstalledModule[]
): ModuleResolution {
  const byId = new Map(installed.map((m) => [m.manifest.id, m]))
  const state = new Map<string, "active" | "blocked">()
  const stack: string[] = []
  const cyclic = new Set<string>()
  const toolOwners = new Map<string, string>()
  const active: ModuleManifest[] = []
  const issues: ModuleIssue[] = []

  const block = (moduleId: string, kind: ModuleIssueKind, message: string) => {
    state.set(moduleId, "blocked")
    issues.push({ moduleId, kind, message })
  }

  function visit(id: string): void {
    if (state.has(id)) return
    const manifest = byId.get(id)!.manifest
    stack.push(id)
    let problem: [ModuleIssueKind, string] | null = null
    for (const [depId, range] of Object.entries(manifest.dependencies).sort(
      ([a], [b]) => (a < b ? -1 : 1)
    )) {
      const dep = byId.get(depId)
      if (!dep) {
        problem ??= [
          "missing_dependency",
          `${id} needs ${depId} ${range}, which is not installed.`,
        ]
        continue
      }
      if (!satisfies(dep.manifest.version, range)) {
        problem ??= [
          "version_mismatch",
          `${id} needs ${depId} ${range}, but ${dep.manifest.version} is installed.`,
        ]
        continue
      }
      if (!dep.enabled) {
        problem ??= [
          "disabled_dependency",
          `${id} needs ${depId}, which is disabled.`,
        ]
        continue
      }
      const onStack = stack.indexOf(depId)
      if (onStack >= 0) {
        for (const member of stack.slice(onStack)) cyclic.add(member)
        continue
      }
      visit(depId)
      if (state.get(depId) === "blocked")
        problem ??= [
          "inactive_dependency",
          `${id} needs ${depId}, which cannot activate.`,
        ]
    }
    stack.pop()

    if (cyclic.has(id))
      return block(id, "cycle", `${id} is part of a dependency cycle.`)
    if (problem) return block(id, ...problem)
    const clash = manifest.tools.find((tool) => toolOwners.has(tool.name))
    if (clash)
      return block(
        id,
        "tool_conflict",
        `${id} declares tool ${clash.name}, which ${toolOwners.get(clash.name)} already provides.`
      )
    for (const tool of manifest.tools) toolOwners.set(tool.name, id)
    state.set(id, "active")
    active.push(manifest)
  }

  const enabled = installed
    .filter((m) => m.enabled)
    .map((m) => m.manifest.id)
    .sort()
  for (const id of enabled) visit(id)
  return { active, issues }
}
