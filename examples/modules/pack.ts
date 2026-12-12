// Packs a module folder into one installable manifest.
//
//   bun examples/modules/pack.ts examples/modules/economy > economy.json
//
// module.json is a manifest whose skills and resources may name a `file`
// instead of inlining text. Each script entry is read from its path, and a
// `/* @resource <path> */ null` marker in it becomes that JSON resource, so
// data has one source the author edits. The result is validated before it is
// printed, exactly as installModule would validate it.
import { readFileSync } from "node:fs"
import { join } from "node:path"

import {
  moduleManifest,
  type ModuleManifest,
  type ModuleManifestInput,
} from "@/lib/generation/engine/modules/manifest"

interface FileRef {
  file?: string
}
type Source = Omit<ModuleManifestInput, "resources" | "skills"> & {
  resources?: (Partial<NonNullable<ModuleManifestInput["resources"]>[number]> &
    FileRef)[]
  skills?: (Partial<NonNullable<ModuleManifestInput["skills"]>[number]> &
    FileRef)[]
}

const MARKER = /\/\*\s*@resource\s+([^\s*]+)\s*\*\/\s*null/g

export function packModuleSource(dir: string): ModuleManifestInput {
  const text = (path: string) => readFileSync(join(dir, path), "utf8")
  const source = JSON.parse(text("module.json")) as Source
  const resources = (source.resources ?? []).map(({ file, ...rest }) => ({
    ...rest,
    content: file === undefined ? rest.content : text(file),
  })) as NonNullable<ModuleManifestInput["resources"]>
  const byPath = new Map(resources.map((r) => [r.path, r.content]))

  const entries = new Set((source.scripts ?? []).map((s) => s.entry))
  for (const entry of entries) {
    const declared = resources.find((r) => r.path === entry)
    const code = (declared?.content ?? text(entry)).replace(
      MARKER,
      (_, path: string) => {
        const data = byPath.get(path)
        if (data === undefined)
          throw new Error(`${entry} embeds ${path}, which is not a resource.`)
        return JSON.stringify(JSON.parse(data))
      }
    )
    if (declared) declared.content = code
    else resources.push({ path: entry, mediaType: "text/plain", content: code })
    byPath.set(entry, code)
  }

  const skills = (source.skills ?? []).map(({ file, ...rest }) => ({
    ...rest,
    markdown: file === undefined ? rest.markdown : text(file),
  })) as NonNullable<ModuleManifestInput["skills"]>

  return { ...source, resources, skills }
}

/** Packs and validates. Throws with every schema problem listed. */
export function packModule(dir: string): ModuleManifest {
  const parsed = moduleManifest.safeParse(packModuleSource(dir))
  if (!parsed.success)
    throw new Error(
      `${dir} is not a valid module:\n` +
        parsed.error.issues
          .map((issue) => `- ${issue.path.join(".")}: ${issue.message}`)
          .join("\n")
    )
  return parsed.data
}

if (import.meta.main) {
  const dir = process.argv[2]
  if (!dir) {
    console.error("Usage: bun examples/modules/pack.ts <module folder>")
    process.exit(2)
  }
  console.log(JSON.stringify(packModule(dir), null, 2))
}
