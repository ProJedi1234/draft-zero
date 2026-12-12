import { z } from "zod"

export type StateValue =
  | null
  | boolean
  | number
  | string
  | StateValue[]
  | { [key: string]: StateValue }

export const identifier = z.string().min(1).max(128)
const key = { key: identifier }
const address = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("story"), ...key }),
  z.strictObject({ scope: z.literal("module"), ...key }),
  z.strictObject({ scope: z.literal("entity"), entityId: identifier, ...key }),
])

const MAX_RUN_BYTES = 32 * 1024
const MAX_OPS = 64

export function copyStateValue(
  value: unknown,
  depth = 0,
  budget = { remaining: MAX_RUN_BYTES }
): StateValue | undefined {
  if (depth > 12 || --budget.remaining < 0) return
  if (value === null || typeof value === "boolean") return value
  if (typeof value === "number")
    return Number.isFinite(value) ? value : undefined
  if (typeof value === "string") {
    budget.remaining -= value.length
    return budget.remaining >= 0 ? value : undefined
  }
  if (Array.isArray(value)) {
    const items: StateValue[] = []
    for (let index = 0; index < value.length; index++) {
      const item = Object.getOwnPropertyDescriptor(value, index)
      const copy = copyStateValue(item?.value, depth + 1, budget)
      if (copy === undefined) return
      items.push(copy)
    }
    return items
  }
  if (typeof value !== "object") return
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return
  const entries: [string, StateValue][] = []
  for (const key of Object.keys(value)) {
    budget.remaining -= key.length
    const item = Object.getOwnPropertyDescriptor(value, key)
    const copy = copyStateValue(item?.value, depth + 1, budget)
    if (copy === undefined) return
    entries.push([key, copy])
  }
  return Object.fromEntries(entries)
}

const jsonValue = z.unknown().transform((value, ctx) => {
  const copy = copyStateValue(value)
  if (copy !== undefined) return copy
  ctx.addIssue({
    code: "custom",
    message: "State values must be bounded JSON.",
  })
  return z.NEVER
})

const op = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("set"),
    address,
    value: jsonValue,
  }),
  z.strictObject({ type: z.literal("delete"), address }),
])

export const stateOps = op.array().min(1).max(MAX_OPS)
const ownedOps = z
  .strictObject({
    moduleId: identifier,
    op,
    entityIncarnation: z.uuid().optional(),
  })
  .array()
  .max(MAX_OPS + 1) // The server may append one private atmosphere check.

export type StateOp = z.output<typeof op>
export type StateAddress = StateOp["address"]
export type OwnedStateOp = z.output<typeof ownedOps>[number]

export interface StateField {
  scope: StateAddress["scope"]
  key: string
  moduleId: string
  schema: z.ZodType<StateValue>
}

export function encodeOps(ops: OwnedStateOp[]): string | null {
  if (ops.length > MAX_OPS) return null
  const json = JSON.stringify(ops)
  return Buffer.byteLength(json) <= MAX_RUN_BYTES ? json : null
}

export function decodeOps(json: string): OwnedStateOp[] {
  return ownedOps.parse(JSON.parse(json))
}
