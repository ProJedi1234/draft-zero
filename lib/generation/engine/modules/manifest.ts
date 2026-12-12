// lib/generation/engine/modules/manifest.ts — The story module manifest.
//
// A module is data only. Tools, hooks, and scripts are declarations that later
// phases bind to handlers; nothing in a manifest is ever evaluated here. Every
// object is strict and every list and string is bounded, so a stored manifest
// stays small enough to load on every turn. Isomorphic: no server imports.
import { z } from "zod"

import { schemaProblem, type ArgumentSchema } from "../skills/schema"
import { isVersionRange, parseVersion } from "./version"

export const MODULE_SCHEMA_VERSION = 1

export const MODULE_LIMITS = {
  dependencies: 16,
  resources: 32,
  resourceBytes: 64 * 1024,
  skills: 16,
  skillBytes: 32 * 1024,
  tools: 16,
  toolParameterBytes: 8 * 1024,
  hooks: 16,
  scripts: 16,
  /** Resource and skill text together. */
  contentBytes: 256 * 1024,
} as const

export const MODULE_PERMISSIONS = [
  "story.read",
  "lore.read",
  "lore.write",
  "world.read",
  "world.write",
  "state.read",
  "state.write",
  "narration.direct",
] as const

export const HOOK_EVENTS = [
  "turn.start",
  "turn.beforeWrite",
  "turn.afterWrite",
  "turn.finish",
] as const

export const RESOURCE_MEDIA_TYPES = [
  "text/markdown",
  "text/plain",
  "application/json",
] as const

/** The engine's own tool, which no module may shadow. */
const RESERVED_TOOL_NAMES = new Set(["story_write"])

// Module and skill ids, tool names, and tool parameters follow the skill
// catalog's rules (../skills), so phase 3 can adapt any installed module.
const KEBAB_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
export const moduleId = z
  .string()
  .max(24, "A module id is at most 24 characters.")
  .regex(
    KEBAB_ID,
    "A module id is lowercase letters and digits in words joined by single hyphens."
  )
const skillId = z
  .string()
  .max(24, "A skill id is at most 24 characters.")
  .regex(
    KEBAB_ID,
    "A skill id is lowercase letters and digits in words joined by single hyphens."
  )
const localId = z
  .string()
  .regex(
    /^[a-z][a-z0-9_-]{0,47}$/,
    "An id is 1-48 lowercase letters, digits, underscores, or hyphens, starting with a letter."
  )
const version = z
  .string()
  .refine(
    (text) => parseVersion(text) != null,
    "Use a MAJOR.MINOR.PATCH version."
  )
const range = z
  .string()
  .refine(isVersionRange, "Use *, 1.2.3, ^1.2.3, ~1.2.3, or >=1.2.3.")
const resourcePath = z
  .string()
  .max(128)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/,
    "A resource path is relative, uses / between parts, and never starts a part with a dot."
  )
const permission = z.enum(MODULE_PERMISSIONS)
const permissions = z
  .array(permission)
  .max(MODULE_PERMISSIONS.length)
  .default([])

const resource = z.strictObject({
  path: resourcePath,
  mediaType: z.enum(RESOURCE_MEDIA_TYPES),
  content: z.string(),
})

const skill = z.strictObject({
  id: skillId,
  name: z.string().trim().min(1).max(60),
  description: z.string().max(500).default(""),
  markdown: z.string().min(1),
})

const toolHandler = z.discriminatedUnion("kind", [
  // Names an implementation the engine ships, bound by the tool registry.
  z.strictObject({
    kind: z.literal("builtin"),
    name: z.string().regex(/^[a-z][a-z0-9_.]{0,63}$/),
  }),
  z.strictObject({ kind: z.literal("script"), script: localId }),
])

const tool = z.strictObject({
  name: z
    .string()
    .max(32, "A tool name is at most 32 characters.")
    .regex(
      /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/,
      "A tool name is lowercase letters and digits in words joined by single underscores."
    )
    .refine(
      (name) => !RESERVED_TOOL_NAMES.has(name),
      "That tool name is reserved."
    ),
  description: z.string().trim().min(1).max(1000),
  stages: z
    .array(z.enum(["input", "output"]))
    .min(1)
    .max(2),
  // Checked before zod reshapes the value, so it reads back exactly as written.
  parameters: z
    .unknown()
    .refine(isPlainJson, {
      message: "Tool parameters must be plain JSON, nested at most 32 deep.",
      abort: true,
    })
    // Check the form that is stored, so validation and storage agree.
    .transform((schema) => JSON.parse(JSON.stringify(schema)) as ArgumentSchema)
    .superRefine((schema, ctx) => {
      const problem = schemaProblem(schema)
      if (problem) ctx.addIssue({ code: "custom", message: `Tool ${problem}.` })
      else if (
        byteLength(JSON.stringify(schema)) > MODULE_LIMITS.toolParameterBytes
      )
        ctx.addIssue({
          code: "custom",
          message: "Tool parameters must fit in 8 KiB.",
        })
    }),
  permissions,
  handler: toolHandler,
})

const hook = z.strictObject({
  id: localId,
  event: z.enum(HOOK_EVENTS),
  target: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("script"), script: localId }),
    z.strictObject({ kind: z.literal("tool"), tool: z.string() }),
  ]),
  permissions,
})

const script = z.strictObject({
  id: localId,
  runtime: z.literal("javascript"),
  entry: resourcePath,
  permissions,
})

export const moduleManifest = z
  .strictObject({
    schemaVersion: z.literal(MODULE_SCHEMA_VERSION),
    id: moduleId,
    version,
    name: z.string().trim().min(1).max(60),
    description: z.string().max(1000).default(""),
    dependencies: z
      .record(moduleId, range)
      .default({})
      .refine(
        (deps) => Object.keys(deps).length <= MODULE_LIMITS.dependencies,
        "A module may name at most 16 dependencies."
      ),
    permissions,
    resources: z.array(resource).max(MODULE_LIMITS.resources).default([]),
    skills: z.array(skill).max(MODULE_LIMITS.skills).default([]),
    tools: z.array(tool).max(MODULE_LIMITS.tools).default([]),
    hooks: z.array(hook).max(MODULE_LIMITS.hooks).default([]),
    scripts: z.array(script).max(MODULE_LIMITS.scripts).default([]),
  })
  .superRefine((manifest, ctx) => {
    const issue = (message: string, path: (string | number)[]) =>
      ctx.addIssue({ code: "custom", message, path })

    if (Object.hasOwn(manifest.dependencies, manifest.id))
      issue("A module cannot depend on itself.", ["dependencies", manifest.id])

    const granted = new Set(manifest.permissions)
    const checkPermissions = (
      list: readonly string[],
      path: (string | number)[]
    ) => {
      for (const [i, name] of list.entries())
        if (!granted.has(name as (typeof MODULE_PERMISSIONS)[number]))
          issue(`Permission ${name} is not declared by the module.`, [
            ...path,
            i,
          ])
    }

    const resources = new Map<string, (typeof manifest.resources)[number]>()
    let contentBytes = 0
    for (const [i, entry] of manifest.resources.entries()) {
      if (resources.has(entry.path))
        issue(`Resource ${entry.path} is listed twice.`, [
          "resources",
          i,
          "path",
        ])
      resources.set(entry.path, entry)
      const bytes = byteLength(entry.content)
      contentBytes += bytes
      if (bytes > MODULE_LIMITS.resourceBytes)
        issue("A resource must fit in 64 KiB.", ["resources", i, "content"])
      if (entry.mediaType === "application/json" && !isJson(entry.content))
        issue("A JSON resource must parse.", ["resources", i, "content"])
    }

    unique(manifest.skills, (s) => s.id, "Skill", ["skills"], issue)
    for (const [i, entry] of manifest.skills.entries()) {
      const bytes = byteLength(entry.markdown)
      contentBytes += bytes
      if (bytes > MODULE_LIMITS.skillBytes)
        issue("A skill must fit in 32 KiB.", ["skills", i, "markdown"])
    }
    if (contentBytes > MODULE_LIMITS.contentBytes)
      issue("Resources and skills together must fit in 256 KiB.", ["resources"])

    unique(manifest.scripts, (s) => s.id, "Script", ["scripts"], issue)
    const scripts = new Set(manifest.scripts.map((s) => s.id))
    for (const [i, entry] of manifest.scripts.entries()) {
      if (!resources.has(entry.entry))
        issue(`Script entry ${entry.entry} is not a resource.`, [
          "scripts",
          i,
          "entry",
        ])
      checkPermissions(entry.permissions, ["scripts", i, "permissions"])
    }

    unique(manifest.tools, (t) => t.name, "Tool", ["tools"], issue)
    const tools = new Set(manifest.tools.map((t) => t.name))
    for (const [i, entry] of manifest.tools.entries()) {
      if (new Set(entry.stages).size !== entry.stages.length)
        issue("A tool lists a stage twice.", ["tools", i, "stages"])
      if (entry.handler.kind === "script" && !scripts.has(entry.handler.script))
        issue(`Script ${entry.handler.script} is not declared.`, [
          "tools",
          i,
          "handler",
        ])
      checkPermissions(entry.permissions, ["tools", i, "permissions"])
    }

    unique(manifest.hooks, (h) => h.id, "Hook", ["hooks"], issue)
    for (const [i, entry] of manifest.hooks.entries()) {
      const target = entry.target
      if (target.kind === "script" && !scripts.has(target.script))
        issue(`Script ${target.script} is not declared.`, [
          "hooks",
          i,
          "target",
        ])
      if (target.kind === "tool" && !tools.has(target.tool))
        issue(`Tool ${target.tool} is not declared.`, ["hooks", i, "target"])
      checkPermissions(entry.permissions, ["hooks", i, "permissions"])
    }
  })

export type ModuleManifestInput = z.input<typeof moduleManifest>
export type ModuleManifest = z.output<typeof moduleManifest>
export type ModulePermission = (typeof MODULE_PERMISSIONS)[number]

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

const MAX_JSON_DEPTH = 32

/** Iterative, so deep or circular input fails the check instead of throwing. */
function isPlainJson(root: unknown): boolean {
  const stack: [unknown, number][] = [[root, 0]]
  while (stack.length > 0) {
    const [value, depth] = stack.pop()!
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean"
    )
      continue
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return false
      continue
    }
    if (typeof value !== "object" || depth >= MAX_JSON_DEPTH) return false
    const proto = Object.getPrototypeOf(value)
    if (proto === Array.prototype) {
      const list = value as unknown[]
      for (let i = 0; i < list.length; i++) stack.push([list[i], depth + 1])
      continue
    }
    if (proto !== Object.prototype) return false
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string" || key === "__proto__") return false
      stack.push([(value as Record<string, unknown>)[key], depth + 1])
    }
  }
  return true
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

function unique<T>(
  list: readonly T[],
  key: (item: T) => string,
  label: string,
  path: string[],
  issue: (message: string, path: (string | number)[]) => void
) {
  const seen = new Set<string>()
  for (const [i, item] of list.entries()) {
    const name = key(item)
    if (seen.has(name))
      issue(`${label} ${name} is declared twice.`, [...path, i])
    seen.add(name)
  }
}
