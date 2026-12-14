// lib/services/modules.ts — Module installation for the web Modules dialog.
// Every write is reviewed first: the review validates a manifest, compares it
// with the installed one, and simulates a turn, all without writing. The
// writes themselves go through the module service, which locks the story and
// refuses changes that would break resolution.
import "server-only"

import { readdirSync } from "node:fs"
import { join } from "node:path"

import { packModule } from "@/examples/modules/pack"
import { compareManifests } from "@/lib/generation/engine/modules/compare"
import {
  boundCell,
  checkManifest,
  clipText,
  type InspectedCell,
} from "@/lib/generation/engine/modules/diagnose"
import {
  dryRunModuleTurn,
  openInspectionScripts,
  readStoryEngineState,
} from "@/lib/generation/engine/modules/inspect"
import type { ModuleManifest } from "@/lib/generation/engine/modules/manifest"
import { resolveModules } from "@/lib/generation/engine/modules/resolve"
import {
  installModule,
  listModules,
  uninstallModule,
  updateModule,
  type ModuleRecord,
} from "@/lib/generation/engine/modules/service"
import type { ScriptHost } from "@/lib/generation/engine/runtime"
import type { Service } from "@/lib/services/context"
import {
  getModuleManifestInput,
  installStoryModuleInput,
  reviewModuleInput,
  uninstallStoryModuleInput,
  updateStoryModuleInput,
  type GetModuleManifestInput,
  type InstallStoryModuleInput,
  type ModuleExample,
  type ModuleReview,
  type ModuleTest,
  type ModuleWrite,
  type ReviewModuleInput,
  type UninstallStoryModuleInput,
  type UpdateStoryModuleInput,
} from "@/lib/services/modules.schema"
import { fail, ok, parseInput, type ServiceResult } from "@/lib/services/result"

const MODULE_NOT_FOUND = "Module not installed."
const EXAMPLES_DIR = join(process.cwd(), "examples", "modules")

export const getModuleManifest: Service<
  GetModuleManifestInput,
  { manifest: Record<string, unknown> }
> = async (raw) => {
  const parsed = parseInput(getModuleManifestInput, raw)
  if (!parsed.ok) return parsed
  const listed = await listModules(
    { storyId: parsed.data.storyId },
    { origin: null }
  )
  if (!listed.ok) return listed
  const record = listed.data.modules.find(
    (m) => m.moduleId === parsed.data.moduleId
  )
  if (!record) return fail("not_found", MODULE_NOT_FOUND)
  return ok({ manifest: record.manifest as unknown as Record<string, unknown> })
}

export const installStoryModule: Service<
  InstallStoryModuleInput,
  ModuleWrite
> = async (raw, ctx) => {
  const parsed = parseInput(installStoryModuleInput, raw)
  if (!parsed.ok) return parsed
  const manifest = validManifest(parsed.data.manifest)
  if (!manifest.ok) return manifest
  return written(
    await installModule(
      { storyId: parsed.data.storyId, manifest: manifest.data },
      ctx
    )
  )
}

export const updateStoryModule: Service<
  UpdateStoryModuleInput,
  ModuleWrite
> = async (raw, ctx) => {
  const parsed = parseInput(updateStoryModuleInput, raw)
  if (!parsed.ok) return parsed
  const manifest = validManifest(parsed.data.manifest)
  if (!manifest.ok) return manifest
  if (manifest.data.id !== parsed.data.moduleId)
    return fail(
      "invalid",
      `This manifest is for ${manifest.data.id}, not ${parsed.data.moduleId}.`
    )
  return written(
    await updateModule(
      { storyId: parsed.data.storyId, manifest: manifest.data },
      ctx
    )
  )
}

export const uninstallStoryModule: Service<
  UninstallStoryModuleInput,
  { moduleId: string }
> = async (raw, ctx) => {
  const parsed = parseInput(uninstallStoryModuleInput, raw)
  if (!parsed.ok) return parsed
  const result = await uninstallModule(parsed.data, ctx)
  if (!result.ok) return result
  return ok({ moduleId: parsed.data.moduleId })
}

/** The reference modules in examples/modules, packed as installable manifests. */
export async function listModuleExamples(): Promise<
  ServiceResult<{ examples: ModuleExample[] }>
> {
  let folders: string[]
  try {
    folders = readdirSync(EXAMPLES_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch {
    return ok({ examples: [] })
  }
  const examples: ModuleExample[] = []
  for (const folder of folders) {
    try {
      const manifest = packModule(join(EXAMPLES_DIR, folder))
      examples.push({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        description: manifest.description,
        manifest: manifest as unknown as Record<string, unknown>,
      })
    } catch (error) {
      console.error(`[modules] example ${folder} does not pack`, error)
    }
  }
  return ok({ examples })
}

/**
 * What installing, updating or uninstalling would do, without writing.
 * A manifest reviews as an install, or as an update when its id is installed.
 */
export const reviewModuleChange: Service<
  ReviewModuleInput,
  { review: ModuleReview }
> = async (raw) => {
  const parsed = parseInput(reviewModuleInput, raw)
  if (!parsed.ok) return parsed
  const input = parsed.data
  const listed = await listModules({ storyId: input.storyId }, { origin: null })
  if (!listed.ok) return listed
  const records = listed.data.modules
  const scripts = await openInspectionScripts({ run: input.runScripts })
  if (input.runScripts && scripts.availability !== "quickjs")
    return fail(
      "conflict",
      scripts.availability === "off"
        ? "This server runs no module scripts."
        : "The script sandbox failed to start on this server."
    )
  const base = { scripts: scripts.availability, listeners: [] }

  if (input.uninstall !== undefined) {
    const record = records.find((m) => m.moduleId === input.uninstall)
    if (!record) return fail("not_found", MODULE_NOT_FOUND)
    const { manifest } = record
    const cells = await ownCells(input.storyId, scripts.host)
    return ok({
      review: {
        ...base,
        action: "uninstall",
        moduleId: manifest.id,
        name: manifest.name,
        version: manifest.version,
        fromVersion: null,
        problems: [],
        refused: newIssue(
          records,
          records.filter((m) => m.moduleId !== manifest.id)
        ),
        changes: [],
        counts: countsOf(manifest),
        test: null,
        values: (cells.get(manifest.id) ?? []).map(toCell),
        listeners: listenersOf(manifest.id, records),
      },
    })
  }

  const checked = checkManifest(input.manifest)
  if (!checked.ok) {
    const id = readable(input.manifest, "id")
    const installed = records.find((m) => m.moduleId === id)
    return ok({
      review: {
        ...base,
        action: installed ? "update" : "install",
        moduleId: id,
        name: readable(input.manifest, "name") ?? id ?? "Unnamed module",
        version: readable(input.manifest, "version"),
        fromVersion: installed?.version ?? null,
        problems: checked.problems,
        refused: null,
        changes: [],
        counts: { tools: 0, hooks: 0, state: 0, skills: 0 },
        test: null,
        values: [],
      },
    })
  }

  const candidate = checked.manifest
  const installed = records.find((m) => m.moduleId === candidate.id)
  const stored = installed
    ? ((await ownCells(input.storyId, scripts.host)).get(candidate.id) ?? [])
    : []
  const changes = compareManifests(
    installed?.manifest ?? null,
    candidate,
    (scope, key) =>
      stored
        .filter((c) => c.address.scope === scope && c.address.key === key)
        .map((c) => c.value)
  )
  const report = await dryRunModuleTurn({
    storyId: input.storyId,
    candidate,
    calls: input.calls,
    passage: input.passage,
    scripts: scripts.host,
  })
  if (!report.ok) return report
  const names = new Map(records.map((m) => [m.moduleId, m.manifest.name]))
  names.set(candidate.id, candidate.name)
  const dry = report.data
  const test: ModuleTest = {
    ready: dry.ready,
    blocked: dry.blocked && clipText(dry.blocked),
    bound: dry.bound.map((id) => names.get(id) ?? id),
    skipped: dry.issues.filter((i) => i.kind === "script_unavailable").length,
    issues: [
      ...dry.issues.filter((i) => i.kind !== "script_unavailable"),
      ...dry.diagnostics,
    ].map((i) => clipText(i.message)),
    tools: dry.tools,
    steps: dry.steps.map((step) => ({
      step: step.step,
      ...(step.stage ? { stage: step.stage } : {}),
      ok: step.ok,
      ...(step.result !== undefined ? { result: step.result } : {}),
      ...(step.error !== undefined ? { error: clipText(step.error) } : {}),
    })),
    stateChanges: dry.changes.map((change) => ({
      moduleId: change.owner,
      scope: change.address.scope,
      key: change.address.key,
      ...(change.address.scope === "entity"
        ? { entityId: change.address.entityId }
        : {}),
      ...(change.before ? { before: shown(change.before) } : {}),
      ...(change.after ? { after: shown(change.after) } : {}),
    })),
  }
  return ok({
    review: {
      ...base,
      action: installed ? "update" : "install",
      moduleId: candidate.id,
      name: candidate.name,
      version: candidate.version,
      fromVersion: installed?.version ?? null,
      problems: [],
      refused: dry.wouldRefuse && clipText(dry.wouldRefuse),
      changes,
      counts: countsOf(candidate),
      test,
      values: [],
    },
  })
}

function validManifest(raw: unknown): ServiceResult<ModuleManifest> {
  const checked = checkManifest(raw)
  return checked.ok
    ? ok(checked.manifest)
    : fail("invalid", checked.problems[0] ?? "The manifest does not validate.")
}

function written(
  result: ServiceResult<ModuleRecord>
): ServiceResult<ModuleWrite> {
  if (!result.ok) return result
  const { moduleId, version, enabled } = result.data
  return ok({ moduleId, version, enabled })
}

/** Live cells of every bound module, by owner. Unbound modules hold none here. */
async function ownCells(storyId: string, scripts?: ScriptHost) {
  const byOwner = new Map<string, InspectedCell[]>()
  const state = await readStoryEngineState(storyId, scripts)
  if (!state.ok) return byOwner
  for (const cell of state.data.cells) {
    const list = byOwner.get(cell.owner) ?? []
    list.push(cell)
    byOwner.set(cell.owner, list)
  }
  return byOwner
}

function toCell(cell: InspectedCell): ModuleReview["values"][number] {
  const bounded = boundCell(cell)
  return {
    scope: cell.address.scope,
    key: cell.address.key,
    ...(cell.address.scope === "entity"
      ? { entityId: cell.address.entityId }
      : {}),
    ...(bounded.preview === undefined
      ? { value: bounded.value }
      : { preview: bounded.preview }),
  }
}

/** Dry-run changes arrive already bounded by diffCells. */
function shown(cell: InspectedCell): unknown {
  return cell.preview ?? cell.value
}

function countsOf(manifest: ModuleManifest): ModuleReview["counts"] {
  return {
    tools: manifest.tools.length,
    hooks: manifest.hooks.length,
    state: manifest.state.length,
    skills: manifest.skills.length,
  }
}

/** The first resolution issue `next` has that `current` does not. */
function newIssue(
  current: readonly ModuleRecord[],
  next: readonly ModuleRecord[]
): string | null {
  const key = (i: { moduleId: string; message: string }) =>
    `${i.moduleId}\n${i.message}`
  const before = new Set(resolveModules(current).issues.map(key))
  const fresh = resolveModules(next).issues.find((i) => !before.has(key(i)))
  return fresh ? clipText(fresh.message) : null
}

/**
 * Installed modules whose event hooks would go quiet without `moduleId`: hooks
 * that filter by it as sender, or listen on a topic in its namespace.
 */
function listenersOf(moduleId: string, records: readonly ModuleRecord[]) {
  return records.flatMap((record) => {
    if (record.moduleId === moduleId) return []
    const topics = [
      ...new Set(
        record.manifest.hooks
          .filter(
            (hook) =>
              hook.event === "module.event" &&
              (hook.from === moduleId ||
                (hook.from === undefined &&
                  hook.topic?.startsWith(`${moduleId}.`)))
          )
          .map((hook) => hook.topic!)
      ),
    ]
    return topics.length > 0
      ? [{ moduleId: record.moduleId, name: record.manifest.name, topics }]
      : []
  })
}

function readable(raw: unknown, key: string): string | null {
  if (typeof raw !== "object" || raw === null) return null
  const value = (raw as Record<string, unknown>)[key]
  return typeof value === "string" && value.length <= 60 ? value : null
}
