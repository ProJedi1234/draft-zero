// Manifest fixtures shared by the module specs.
import type { ModuleManifestInput } from "./manifest"

export function manifestFixture(
  overrides: Partial<ModuleManifestInput> = {}
): ModuleManifestInput {
  return {
    schemaVersion: 1,
    id: "inventory",
    version: "1.2.0",
    name: "Inventory",
    ...overrides,
  }
}

/** A module that uses every declaration kind. */
export function fullManifestFixture(): ModuleManifestInput {
  return manifestFixture({
    permissions: ["state.read", "state.write"],
    dependencies: { "core-state": "^1.0.0" },
    resources: [
      {
        path: "data/items.json",
        mediaType: "application/json",
        content: '{"rope":1}',
      },
      {
        path: "scripts/count.js",
        mediaType: "text/plain",
        content: "export default 1",
      },
    ],
    skills: [
      {
        id: "carrying",
        name: "Carrying",
        markdown: "# Carrying\nTrack weight.",
      },
    ],
    scripts: [
      {
        id: "count",
        runtime: "javascript",
        entry: "scripts/count.js",
        permissions: ["state.read"],
      },
    ],
    tools: [
      {
        name: "inventory_list",
        description: "List what the player carries.",
        stages: ["input"],
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        permissions: ["state.read"],
        handler: { kind: "script", script: "count" },
      },
    ],
    hooks: [
      {
        id: "tally",
        event: "turn.afterWrite",
        target: { kind: "tool", tool: "inventory_list" },
        permissions: ["state.write"],
      },
    ],
  })
}
