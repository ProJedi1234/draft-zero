// Pure helpers behind the module authoring tools: complete manifest errors,
// bounded state cells, and the ledger rounds that belong to one take.
import { isDeepStrictEqual } from "node:util"

import type { OwnedStateOp, StateAddress, StateField } from "../state/ops"
import {
  fieldKey,
  hasEntity,
  stateDeclarations,
  type StateCell,
} from "../state/overlay"
import { moduleManifest, type ModuleManifest } from "./manifest"

const MAX_PROBLEMS = 12
/** JSON characters a state value may use before it is shown as a preview. */
export const MAX_VALUE_CHARS = 2_000

export type ManifestCheck =
  { ok: true; manifest: ModuleManifest } | { ok: false; problems: string[] }

/** Every schema problem with its path, unlike the service's first-issue error. */
export function checkManifest(raw: unknown): ManifestCheck {
  const parsed = moduleManifest.safeParse(raw)
  if (parsed.success) return { ok: true, manifest: parsed.data }
  const problems = parsed.error.issues.map((issue) => {
    const path = issue.path
      .map((part) =>
        typeof part === "number" ? `[${part}]` : `.${String(part)}`
      )
      .join("")
      .replace(/^\./, "")
    return clipText(path ? `${path}: ${issue.message}` : issue.message)
  })
  const extra = problems.length - MAX_PROBLEMS
  return {
    ok: false,
    problems: [
      ...problems.slice(0, MAX_PROBLEMS),
      ...(extra > 0 ? [`…and ${extra} more`] : []),
    ],
  }
}

export interface InspectedCell {
  /** The module that declares the field. */
  owner: string
  address: StateAddress
  value?: unknown
  /** Set by {@link boundCell} instead of `value` when its JSON passes {@link MAX_VALUE_CHARS}. */
  preview?: string
}

/**
 * One entry per address across the modules' views, with full values. Story
 * and entity cells are visible to every module, so they appear once under
 * their declarer.
 */
export function collectCells(
  views: readonly { moduleId: string; cells: readonly StateCell[] }[],
  fields: readonly StateField[]
): InspectedCell[] {
  const declarer = new Map(
    fields
      .filter((f) => f.scope !== "module")
      .map((f) => [`${f.scope}:${f.key}`, f.moduleId])
  )
  const seen = new Map<string, InspectedCell>()
  for (const { moduleId, cells } of views)
    for (const { address, value } of cells) {
      const owner =
        address.scope === "module"
          ? moduleId
          : (declarer.get(`${address.scope}:${address.key}`) ?? moduleId)
      const id = JSON.stringify([owner, address])
      if (!seen.has(id)) seen.set(id, { owner, address, value })
    }
  return [...seen.values()].sort((a, b) =>
    JSON.stringify([a.owner, a.address]) < JSON.stringify([b.owner, b.address])
      ? -1
      : 1
  )
}

export interface CellChange {
  owner: string
  address: StateAddress
  before?: InspectedCell
  after?: InspectedCell
}

/** Compares full values, so pass cells before {@link boundCell}. */
export function diffCells(
  before: readonly InspectedCell[],
  after: readonly InspectedCell[]
): CellChange[] {
  const id = (c: InspectedCell) => JSON.stringify([c.owner, c.address])
  const old = new Map(before.map((c) => [id(c), c]))
  const changes: CellChange[] = []
  for (const cell of after) {
    const prior = old.get(id(cell))
    old.delete(id(cell))
    if (!prior || !isDeepStrictEqual(prior.value, cell.value))
      changes.push({
        owner: cell.owner,
        address: cell.address,
        ...(prior ? { before: boundCell(prior) } : {}),
        after: boundCell(cell),
      })
  }
  for (const prior of old.values())
    changes.push({
      owner: prior.owner,
      address: prior.address,
      before: boundCell(prior),
    })
  return changes
}

/**
 * Replays committed effects in manuscript order under the overlay's ownership
 * and entity rules. Returns the live story and entity cells, and what each
 * passage changed. Module-private cells are left out.
 */
export function foldSharedState(
  effects: readonly { entryId: string; ops: readonly OwnedStateOp[] }[],
  fields: readonly StateField[],
  entities: ReadonlyMap<string, string>
): { cells: InspectedCell[]; turns: Map<string, CellChange[]> } {
  const declarations = stateDeclarations(fields)
  const cells = new Map<string, InspectedCell>()
  const turns = new Map<string, CellChange[]>()
  for (const { entryId, ops } of effects) {
    const before = new Map<string, InspectedCell | undefined>()
    for (const owned of ops) {
      const { moduleId: owner, op } = owned
      const { address } = op
      if (address.scope === "module") continue
      if (declarations.get(fieldKey(address, owner))?.moduleId !== owner)
        continue
      if (!hasEntity(owned, entities)) continue
      const id = JSON.stringify(address)
      if (!before.has(id)) before.set(id, cells.get(id))
      if (op.type === "delete") cells.delete(id)
      else cells.set(id, { owner, address, value: op.value })
    }
    const changes = diffCells(
      [...before.values()].filter((cell) => cell !== undefined),
      [...before.keys()].flatMap((id) => cells.get(id) ?? [])
    )
    if (changes.length > 0) turns.set(entryId, changes)
  }
  return { cells: [...cells.values()].map(boundCell), turns }
}

export function boundCell({ value, ...cell }: InspectedCell): InspectedCell {
  const json = JSON.stringify(value)
  return json.length <= MAX_VALUE_CHARS
    ? { ...cell, value }
    : { ...cell, preview: `${json.slice(0, MAX_VALUE_CHARS - 1)}…` }
}

/** Clips author or model text that a diagnostic echoes. */
export function clipText(text: string, max = 300): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}
