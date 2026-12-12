import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

test("lorebook table reads go through the fold or an explicit writer path", () => {
  const root = join(import.meta.dir, "..")
  const allowed = new Set([
    "lib/db/lore.ts",
    "lib/services/lorebook.ts",
    "lib/services/stories.ts",
    "lib/services/import.ts",
  ])
  const sources = [
    ...new Bun.Glob("{app,lib}/**/*.{ts,tsx}").scanSync({ cwd: root }),
  ]
  expect(sources).toContain("lib/db/lore.ts")
  const bypasses = sources
    .filter((path) => !path.endsWith(".test.ts") && !allowed.has(path))
    .filter((path) =>
      /\.from\s*\(\s*lorebookEntries\s*\)/.test(
        readFileSync(join(root, path), "utf8")
      )
    )
  expect(bypasses).toEqual([])
})
