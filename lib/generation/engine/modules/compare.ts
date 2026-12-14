// lib/generation/engine/modules/compare.ts — What an update changes in a
// module, part by part, for a writer reviewing it before it is applied.
// Pure: stored state arrives as plain values from the caller.
import { isDeepStrictEqual } from "node:util"

import { argumentProblem, type ArgumentSchema } from "../skills/schema"
import type { ModuleManifest } from "./manifest"

export type ManifestPart =
  | "details"
  | "permission"
  | "dependency"
  | "state"
  | "tool"
  | "hook"
  | "skill"
  | "file"
  | "script"

export interface ManifestChange {
  op: "add" | "remove" | "change"
  part: ManifestPart
  name: string
  /** A short explanation, such as a schema check against stored values. */
  note?: string
  /** Needs the writer's attention: stored values that no longer fit, say. */
  warn?: boolean
  /** A tool or hook whose handler is a script. */
  script?: boolean
}

/** Stored values of one state field, read by the caller before comparing. */
export type StoredValues = (scope: string, key: string) => readonly unknown[]

/**
 * The parts `next` adds, removes or changes relative to `previous`, in
 * manifest order. Pass `previous` as null for an install, which lists every
 * part as added.
 */
export function compareManifests(
  previous: ModuleManifest | null,
  next: ModuleManifest,
  stored: StoredValues = () => []
): ManifestChange[] {
  const changes: ManifestChange[] = []
  if (previous) {
    if (previous.name !== next.name)
      changes.push({
        op: "change",
        part: "details",
        name: "Name",
        note: `${previous.name} → ${next.name}`,
      })
    if (previous.version !== next.version)
      changes.push({
        op: "change",
        part: "details",
        name: "Version",
        note: `${previous.version} → ${next.version}`,
      })
    if (previous.description !== next.description)
      changes.push({ op: "change", part: "details", name: "Description" })
  }

  const before = previous ?? emptyManifest(next)
  const scriptEntries = (m: ModuleManifest) =>
    new Set(m.scripts.map((s) => s.entry))

  for (const name of difference(before.permissions, next.permissions))
    changes.push({ op: "remove", part: "permission", name })
  for (const name of difference(next.permissions, before.permissions))
    changes.push({ op: "add", part: "permission", name })

  keyed(
    changes,
    "dependency",
    Object.entries(before.dependencies),
    Object.entries(next.dependencies),
    ([id]) => id,
    ([, range]) => range,
    (from, to) => `${from[1]} → ${to[1]}`
  )

  keyed(
    changes,
    "state",
    before.state,
    next.state,
    (f) => `${f.scope}:${f.key}`,
    (f) => f,
    (_, to) => fitNote(to, stored),
    (f) => f.key
  )

  const isScript = (handler: { kind: string }) => handler.kind === "script"
  keyed(
    changes,
    "tool",
    before.tools,
    next.tools,
    (t) => t.name,
    (t) => t,
    undefined,
    undefined,
    (t) => isScript(t.handler)
  )
  keyed(
    changes,
    "hook",
    before.hooks,
    next.hooks,
    (h) => h.id,
    (h) => h,
    undefined,
    undefined,
    (h) => isScript(h.target)
  )
  if (previous && hooksReordered(previous, next))
    changes.push({ op: "change", part: "hook", name: "Order" })

  keyed(
    changes,
    "skill",
    before.skills,
    next.skills,
    (s) => s.id,
    (s) => s,
    (from, to) => sizeNote(from.markdown, to.markdown),
    (s) => s.name
  )

  const files = (m: ModuleManifest) =>
    m.resources.filter((r) => !scriptEntries(m).has(r.path))
  keyed(
    changes,
    "file",
    files(before),
    files(next),
    (r) => r.path,
    (r) => r,
    (from, to) => sizeNote(from.content, to.content)
  )

  const scripts = (m: ModuleManifest) =>
    m.scripts.map((s) => ({
      ...s,
      content: m.resources.find((r) => r.path === s.entry)?.content ?? "",
    }))
  keyed(
    changes,
    "script",
    scripts(before),
    scripts(next),
    (s) => s.id,
    (s) => s,
    (from, to) => sizeNote(from.content, to.content),
    (s) => s.entry
  )

  return changes
}

/** Hooks run in manifest order, so moving a kept hook changes behaviour. */
function hooksReordered(previous: ModuleManifest, next: ModuleManifest) {
  const kept = (a: ModuleManifest, b: ModuleManifest) =>
    a.hooks.map((h) => h.id).filter((id) => b.hooks.some((h) => h.id === id))
  return kept(previous, next).join("\n") !== kept(next, previous).join("\n")
}

function emptyManifest(like: ModuleManifest): ModuleManifest {
  return {
    ...like,
    permissions: [],
    dependencies: {},
    resources: [],
    skills: [],
    tools: [],
    hooks: [],
    scripts: [],
    state: [],
  }
}

function difference<T>(a: readonly T[], b: readonly T[]): T[] {
  return a.filter((item) => !b.includes(item))
}

/**
 * Appends removals, then additions and changes in `next` order, for one list
 * of parts keyed by `key` and compared by `compared`.
 */
function keyed<T>(
  changes: ManifestChange[],
  part: ManifestPart,
  previous: readonly T[],
  next: readonly T[],
  key: (item: T) => string,
  compared: (item: T) => unknown,
  describe?: (
    from: T,
    to: T
  ) => Partial<Pick<ManifestChange, "note" | "warn">> | string | undefined,
  label: (item: T) => string = key,
  script?: (item: T) => boolean
) {
  const before = new Map(previous.map((item) => [key(item), item]))
  const after = new Set(next.map(key))
  const flag = (item: T) => (script?.(item) ? { script: true } : {})
  for (const item of previous)
    if (!after.has(key(item)))
      changes.push({ op: "remove", part, name: label(item), ...flag(item) })
  for (const item of next) {
    const old = before.get(key(item))
    if (old === undefined) {
      const extra = part === "state" ? describe?.(item, item) : undefined
      changes.push({
        op: "add",
        part,
        name: label(item),
        ...flag(item),
        ...asNote(extra),
      })
    } else if (!isDeepStrictEqual(compared(old), compared(item)))
      changes.push({
        op: "change",
        part,
        name: label(item),
        ...flag(item),
        ...asNote(describe?.(old, item)),
      })
  }
}

function asNote(
  value: Partial<Pick<ManifestChange, "note" | "warn">> | string | undefined
): Partial<Pick<ManifestChange, "note" | "warn">> {
  if (value === undefined) return {}
  return typeof value === "string" ? { note: value } : value
}

function sizeNote(from: string, to: string): string | undefined {
  const delta = to.length - from.length
  if (delta === 0) return undefined
  return `${delta > 0 ? "+" : "−"}${Math.abs(delta).toLocaleString("en-US")} chars`
}

/** Whether every stored value of a state field fits its new schema. */
function fitNote(
  field: ModuleManifest["state"][number],
  stored: StoredValues
): Pick<ManifestChange, "note" | "warn"> | undefined {
  const values = stored(field.scope, field.key)
  if (values.length === 0) return undefined
  const misfits = values.filter(
    (value) =>
      argumentProblem(field.schema as ArgumentSchema, value, field.key) !== null
  ).length
  if (misfits === 0)
    return {
      note:
        values.length === 1
          ? "The stored value fits."
          : `All ${values.length} stored values fit.`,
    }
  return {
    note:
      values.length === 1
        ? "The stored value does not fit the new schema."
        : `${misfits} of ${values.length} stored values do not fit the new schema.`,
    warn: true,
  }
}
