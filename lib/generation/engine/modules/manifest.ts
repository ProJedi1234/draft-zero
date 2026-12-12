// lib/generation/engine/modules/manifest.ts — The story module manifest.
//
// A module is data only. Tools, hooks, and scripts are declarations that later
// phases bind to handlers; nothing in a manifest is ever evaluated here. Every
// object is strict and every list and string is bounded, so a stored manifest
// stays small enough to load on every turn. Isomorphic: no server imports.
import { z } from "zod"

import {
  argumentProblem,
  schemaProblem,
  valueSchemaProblem,
  type ArgumentSchema,
} from "../skills/schema"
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
  stateFields: 16,
  stateSchemaBytes: 4 * 1024,
  /** A tool's `config` and a hook's `arguments`, each. */
  bindingBytes: 2 * 1024,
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
  "events.emit",
] as const

export const HOOK_EVENTS = [
  "turn.start",
  "turn.beforeWrite",
  "turn.afterWrite",
  "turn.finish",
  /** Delivered when another module's tool emits the hook's `topic`. */
  "module.event",
] as const

export const STATE_SCOPES = ["story", "module", "entity"] as const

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
const topic = z
  .string()
  .max(48)
  .regex(
    /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/,
    "A topic is lowercase words joined by dots, hyphens, or underscores."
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

/** Plain JSON, stored exactly as validated, within `bytes`. */
function boundedJson(label: string, bytes: number) {
  return z
    .unknown()
    .refine(isPlainJson, {
      message: `${label} must be plain JSON, nested at most 32 deep.`,
      abort: true,
    })
    .transform((value) => JSON.parse(JSON.stringify(value)) as unknown)
    .refine((value) => byteLength(JSON.stringify(value)) <= bytes, {
      message: `${label} must fit in ${bytes / 1024} KiB.`,
    })
}

const stateField = z.strictObject({
  key: localId,
  scope: z.enum(STATE_SCOPES),
  description: z.string().max(500).default(""),
  // The JSON Schema subset tool parameters use, at any root type.
  schema: boundedJson("A state schema", MODULE_LIMITS.stateSchemaBytes)
    .transform((schema) => schema as ArgumentSchema)
    .superRefine((schema, ctx) => {
      const problem = valueSchemaProblem(schema)
      if (problem)
        ctx.addIssue({ code: "custom", message: `State ${problem}.` })
    }),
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
  /** Fixed settings for a builtin handler, checked by the runtime registry. */
  config: boundedJson("Tool config", MODULE_LIMITS.bindingBytes).optional(),
  /** Offer the tool only while this module-visible state condition holds. */
  when: z
    .strictObject({
      key: localId,
      scope: z.enum(["story", "module"]).default("module"),
      present: z.boolean().optional(),
      equals: boundedJson("A condition value", 512).optional(),
    })
    .optional(),
})

const hook = z.strictObject({
  id: localId,
  event: z.enum(HOOK_EVENTS),
  target: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("script"), script: localId }),
    z.strictObject({ kind: z.literal("tool"), tool: z.string() }),
  ]),
  permissions,
  topic: topic.optional(),
  /** Only deliver `module.event` from this module. */
  from: moduleId.optional(),
  arguments: boundedJson("Hook arguments", MODULE_LIMITS.bindingBytes)
    .refine(
      (value) =>
        typeof value === "object" && value !== null && !Array.isArray(value),
      "Hook arguments must be an object."
    )
    .optional(),
  /** A required hook that fails blocks narration (turn.start, turn.beforeWrite) or the emitting call. */
  required: z.boolean().default(false),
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
    state: z.array(stateField).max(MODULE_LIMITS.stateFields).default([]),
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

    unique(manifest.state, (f) => f.key, "State key", ["state"], issue)
    const moduleKeys = new Set(
      manifest.state.filter((f) => f.scope === "module").map((f) => f.key)
    )
    for (const [i, entry] of manifest.tools.entries())
      if (entry.when?.scope === "module" && !moduleKeys.has(entry.when.key))
        issue(`State key ${entry.when.key} is not declared.`, [
          "tools",
          i,
          "when",
        ])

    unique(manifest.hooks, (h) => h.id, "Hook", ["hooks"], issue)
    for (const [i, entry] of manifest.hooks.entries()) {
      const target = entry.target
      if (target.kind === "script" && !scripts.has(target.script))
        issue(`Script ${target.script} is not declared.`, [
          "hooks",
          i,
          "target",
        ])
      if (target.kind === "tool") {
        const declared = manifest.tools.find((t) => t.name === target.tool)
        if (!declared)
          issue(`Tool ${target.tool} is not declared.`, ["hooks", i, "target"])
        else if (entry.arguments !== undefined) {
          const problem = argumentProblem(
            declared.parameters,
            entry.arguments,
            "hook arguments"
          )
          if (problem)
            issue(`Hook ${entry.id}: ${problem}.`, ["hooks", i, "arguments"])
        }
      }
      if ((entry.event === "module.event") !== (entry.topic !== undefined))
        issue("A module.event hook needs a topic, and only it takes one.", [
          "hooks",
          i,
          "topic",
        ])
      if (entry.from !== undefined && entry.event !== "module.event")
        issue("Only a module.event hook filters by sender.", [
          "hooks",
          i,
          "from",
        ])
      checkPermissions(entry.permissions, ["hooks", i, "permissions"])
    }
  })

export type ModuleManifestInput = z.input<typeof moduleManifest>
export type ModuleManifest = z.output<typeof moduleManifest>
export type ModulePermission = (typeof MODULE_PERMISSIONS)[number]
export type HookEvent = (typeof HOOK_EVENTS)[number]
export type ModuleTool = ModuleManifest["tools"][number]
export type ModuleHook = ModuleManifest["hooks"][number]
export type ModuleStateDeclaration = ModuleManifest["state"][number]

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
