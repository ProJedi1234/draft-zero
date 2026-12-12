// The in-memory half of a state run: ownership, validation, budgets, and
// nested transactions over a fixed live prefix. Pure, so the module runtime
// can test against the same rules `openEngineStateRun` enforces.
import { fail, ok, parseInput, type ServiceResult } from "@/lib/services/result"

import {
  copyStateValue,
  decodeOps,
  encodeOps,
  identifier,
  stateOps,
  type OwnedStateOp,
  type StateAddress,
  type StateField,
  type StateValue,
} from "./ops"

export interface StateCell {
  address: StateAddress
  value: StateValue
}

export interface EngineStateView {
  /** Detached cells visible to the module, including staged writes. */
  read(): StateCell[]
  stage(input: unknown): ServiceResult
}

export interface EngineStateTransaction {
  forModule(moduleId: string): EngineStateView
  /** A child overlay that commits into this one. */
  begin(): EngineStateTransaction
  /** Applies every staged write to the parent at once. Ends the transaction either way. */
  commit(): ServiceResult
}

export const fieldKey = (
  { scope, key }: Pick<StateAddress, "scope" | "key">,
  moduleId: string
) => JSON.stringify([scope, scope === "module" ? moduleId : null, key])

export function hasEntity(
  op: OwnedStateOp,
  entities: ReadonlyMap<string, string>
) {
  const { address } = op.op
  return (
    address.scope !== "entity" ||
    (op.entityIncarnation !== undefined &&
      entities.get(address.entityId) === op.entityIncarnation)
  )
}

export function stateDeclarations(fields: readonly StateField[]) {
  const declarations = new Map<string, StateField>()
  for (const field of fields) {
    identifier.parse(field.moduleId)
    identifier.parse(field.key)
    const key = fieldKey(field, field.moduleId)
    if (declarations.has(key)) throw new Error("Duplicate engine state field.")
    declarations.set(key, { ...field })
  }
  return declarations
}

/**
 * @param base Committed live ops in manuscript order.
 * @param entities Live lore id to incarnation.
 */
export function createStateOverlay({
  fields,
  base,
  entities,
}: {
  fields: readonly StateField[]
  base: readonly OwnedStateOp[]
  entities: ReadonlyMap<string, string>
}) {
  const declarations = stateDeclarations(fields)
  let pending: OwnedStateOp[] = []
  let sealed = false

  const ownerOf = (address: StateAddress, moduleId: string) =>
    declarations.get(fieldKey(address, moduleId))

  function readCells(moduleId: string, staged: readonly OwnedStateOp[]) {
    const cells = new Map<string, StateCell>()
    for (const owned of [...base, ...staged]) {
      const { moduleId: writer, op } = owned
      const { address } = op
      if (address.scope === "module" && writer !== moduleId) continue
      if (ownerOf(address, writer)?.moduleId !== writer) continue
      if (!hasEntity(owned, entities)) continue
      const key = JSON.stringify(address)
      if (op.type === "delete") cells.delete(key)
      else cells.set(key, { address, value: op.value })
    }
    return structuredClone([...cells.values()])
  }

  /** Validates a batch on top of `staged`, returning the full list it would leave. */
  function validate(
    moduleId: string,
    staged: readonly OwnedStateOp[],
    input: unknown
  ): ServiceResult<OwnedStateOp[]> {
    if (sealed) return fail("conflict", "This state run is sealed.")
    const parsed = parseInput(stateOps, input)
    if (!parsed.ok) return parsed
    const next = [...staged]
    for (const op of parsed.data) {
      const { address } = op
      const field = ownerOf(address, moduleId)
      if (field?.moduleId !== moduleId)
        return fail("invalid", "This module does not own the state field.")
      const entityIncarnation =
        address.scope === "entity" ? entities.get(address.entityId) : undefined
      if (address.scope === "entity" && entityIncarnation === undefined)
        return fail("invalid", "The state entity is outside the live lore.")
      let validated = op
      if (op.type === "set") {
        const parsed = field.schema.safeParse(op.value)
        const value = parsed.success ? copyStateValue(parsed.data) : undefined
        if (value === undefined)
          return fail(
            "invalid",
            "The state value does not match its field schema."
          )
        validated = { ...op, value }
      }
      next.push({ moduleId, op: validated, entityIncarnation })
    }
    const json = encodeOps(next)
    if (json === null)
      return fail("invalid", "The run exceeds its state budget.")
    return ok(decodeOps(json))
  }

  function transaction(
    staged: () => readonly OwnedStateOp[],
    apply: (ops: OwnedStateOp[]) => ServiceResult
  ): EngineStateTransaction {
    let local: OwnedStateOp[] = []
    let done = false
    const ended = () => fail("conflict", "This state transaction ended.")
    const all = () => [...staged(), ...local]
    return {
      forModule: (moduleId) => ({
        read: () => readCells(moduleId, all()),
        stage(input) {
          if (done) return ended()
          const result = validate(moduleId, all(), input)
          if (!result.ok) return result
          local = result.data.slice(staged().length)
          return ok(null)
        },
      }),
      begin: () =>
        transaction(all, (ops) => {
          if (done) return ended()
          local = [...local, ...ops]
          return ok(null)
        }),
      commit() {
        if (done) return ended()
        done = true
        return apply(local)
      },
    }
  }

  return {
    forModule(moduleId: string): EngineStateView {
      return {
        read: () => readCells(moduleId, pending),
        stage(input) {
          const result = validate(moduleId, pending, input)
          if (!result.ok) return result
          pending = result.data
          return ok(null)
        },
      }
    },

    /** Opens an overlay whose staged writes apply together on `commit()`, or never. */
    begin(): EngineStateTransaction {
      return transaction(
        () => pending,
        (ops) => {
          if (sealed) return fail("conflict", "This state run is sealed.")
          const json = encodeOps([...pending, ...ops])
          if (json === null)
            return fail("invalid", "The run exceeds its state budget.")
          pending = decodeOps(json)
          return ok(null)
        }
      )
    },

    pending: () => pending,
    seal() {
      sealed = true
    },
  }
}
