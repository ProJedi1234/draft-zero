// lib/services/engine.schema.ts — What the Story tab reads about a story's
// engine: its modules, the values they hold, and what each passage changed.
import { z } from "zod"

import { turnProgress } from "@/lib/story/turn-progress"
import { entityId } from "@/lib/services/schema"

const storyId = entityId("Story not found.")

const address = {
  moduleId: z.string(),
  scope: z.enum(["story", "entity"]),
  /** The lorebook entry an entity value belongs to. */
  entityId: z.string().optional(),
  key: z.string(),
}

export const engineValue = z.object({
  ...address,
  value: z.unknown().optional(),
  /** Set instead of `value` when its JSON passes 2,000 characters. */
  preview: z.string().optional(),
})

export const engineChange = z.object({
  ...address,
  /** Absent when the passage created the value. */
  before: z.unknown().optional(),
  /** Absent when the passage deleted the value. */
  after: z.unknown().optional(),
})

export const turnEffects = z.object({
  changes: z.array(engineChange),
  /** Story minutes the Living World pass counted for this passage. */
  minutes: z.number().optional(),
  /** Lorebook entries that gained a memory, one id per memory. */
  memories: z.array(z.string()).optional(),
})

/** Whether a tool or hook runs in a live turn, or why not. */
const partStatus = z.enum(["runs", "skipped", "off"])

export const engineModule = z.object({
  moduleId: z.string(),
  name: z.string(),
  version: z.string(),
  description: z.string(),
  permissions: z.array(z.string()),
  /** skipped: a script this server will not run. off: the module or part does not bind. */
  tools: z.array(z.object({ name: z.string(), status: partStatus })),
  hooks: z.array(
    z.object({ id: z.string(), event: z.string(), status: partStatus })
  ),
  enabled: z.boolean(),
  /** Whether a live turn runs it. */
  bound: z.boolean(),
  /** Script tools and hooks this server will not run. */
  skipped: z.number().int().nonnegative(),
  issues: z.array(z.string()),
})

export const storyEngine = z.object({
  scripts: z.enum(["quickjs", "off", "unavailable"]),
  /** Why every engine turn would fail before narration, or null. */
  turnBlocked: z.string().nullable(),
  modules: z.array(engineModule),
  /** Issues from stored modules that no longer parse. */
  issues: z.array(z.string()),
  values: z.array(engineValue),
  /** Keyed by passage id. Passages that changed nothing are absent. */
  recentTurns: z.array(turnProgress),
  turns: z.record(z.string(), turnEffects),
})

export const getStoryEngineInput = z.object({ storyId })
export const getStoryEngineOutput = z.object({ engine: storyEngine })

export const setModuleEnabledInput = z.object({
  storyId,
  moduleId: z.string().min(1).max(24),
  enabled: z.boolean({ error: "Say whether the module is enabled." }),
})
export const setModuleEnabledOutput = z.object({
  moduleId: z.string(),
  enabled: z.boolean(),
})

export type EngineValue = z.infer<typeof engineValue>
export type EngineChange = z.infer<typeof engineChange>
export type TurnEffects = z.infer<typeof turnEffects>
export type EngineModule = z.infer<typeof engineModule>
export type StoryEngine = z.infer<typeof storyEngine>
export type GetStoryEngineInput = z.input<typeof getStoryEngineInput>
export type SetModuleEnabledInput = z.input<typeof setModuleEnabledInput>
