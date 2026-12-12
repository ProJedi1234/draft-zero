// lib/generation/engine/modules/service.ts — Install and activate story modules.
//
// Every write locks the story row and rejects changes that would add module
// resolution issues. A generation reservation also guards its module snapshot.
import "server-only"

import { isDeepStrictEqual } from "node:util"
import { and, asc, eq } from "drizzle-orm"

import { getDb, type DrizzleDb, type DrizzleTx } from "@/lib/db/client"
import { stories, storyModules } from "@/lib/db/schema"
import { refuseDuringRun } from "@/lib/generation/live"
import { commitChange } from "@/lib/services/commit"
import type { Service } from "@/lib/services/context"
import {
  fail,
  ok,
  parseInput,
  type ServiceFailure,
  type ServiceResult,
} from "@/lib/services/result"

import { moduleManifest, type ModuleManifest } from "./manifest"
import {
  resolveModules,
  type ModuleIssue,
  type ModuleResolution,
} from "./resolve"
import {
  installModuleInput,
  listModulesInput,
  moduleRefInput,
  updateModuleInput,
  type InstallModuleInput,
  type ListModulesInput,
  type ModuleRefInput,
  type UpdateModuleInput,
} from "./service.schema"

const STORY_NOT_FOUND = "Story not found."
const MODULE_NOT_FOUND = "Module not installed."

export interface ModuleRecord {
  moduleId: string
  version: string
  enabled: boolean
  installedAt: string
  updatedAt: string
  manifest: ModuleManifest
}

export interface StoryModules {
  modules: ModuleRecord[]
  /** Enabled modules that cannot activate, and rows that no longer parse. */
  issues: ModuleIssue[]
}

type Handle = DrizzleDb | DrizzleTx
type Row = typeof storyModules.$inferSelect

export const listModules: Service<ListModulesInput, StoryModules> = async (
  raw
) => {
  const parsed = parseInput(listModulesInput, raw)
  if (!parsed.ok) return parsed
  const db = await getDb()
  if (!(await storyExists(db, parsed.data.storyId)))
    return fail("not_found", STORY_NOT_FOUND)
  const { records, issues } = await readModules(db, parsed.data.storyId)
  return ok({
    modules: records,
    issues: [...issues, ...resolveModules(records).issues],
  })
}

/**
 * The modules a turn should run, dependencies first. Pass a transaction
 * handle to read inside the caller's transaction; a consistent snapshot
 * across several reads also needs REPEATABLE READ.
 */
export async function resolveStoryModules(
  storyId: string,
  handle?: Handle
): Promise<ModuleResolution> {
  const db = handle ?? (await getDb())
  const { records, issues } = await readModules(db, storyId)
  const resolution = resolveModules(records)
  return {
    active: resolution.active,
    issues: [...issues, ...resolution.issues],
  }
}

export const installModule: Service<InstallModuleInput, ModuleRecord> = async (
  raw
) => {
  const parsed = parseInput(installModuleInput, raw)
  if (!parsed.ok) return parsed
  const { storyId, manifest, enabled } = parsed.data
  return mutate(storyId, async (tx, current, stored) => {
    if (stored.has(manifest.id))
      return fail("conflict", `Module ${manifest.id} is already installed.`)
    const now = new Date().toISOString()
    const record: ModuleRecord = {
      moduleId: manifest.id,
      version: manifest.version,
      enabled,
      installedAt: now,
      updatedAt: now,
      manifest,
    }
    const refused = refuseIfBroken(current, [...current, record])
    if (refused) return refused
    await tx.insert(storyModules).values(toRow(storyId, record))
    return ok({ value: record, changed: true })
  })
}

export const updateModule: Service<UpdateModuleInput, ModuleRecord> = async (
  raw
) => {
  const parsed = parseInput(updateModuleInput, raw)
  if (!parsed.ok) return parsed
  const { storyId, manifest } = parsed.data
  return mutate(storyId, async (tx, current, stored) => {
    const row = stored.get(manifest.id)
    if (!row) return fail("not_found", MODULE_NOT_FOUND)
    const existing = current.find((m) => m.moduleId === manifest.id)
    if (
      existing?.version === manifest.version &&
      isDeepStrictEqual(existing.manifest, manifest)
    )
      return ok({ value: existing, changed: false })
    const record: ModuleRecord = {
      ...fromRow(row),
      version: manifest.version,
      updatedAt: new Date().toISOString(),
      manifest,
    }
    const refused = refuseIfBroken(current, replace(current, record))
    if (refused) return refused
    await tx
      .update(storyModules)
      .set(toRow(storyId, record))
      .where(byKey(storyId, record.moduleId))
    return ok({ value: record, changed: true })
  })
}

export const enableModule: Service<ModuleRefInput, ModuleRecord> = (raw) =>
  setEnabled(raw, true)

export const disableModule: Service<ModuleRefInput, ModuleRecord> = (raw) =>
  setEnabled(raw, false)

export const uninstallModule: Service<ModuleRefInput> = async (raw) => {
  const parsed = parseInput(moduleRefInput, raw)
  if (!parsed.ok) return parsed
  const { storyId, moduleId } = parsed.data
  return mutate(storyId, async (tx, current, stored) => {
    if (!stored.has(moduleId)) return fail("not_found", MODULE_NOT_FOUND)
    const next = current.filter((m) => m.moduleId !== moduleId)
    const refused = refuseIfBroken(current, next)
    if (refused) return refused
    await tx.delete(storyModules).where(byKey(storyId, moduleId))
    return ok({ value: null, changed: true })
  })
}

async function setEnabled(
  raw: ModuleRefInput,
  enabled: boolean
): Promise<ServiceResult<ModuleRecord>> {
  const parsed = parseInput(moduleRefInput, raw)
  if (!parsed.ok) return parsed
  const { storyId, moduleId } = parsed.data
  return mutate(storyId, async (tx, current, stored) => {
    if (!stored.has(moduleId)) return fail("not_found", MODULE_NOT_FOUND)
    const existing = current.find((m) => m.moduleId === moduleId)
    if (!existing)
      return fail(
        "conflict",
        `${moduleId} no longer validates. Update or uninstall it.`
      )
    if (existing.enabled === enabled)
      return ok({ value: existing, changed: false })
    const record = { ...existing, enabled, updatedAt: new Date().toISOString() }
    const refused = refuseIfBroken(current, replace(current, record))
    if (refused) return refused
    await tx
      .update(storyModules)
      .set({ enabled, updatedAt: record.updatedAt })
      .where(byKey(storyId, moduleId))
    return ok({ value: record, changed: true })
  })
}

/** Serializes module writes per story behind the story row's lock. */
async function mutate<T>(
  storyId: string,
  write: (
    tx: DrizzleTx,
    current: ModuleRecord[],
    stored: Map<string, Row>
  ) => Promise<ServiceResult<{ value: T; changed: boolean }>>
): Promise<ServiceResult<T>> {
  const busy = refuseDuringRun(storyId)
  if (busy) return fail("conflict", busy.error)
  const db = await getDb()
  const result = await db.transaction(async (tx) => {
    const [story] = await tx
      .select({ id: stories.id })
      .from(stories)
      .where(eq(stories.id, storyId))
      .for("update")
    if (!story) return fail("not_found", STORY_NOT_FOUND)
    const { records, rows } = await readModules(tx, storyId)
    const busy = refuseDuringRun(storyId)
    if (busy) return fail("conflict", busy.error)
    return write(tx, records, new Map(rows.map((row) => [row.moduleId, row])))
  })
  if (!result.ok) return result
  if (result.data.changed) commitChange(storyId)
  return ok(result.data.value)
}

// Compares against the current state so an already broken module (an older
// manifest that no longer parses, say) never blocks unrelated repairs.
function refuseIfBroken(
  current: readonly ModuleRecord[],
  next: readonly ModuleRecord[]
): ServiceFailure | null {
  const key = (issue: ModuleIssue) => `${issue.moduleId}\n${issue.message}`
  const before = new Set(resolveModules(current).issues.map(key))
  const fresh = resolveModules(next).issues.find((i) => !before.has(key(i)))
  return fresh ? fail("conflict", fresh.message) : null
}

async function readModules(
  db: Handle,
  storyId: string
): Promise<{ records: ModuleRecord[]; issues: ModuleIssue[]; rows: Row[] }> {
  const rows = await db
    .select()
    .from(storyModules)
    .where(eq(storyModules.storyId, storyId))
    .orderBy(asc(storyModules.moduleId))
  const records: ModuleRecord[] = []
  const issues: ModuleIssue[] = []
  for (const row of rows) {
    const manifest = parseStored(row)
    if (manifest) records.push({ ...fromRow(row), manifest })
    else
      issues.push({
        moduleId: row.moduleId,
        kind: "invalid_manifest",
        message: `${row.moduleId} has a stored manifest that no longer validates.`,
      })
  }
  return { records, issues, rows }
}

function parseStored(row: Row): ModuleManifest | null {
  try {
    const parsed = moduleManifest.safeParse(JSON.parse(row.manifestJson))
    return parsed.success && parsed.data.id === row.moduleId
      ? parsed.data
      : null
  } catch {
    return null
  }
}

async function storyExists(db: Handle, storyId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: stories.id })
    .from(stories)
    .where(eq(stories.id, storyId))
  return row != null
}

function replace(list: readonly ModuleRecord[], record: ModuleRecord) {
  return [...list.filter((m) => m.moduleId !== record.moduleId), record]
}

function byKey(storyId: string, moduleId: string) {
  return and(
    eq(storyModules.storyId, storyId),
    eq(storyModules.moduleId, moduleId)
  )
}

function fromRow(row: Row): Omit<ModuleRecord, "manifest"> {
  return {
    moduleId: row.moduleId,
    version: row.version,
    enabled: row.enabled,
    installedAt: row.installedAt,
    updatedAt: row.updatedAt,
  }
}

function toRow(storyId: string, record: ModuleRecord) {
  return {
    storyId,
    moduleId: record.moduleId,
    version: record.version,
    manifestJson: JSON.stringify(record.manifest),
    enabled: record.enabled,
    installedAt: record.installedAt,
    updatedAt: record.updatedAt,
  }
}
