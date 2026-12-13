// One module becomes one 2C skill. The skill id is the module id, so a bound
// tool's wire name is `<moduleId>__<tool>` and tools from different modules
// never clash. Manifest skills become instructions and references.
import type { ModuleManifest } from "../modules/manifest"
import type { SkillDescriptor, SkillToolContext } from "../skills/catalog"
import type { PlannedTool } from "./prepare"

/** Skill guides are inlined into the loaded instructions up to this size. */
const INLINE_GUIDE_CHARS = 8_000
const MAX_SUMMARY = 200

export type PlannedToolExecutor = (
  planned: PlannedTool,
  args: Record<string, unknown>,
  context: SkillToolContext
) => string | Promise<string>

export function moduleDescriptor(
  manifest: ModuleManifest,
  tools: readonly PlannedTool[],
  execute: PlannedToolExecutor
): SkillDescriptor {
  return {
    id: manifest.id,
    name: manifest.name,
    summary: summarize(manifest.description) || manifest.name,
    tags: manifest.skills.map((skill) => skill.id),
    instructions: () => instructions(manifest),
    references: moduleReferences(manifest),
    tools: tools.map((planned) => ({
      name: planned.tool.name,
      description: planned.tool.description,
      stages: planned.tool.stages,
      parameters: planned.tool.parameters,
      permissions: planned.permissions,
      execute: (args, context) => execute(planned, args, context),
    })),
  }
}

const MAX_REFERENCE_NAME = 32

/**
 * Guides keep their skill ids. Each resource that is not a script entry gets
 * `file-<slug of its path>`, suffixed with `-2`, `-3`… on a clash, in manifest
 * order, so names are stable and valid for the catalog.
 */
export function moduleReferences(manifest: ModuleManifest) {
  const used = new Set<string>()
  const claim = (base: string) => {
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? "" : `-${n}`
      const name =
        base.slice(0, MAX_REFERENCE_NAME - suffix.length).replace(/-+$/, "") +
        suffix
      if (!used.has(name)) {
        used.add(name)
        return name
      }
    }
  }
  const guides = manifest.skills.map((skill) => ({
    name: claim(skill.id),
    title: skill.name,
    load: () => skill.markdown,
  }))
  const entries = new Set(manifest.scripts.map((script) => script.entry))
  const files = manifest.resources
    .filter((resource) => !entries.has(resource.path))
    .map((resource) => {
      const slug = resource.path
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
      return {
        name: claim(slug ? `file-${slug}` : "file"),
        title: resource.path,
        load: () => resource.content,
      }
    })
  return [...guides, ...files]
}

function summarize(description: string): string {
  const line = description.trim().split(/\n/, 1)[0]?.trim() ?? ""
  return line.length <= MAX_SUMMARY
    ? line
    : `${line.slice(0, MAX_SUMMARY - 1).trimEnd()}…`
}

export function includesGuides(manifest: ModuleManifest) {
  return (
    manifest.skills.reduce((n, s) => n + s.markdown.length, 0) <=
    INLINE_GUIDE_CHARS
  )
}

function instructions(manifest: ModuleManifest): string {
  const parts = [`# ${manifest.name}`]
  if (manifest.description.trim()) parts.push(manifest.description.trim())
  if (includesGuides(manifest))
    for (const skill of manifest.skills)
      parts.push(`## ${skill.name}\n\n${skill.markdown.trim()}`)
  else if (manifest.skills.length > 0)
    parts.push(
      "Its guides are long, so read the ones you need as references: " +
        manifest.skills.map((skill) => skill.id).join(", ") +
        "."
    )
  return parts.join("\n\n")
}
