import { expect, test } from "bun:test"

import { manifestFixture } from "./fixtures"
import { moduleManifest, type ModuleManifestInput } from "./manifest"
import { resolveModules } from "./resolve"

function mod(
  id: string,
  extra: Partial<ModuleManifestInput> = {},
  enabled = true
) {
  return {
    enabled,
    manifest: moduleManifest.parse(
      manifestFixture({ id, version: "1.0.0", ...extra })
    ),
  }
}

const tool = (name: string) => ({
  name,
  description: "d",
  stages: ["input" as const],
  parameters: { type: "object", properties: {}, additionalProperties: false },
  handler: { kind: "builtin" as const, name: "noop" },
})

test("orders active modules after their dependencies", () => {
  const result = resolveModules([
    mod("a", { dependencies: { c: "^1.0.0" } }),
    mod("b"),
    mod("c", { dependencies: { b: "*" } }),
  ])
  expect(result.active.map((m) => m.id)).toEqual(["b", "c", "a"])
  expect(result.issues).toEqual([])
})

test("leaves disabled modules out without reporting them", () => {
  expect(resolveModules([mod("a", {}, false)])).toEqual({
    active: [],
    issues: [],
  })
})

test("blocks a module whose dependency is missing, disabled, or the wrong version, and its dependents", () => {
  const result = resolveModules([
    mod("missing", { dependencies: { ghost: "*" } }),
    mod("off-dep", { dependencies: { off: "*" } }),
    mod("off", {}, false),
    mod("old", { dependencies: { base: "^2.0.0" } }),
    mod("base"),
    mod("top", { dependencies: { old: "*" } }),
  ])
  expect(result.active.map((m) => m.id)).toEqual(["base"])
  expect(
    Object.fromEntries(result.issues.map((i) => [i.moduleId, i.kind]))
  ).toEqual({
    missing: "missing_dependency",
    "off-dep": "disabled_dependency",
    old: "version_mismatch",
    top: "inactive_dependency",
  })
})

test("blocks every member of a cycle and what depends on it", () => {
  const result = resolveModules([
    mod("x", { dependencies: { y: "*" } }),
    mod("y", { dependencies: { x: "*" } }),
    mod("z", { dependencies: { x: "*" } }),
  ])
  expect(result.active).toEqual([])
  expect(result.issues.map((i) => [i.moduleId, i.kind]).sort()).toEqual([
    ["x", "cycle"],
    ["y", "cycle"],
    ["z", "inactive_dependency"],
  ])
})

test("lets modules share a tool name, since the runtime namespaces tools", () => {
  const result = resolveModules([
    mod("b", { tools: [tool("look")] }),
    mod("a", { tools: [tool("look")] }),
  ])
  expect(result.active.map((m) => m.id)).toEqual(["a", "b"])
  expect(result.issues).toEqual([])
})

test("gives a shared state key to the first module in resolution order", () => {
  const field = (scope: "story" | "module") => ({
    key: "gold",
    scope,
    schema: { type: "integer" },
  })
  const result = resolveModules([
    mod("b", { state: [field("story")] }),
    mod("a", { state: [field("story")] }),
    mod("c", { state: [field("module")] }),
  ])
  expect(result.active.map((m) => m.id)).toEqual(["a", "c"])
  expect(result.issues).toEqual([
    {
      moduleId: "b",
      kind: "state_conflict",
      message: "b declares story state gold, which a already owns.",
    },
  ])
})
