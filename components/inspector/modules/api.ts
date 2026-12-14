"use client"

import type {
  ModuleExample,
  ModuleReview,
  ModuleWrite,
} from "@/lib/services/modules.schema"
import { syncClientId } from "@/lib/sync/client"
import { storyChanges } from "@/lib/sync/story-changes"
import type { ActionResult } from "@/lib/types"

/** A tool call to try in a review's simulated turn. */
export interface TryCall {
  tool: string
  stage: "input" | "output"
  args?: Record<string, unknown>
}

async function call<T>(
  url: string,
  init: RequestInit = {},
  failed = "Couldn't reach the server."
): Promise<ActionResult<T>> {
  try {
    const response = await fetch(url, {
      cache: "no-store",
      ...init,
      headers: {
        ...(init.body ? { "content-type": "application/json" } : {}),
        "x-sync-origin": syncClientId,
        ...init.headers,
      },
    })
    return (await response.json()) as ActionResult<T>
  } catch {
    return { ok: false, error: failed }
  }
}

const modulesUrl = (storyId: string) =>
  `/api/stories/${encodeURIComponent(storyId)}/modules`
const moduleUrl = (storyId: string, moduleId: string) =>
  `${modulesUrl(storyId)}/${encodeURIComponent(moduleId)}`

export function fetchExamples() {
  return call<{ examples: ModuleExample[] }>("/api/module-examples")
}

export function fetchManifest(storyId: string, moduleId: string) {
  return call<{ manifest: Record<string, unknown> }>(
    moduleUrl(storyId, moduleId)
  )
}

export function reviewChange(
  storyId: string,
  change:
    | {
        manifest: unknown
        calls?: TryCall[]
        passage?: string
        runScripts?: boolean
      }
    | { uninstall: string }
) {
  return call<{ review: ModuleReview }>(
    `/api/stories/${encodeURIComponent(storyId)}/module-review`,
    { method: "POST", body: JSON.stringify(change) }
  )
}

/** Installs or updates, and refreshes the story's engine read on success. */
export async function applyManifest(
  storyId: string,
  manifest: unknown,
  update: string | null
) {
  const result = await call<ModuleWrite>(
    update ? moduleUrl(storyId, update) : modulesUrl(storyId),
    {
      method: update ? "PUT" : "POST",
      body: JSON.stringify({ manifest }),
    },
    "Couldn't save your changes."
  )
  if (result.ok) storyChanges.publish(storyId)
  return result
}

export async function uninstall(storyId: string, moduleId: string) {
  const result = await call<{ moduleId: string }>(
    moduleUrl(storyId, moduleId),
    { method: "DELETE" },
    "Couldn't save your changes."
  )
  if (result.ok) storyChanges.publish(storyId)
  return result
}

/** Parses pasted or uploaded text as a manifest object. */
export function parseManifestText(text: string): ActionResult<unknown> {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    const detail = error instanceof SyntaxError ? ` ${error.message}` : ""
    return { ok: false, error: `That isn't valid JSON.${detail}` }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return { ok: false, error: "A manifest is one JSON object." }
  return { ok: true, data: value }
}

export function downloadManifest(moduleId: string, manifest: unknown) {
  const blob = new Blob([JSON.stringify(manifest, null, 2)], {
    type: "application/json",
  })
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = `${moduleId}.json`
  link.click()
  URL.revokeObjectURL(url)
}
