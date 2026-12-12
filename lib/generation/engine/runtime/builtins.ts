// The handlers a module tool may name with `{ kind: "builtin" }`. The server
// ships this registry; a manifest only picks an entry and fixes its config,
// so every behaviour a module gets is code the server reviewed.
import { z } from "zod"

import type {
  HookEvent,
  ModuleManifest,
  ModulePermission,
} from "../modules/manifest"
import type { StateAddress } from "../state/ops"
import type { EngineStateView, StateCell } from "../state/overlay"
import type { EngineStage } from "../turn"

/** A declined operation. The call's staged effects are discarded and the agent sees the message. */
export class BuiltinRefusal extends Error {}

/** A refusal because the handler ran out of time. */
export class ToolTimeout extends BuiltinRefusal {}

export interface BuiltinContext<C> {
  moduleId: string
  manifest: ModuleManifest
  config: C
  /** Validated against the tool's `parameters`. */
  args: Record<string, unknown>
  /** The module's view inside this call's transaction. */
  state: EngineStateView
  /** Queues an event for other modules. Delivered only if the call succeeds. */
  emit(topic: string, payload: unknown): void
  /** Deterministic for the run, module, and call. */
  random(): number
  /** A hook runs in its event's stage; an event subscriber in its emitter's. */
  stage: EngineStage
  /** Set when a hook, not the agent, made the call. */
  hook?: string
  event?: { name: HookEvent; topic?: string; from?: string; payload?: unknown }
  passage?: string
  signal: AbortSignal
}

export interface BuiltinDefinition<C = unknown> {
  name: string
  description: string
  /** The tool (and any hook targeting it) must list and be granted each one. */
  permissions: readonly ModulePermission[]
  /** Parses the tool's `config` when the runtime is prepared. */
  config: z.ZodType<C>
  /** A problem with this config for this module, checked once at prepare time. */
  check?(config: C, manifest: ModuleManifest): string | null
  /** Whether the tool is offered and may run. Reads state, so it needs `state.read`. */
  available?(context: { config: C; state: EngineStateView }): boolean
  execute(context: BuiltinContext<C>): string | Promise<string>
}

export type BuiltinRegistry = ReadonlyMap<string, BuiltinDefinition>

export function createBuiltinRegistry(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each entry checks its own config type
  definitions: readonly BuiltinDefinition<any>[]
): BuiltinRegistry {
  const registry = new Map<string, BuiltinDefinition>()
  for (const definition of definitions) {
    if (!/^[a-z][a-z0-9_.]{0,63}$/.test(definition.name))
      throw new Error(`Builtin ${definition.name} has an invalid name.`)
    if (registry.has(definition.name))
      throw new Error(`Builtin ${definition.name} is registered twice.`)
    if (definition.available && !definition.permissions.includes("state.read"))
      throw new Error(
        `Builtin ${definition.name} reads state in available() without state.read.`
      )
    registry.set(definition.name, Object.freeze({ ...definition }))
  }
  return registry
}

const keyConfig = z.strictObject({ key: z.string().min(1).max(48) })

function declared(manifest: ModuleManifest, key: string) {
  return manifest.state.find((field) => field.key === key)
}

function checkOwnKey(config: { key: string }, manifest: ModuleManifest) {
  return declared(manifest, config.key)
    ? null
    : `state key ${config.key} is not declared by the module`
}

function addressFor(
  manifest: ModuleManifest,
  key: string,
  args: Record<string, unknown>
): StateAddress {
  const field = declared(manifest, key)!
  if (field.scope !== "entity") return { scope: field.scope, key }
  if (typeof args.entityId !== "string" || !args.entityId)
    throw new BuiltinRefusal(`${key} needs an entityId.`)
  return { scope: "entity", key, entityId: args.entityId }
}

function current(state: EngineStateView, address: StateAddress) {
  const target = JSON.stringify(address)
  return state.read().find((cell) => JSON.stringify(cell.address) === target)
}

function stage(state: EngineStateView, ops: unknown) {
  const result = state.stage(ops)
  if (!result.ok) throw new BuiltinRefusal(result.error)
}

function describeCell({ address, value }: StateCell) {
  return { ...address, value }
}

const stateRead: BuiltinDefinition<{ keys?: string[] } | undefined> = {
  name: "state.read",
  description: "Returns the state cells this module can see.",
  permissions: ["state.read"],
  config: z
    .strictObject({ keys: z.array(z.string().max(48)).max(16).optional() })
    .optional(),
  execute({ state, config }) {
    const keys = config?.keys && new Set(config.keys)
    const cells = state
      .read()
      .filter((cell) => !keys || keys.has(cell.address.key))
    return JSON.stringify({ cells: cells.map(describeCell) })
  },
}

const stateSet: BuiltinDefinition<{ key: string }> = {
  name: "state.set",
  description: "Sets one declared state key to the `value` argument.",
  permissions: ["state.write"],
  config: keyConfig,
  check: checkOwnKey,
  execute({ manifest, config, args, state }) {
    if (!Object.hasOwn(args, "value"))
      throw new BuiltinRefusal("Supply a value.")
    const address = addressFor(manifest, config.key, args)
    stage(state, [{ type: "set", address, value: args.value }])
    return JSON.stringify({ set: { ...address, value: args.value } })
  },
}

const stateDelete: BuiltinDefinition<{ key: string }> = {
  name: "state.delete",
  description: "Removes one declared state key.",
  // `available` reads state, so offering the tool needs read access too.
  permissions: ["state.read", "state.write"],
  config: keyConfig,
  check: checkOwnKey,
  available: ({ config, state }) =>
    state.read().some((cell) => cell.address.key === config.key),
  execute({ manifest, config, args, state }) {
    const address = addressFor(manifest, config.key, args)
    stage(state, [{ type: "delete", address }])
    return JSON.stringify({ deleted: address })
  },
}

const adjustConfig = z
  .strictObject({
    key: z.string().min(1).max(48),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
  })
  .refine(
    ({ min, max }) => min === undefined || max === undefined || min <= max,
    "min must not exceed max."
  )

const stateAdjust: BuiltinDefinition<z.output<typeof adjustConfig>> = {
  name: "state.adjust",
  description:
    "Adds the `by` argument to a numeric state key, clamped to the config's min and max.",
  permissions: ["state.read", "state.write"],
  config: adjustConfig,
  check(config, manifest) {
    const field = declared(manifest, config.key)
    if (!field) return `state key ${config.key} is not declared by the module`
    const type = (field.schema as { type?: unknown }).type
    return type === "number" || type === "integer"
      ? null
      : `state key ${config.key} is not numeric`
  },
  execute({ manifest, config, args, state }) {
    const by = args.by
    if (typeof by !== "number" || !Number.isFinite(by))
      throw new BuiltinRefusal("Supply a numeric by.")
    const address = addressFor(manifest, config.key, args)
    const before = current(state, address)?.value
    const base = typeof before === "number" ? before : 0
    const value = Math.min(
      config.max ?? Infinity,
      Math.max(config.min ?? -Infinity, base + by)
    )
    stage(state, [{ type: "set", address, value }])
    return JSON.stringify({ key: config.key, before: base, after: value })
  },
}

const eventsEmit: BuiltinDefinition<{ topic: string }> = {
  name: "events.emit",
  description:
    "Sends the call's arguments to other modules subscribed to the config's topic.",
  permissions: ["events.emit"],
  config: z.strictObject({
    topic: z
      .string()
      .max(48)
      .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/),
  }),
  execute({ config, args, emit }) {
    emit(config.topic, args)
    return JSON.stringify({ emitted: config.topic })
  },
}

const resourceRead: BuiltinDefinition<{ path: string }> = {
  name: "resource.read",
  description: "Returns one of the module's own resources.",
  permissions: [],
  config: z.strictObject({ path: z.string().max(128) }),
  check: (config, manifest) =>
    manifest.resources.some((resource) => resource.path === config.path)
      ? null
      : `resource ${config.path} is not in the module`,
  execute: ({ config, manifest }) =>
    manifest.resources.find((resource) => resource.path === config.path)!
      .content,
}

const diceConfig = z
  .strictObject({
    sides: z.number().int().min(2).max(1000).default(20),
    count: z.number().int().min(1).max(20).default(1),
  })
  .default({ sides: 20, count: 1 })

const diceRoll: BuiltinDefinition<z.output<typeof diceConfig>> = {
  name: "dice.roll",
  description:
    "Rolls dice. Optional `sides` and `count` arguments override the config within its bounds.",
  permissions: [],
  config: diceConfig,
  execute({ config, args, random }) {
    const pick = (value: unknown, fallback: number, max: number) =>
      typeof value === "number" && Number.isInteger(value)
        ? Math.min(max, Math.max(1, value))
        : fallback
    const sides = Math.max(2, pick(args.sides, config.sides, 1000))
    const count = pick(args.count, config.count, 20)
    const rolls = Array.from(
      { length: count },
      () => 1 + Math.floor(random() * sides)
    )
    return JSON.stringify({
      sides,
      rolls,
      total: rolls.reduce((a, b) => a + b, 0),
    })
  },
}

export const DEFAULT_BUILTINS: BuiltinRegistry = createBuiltinRegistry([
  stateRead,
  stateSet,
  stateDelete,
  stateAdjust,
  eventsEmit,
  resourceRead,
  diceRoll,
])
