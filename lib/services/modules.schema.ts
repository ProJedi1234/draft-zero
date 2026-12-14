// lib/services/modules.schema.ts — Installing, updating, reviewing and
// removing a story's modules from the web Modules dialog.
import { z } from "zod"

import { entityId } from "@/lib/services/schema"

const storyId = entityId("Story not found.")
const moduleId = z.string().min(1).max(24)
/** Checked by the module schema in the service, so every problem is reported. */
const manifest = z.record(z.string(), z.unknown(), {
  error: "A manifest is one JSON object.",
})

export const getModuleManifestInput = z.object({ storyId, moduleId })
export const getModuleManifestOutput = z.object({
  manifest: z.record(z.string(), z.unknown()),
})

export const installStoryModuleInput = z.object({ storyId, manifest })
export const updateStoryModuleInput = z.object({ storyId, moduleId, manifest })
export const uninstallStoryModuleInput = z.object({ storyId, moduleId })

export const moduleWriteOutput = z.object({
  moduleId: z.string(),
  version: z.string(),
  enabled: z.boolean(),
})
export const uninstallStoryModuleOutput = z.object({ moduleId: z.string() })

const MAX_CALLS = 8

export const reviewModuleInput = z
  .object({
    storyId,
    /** A whole manifest to install, or to update the module with its id. */
    manifest: manifest.optional(),
    /** An installed module to remove. */
    uninstall: moduleId.optional(),
    calls: z
      .array(
        z.object({
          tool: z.string().min(1).max(64),
          stage: z.enum(["input", "output"]),
          args: z.record(z.string(), z.unknown()).optional(),
        })
      )
      .max(MAX_CALLS, `A test turn makes at most ${MAX_CALLS} calls.`)
      .default([]),
    passage: z
      .string()
      .max(4_000, "A test passage is at most 4,000 characters.")
      .optional(),
    runScripts: z.boolean().default(false),
  })
  .refine((input) => (input.manifest === undefined) !== !input.uninstall, {
    error: "Review a manifest or an uninstall, not both.",
  })

export const manifestChange = z.object({
  op: z.enum(["add", "remove", "change"]),
  part: z.enum([
    "details",
    "permission",
    "dependency",
    "state",
    "tool",
    "hook",
    "skill",
    "file",
    "script",
  ]),
  name: z.string(),
  note: z.string().optional(),
  warn: z.boolean().optional(),
  script: z.boolean().optional(),
})

const cell = z.object({
  scope: z.enum(["story", "module", "entity"]),
  key: z.string(),
  entityId: z.string().optional(),
  value: z.unknown().optional(),
  /** Set instead of `value` when its JSON passes 2,000 characters. */
  preview: z.string().optional(),
})

export const moduleTest = z.object({
  ready: z.boolean(),
  /** Why the turn could not narrate, or null. */
  blocked: z.string().nullable(),
  /** Names of the modules the turn binds, dependencies first. */
  bound: z.array(z.string()),
  /** Script tools and hooks this server skips. */
  skipped: z.number().int().nonnegative(),
  issues: z.array(z.string()),
  /** Wire names of the tools the turn offers, for trying a call. */
  tools: z.array(
    z.object({
      name: z.string(),
      stages: z.array(z.enum(["input", "output"])),
    })
  ),
  steps: z.array(
    z.object({
      step: z.string(),
      stage: z.enum(["input", "output"]).optional(),
      ok: z.boolean(),
      result: z.string().optional(),
      error: z.string().optional(),
    })
  ),
  stateChanges: z.array(
    z.object({
      moduleId: z.string(),
      scope: z.enum(["story", "module", "entity"]),
      key: z.string(),
      entityId: z.string().optional(),
      before: z.unknown().optional(),
      after: z.unknown().optional(),
    })
  ),
})

export const moduleReview = z.object({
  action: z.enum(["install", "update", "uninstall"]),
  /** Null when an invalid manifest has no readable id. */
  moduleId: z.string().nullable(),
  name: z.string(),
  version: z.string().nullable(),
  /** The installed version an update replaces. */
  fromVersion: z.string().nullable(),
  scripts: z.enum(["quickjs", "off", "unavailable"]),
  /** Schema problems with their paths. Any one stops the write. */
  problems: z.array(z.string()),
  /** Why the write would be refused by the installed modules, or null. */
  refused: z.string().nullable(),
  changes: z.array(manifestChange),
  /** What an install would add, or an uninstall remove. */
  counts: z.object({
    tools: z.number().int(),
    hooks: z.number().int(),
    state: z.number().int(),
    skills: z.number().int(),
  }),
  /** A simulated turn with the change applied. Absent for uninstall and invalid manifests. */
  test: moduleTest.nullable(),
  /** The module's live values, which stop being read after an uninstall. */
  values: z.array(cell),
  /** Installed modules with hooks that listen for this module's events. */
  listeners: z.array(
    z.object({
      moduleId: z.string(),
      name: z.string(),
      topics: z.array(z.string()),
    })
  ),
})

export const reviewModuleOutput = z.object({ review: moduleReview })

export const moduleExample = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  description: z.string(),
  manifest: z.record(z.string(), z.unknown()),
})
export const listModuleExamplesOutput = z.object({
  examples: z.array(moduleExample),
})

export type ManifestChangeRow = z.infer<typeof manifestChange>
export type ModuleTest = z.infer<typeof moduleTest>
export type ModuleReview = z.infer<typeof moduleReview>
export type ModuleExample = z.infer<typeof moduleExample>
export type GetModuleManifestInput = z.input<typeof getModuleManifestInput>
export type InstallStoryModuleInput = z.input<typeof installStoryModuleInput>
export type UpdateStoryModuleInput = z.input<typeof updateStoryModuleInput>
export type UninstallStoryModuleInput = z.input<
  typeof uninstallStoryModuleInput
>
export type ReviewModuleInput = z.input<typeof reviewModuleInput>
export type ModuleWrite = z.infer<typeof moduleWriteOutput>
