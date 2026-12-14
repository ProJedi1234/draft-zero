// lib/services/engine.ts — The Story tab's view of a story's engine, and the
// module switch beside it. Installing and editing live in lib/services/modules.ts.
import "server-only"

import { isDeepStrictEqual } from "node:util"
import { and, eq } from "drizzle-orm"

import { getDb } from "@/lib/db/client"
import { worldPatches } from "@/lib/db/schema"
import type {
  CellChange,
  InspectedCell,
} from "@/lib/generation/engine/modules/diagnose"
import {
  inspectStoryModules,
  openInspectionScripts,
  readSharedState,
  type ScriptAvailability,
} from "@/lib/generation/engine/modules/inspect"
import {
  disableModule,
  enableModule,
  listModules,
} from "@/lib/generation/engine/modules/service"
import { recentTurnProgress } from "@/lib/generation/engine/trace"
import { scriptSandboxEnabled } from "@/lib/generation/engine/sandbox"
import type { Service } from "@/lib/services/context"
import {
  getStoryEngineInput,
  setModuleEnabledInput,
  type EngineChange,
  type EngineValue,
  type GetStoryEngineInput,
  type SetModuleEnabledInput,
  type StoryEngine,
  type TurnEffects,
} from "@/lib/services/engine.schema"
import { ok, parseInput } from "@/lib/services/result"
import { worldOp } from "@/lib/services/world.schema"

export const getStoryEngine: Service<
  GetStoryEngineInput,
  { engine: StoryEngine }
> = async (raw) => {
  const parsed = parseInput(getStoryEngineInput, raw)
  if (!parsed.ok) return parsed
  const { storyId } = parsed.data
  const listed = await listModules({ storyId }, { origin: null })
  if (!listed.ok) return listed

  const turns: Record<string, TurnEffects> = {}
  const turn = (entryId: string) => (turns[entryId] ??= { changes: [] })
  for (const [entryId, effects] of await readWorldTurns(storyId))
    Object.assign(turn(entryId), effects)

  // A story without modules has no bindings to plan, so it opens no sandbox.
  if (listed.data.modules.length === 0 && listed.data.issues.length === 0) {
    const scripts: ScriptAvailability = scriptSandboxEnabled()
      ? "quickjs"
      : "off"
    return ok({
      engine: {
        scripts,
        turnBlocked: null,
        modules: [],
        issues: [],
        values: [],
        recentTurns: recentTurnProgress(storyId),
        turns,
      },
    })
  }

  const scripts = await openInspectionScripts({ run: false })
  const overview = await inspectStoryModules(storyId, scripts.host)
  if (!overview.ok) return overview
  const { records, bound, issues, turnBlocked, prepared } = overview.data
  const state = await readSharedState(storyId, prepared.stateFields)
  for (const [entryId, changes] of state.turns)
    turn(entryId).changes = changes.map(toChange)

  const installed = new Set(records.map((record) => record.moduleId))
  return ok({
    engine: {
      scripts: scripts.availability,
      turnBlocked,
      modules: records.map((record) => {
        const own = issues.filter((i) => i.moduleId === record.moduleId)
        // One count, because every script part repeats the same server-wide cause.
        const skipped = own.filter((i) => i.kind === "script_unavailable")
        const plan = prepared.plan.modules.find(
          (m) => m.manifest.id === record.moduleId
        )
        const status = (
          runs: boolean,
          part: { tool: string } | { hook: string }
        ) =>
          runs
            ? ("runs" as const)
            : skipped.some((i) => isDeepStrictEqual(i.part, part))
              ? ("skipped" as const)
              : ("off" as const)
        const { manifest } = record
        return {
          moduleId: record.moduleId,
          name: manifest.name,
          version: record.version,
          description: manifest.description,
          permissions: [...manifest.permissions],
          tools: manifest.tools.map((tool) => ({
            name: tool.name,
            status: status(
              Boolean(plan?.tools.some((t) => t.tool.name === tool.name)),
              { tool: tool.name }
            ),
          })),
          hooks: manifest.hooks.map((hook) => ({
            id: hook.id,
            event: hook.event,
            status: status(
              Boolean(plan?.hooks.some((h) => h.hook.id === hook.id)),
              { hook: hook.id }
            ),
          })),
          enabled: record.enabled,
          bound: bound.includes(record.moduleId),
          skipped: skipped.length,
          issues: own
            .filter((i) => i.kind !== "script_unavailable")
            .map((i) => i.message),
        }
      }),
      issues: issues
        .filter((issue) => !installed.has(issue.moduleId))
        .map((issue) => `${issue.moduleId}: ${issue.message}`),
      values: state.cells.flatMap(toValue),
      recentTurns: recentTurnProgress(storyId),
      turns,
    },
  })
}

export const setModuleEnabled: Service<
  SetModuleEnabledInput,
  { moduleId: string; enabled: boolean }
> = async (raw, ctx) => {
  const parsed = parseInput(setModuleEnabledInput, raw)
  if (!parsed.ok) return parsed
  const { storyId, moduleId, enabled } = parsed.data
  const write = enabled ? enableModule : disableModule
  const result = await write({ storyId, moduleId }, ctx)
  if (!result.ok) return result
  return ok({ moduleId, enabled: result.data.enabled })
}

/** What the Living World pass recorded against each passage. */
async function readWorldTurns(storyId: string) {
  const db = await getDb()
  const rows = await db
    .select({ entryId: worldPatches.entryId, opsJson: worldPatches.opsJson })
    .from(worldPatches)
    .where(
      and(eq(worldPatches.storyId, storyId), eq(worldPatches.source, "world"))
    )
  const turns = new Map<string, Pick<TurnEffects, "minutes" | "memories">>()
  for (const row of rows) {
    if (row.entryId === null) continue
    let ops: unknown
    try {
      ops = JSON.parse(row.opsJson)
    } catch {
      continue
    }
    const parsed = worldOp.array().safeParse(ops)
    if (!parsed.success) continue
    let minutes = 0
    const memories: string[] = []
    for (const op of parsed.data) {
      if (op.type === "advance-clock") minutes += op.minutes
      else if (op.type === "add-memory") memories.push(op.loreEntryId)
    }
    if (minutes === 0 && memories.length === 0) continue
    turns.set(row.entryId, {
      ...(minutes > 0 ? { minutes } : {}),
      ...(memories.length > 0 ? { memories } : {}),
    })
  }
  return turns
}

function addressOf({
  owner,
  address,
}: Pick<InspectedCell, "owner" | "address">) {
  if (address.scope === "module") return null
  return {
    moduleId: owner,
    scope: address.scope,
    ...(address.scope === "entity" ? { entityId: address.entityId } : {}),
    key: address.key,
  }
}

function toValue(cell: InspectedCell): EngineValue[] {
  const at = addressOf(cell)
  if (!at) return []
  return [
    cell.preview === undefined
      ? { ...at, value: cell.value }
      : { ...at, preview: cell.preview },
  ]
}

function toChange(change: CellChange): EngineChange {
  const at = addressOf(change)!
  const shown = (cell?: InspectedCell) => cell && (cell.preview ?? cell.value)
  return {
    ...at,
    ...(change.before ? { before: shown(change.before) } : {}),
    ...(change.after ? { after: shown(change.after) } : {}),
  }
}
