// Inputs for the story module service. Isomorphic, like every service schema.
import { z } from "zod"

import { entityId } from "@/lib/services/schema"

import { moduleId, moduleManifest } from "./manifest"

const storyId = entityId("Invalid story id.")

export const listModulesInput = z.strictObject({ storyId })

export const installModuleInput = z.strictObject({
  storyId,
  manifest: moduleManifest,
  enabled: z.boolean().default(true),
})

/** Replaces an installed module's manifest, keeping its enabled state. */
export const updateModuleInput = z.strictObject({
  storyId,
  manifest: moduleManifest,
})

export const moduleRefInput = z.strictObject({ storyId, moduleId })

export type ListModulesInput = z.input<typeof listModulesInput>
export type InstallModuleInput = z.input<typeof installModuleInput>
export type UpdateModuleInput = z.input<typeof updateModuleInput>
export type ModuleRefInput = z.input<typeof moduleRefInput>
