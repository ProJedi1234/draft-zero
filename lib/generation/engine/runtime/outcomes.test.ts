// Tool failures reach observers out of band. Result text that merely looks
// like a refusal stays a success, and real refusals are told apart by kind.
import { expect, test } from "bun:test"

import { manifestFixture } from "../modules/fixtures"
import { moduleManifest, type ModuleManifestInput } from "../modules/manifest"
import { resolveModules } from "../modules/resolve"
import { createStateOverlay } from "../state/overlay"
import type { ToolFailure } from "../turn"
import { prepareModuleRuntime, type ScriptHost } from "."
import { ToolTimeout } from "./builtins"

function scripted(extra: Partial<ModuleManifestInput> = {}) {
  return {
    enabled: true,
    manifest: moduleManifest.parse(
      manifestFixture({
        id: "bell",
        version: "1.0.0",
        name: "Bell",
        permissions: ["state.read", "state.write"],
        state: [{ key: "rings", scope: "story", schema: { type: "integer" } }],
        resources: [
          { path: "ring.js", mediaType: "text/plain", content: "ring" },
          {
            path: "notes.txt",
            mediaType: "text/plain",
            content: '{"error":"x"}',
          },
        ],
        scripts: [
          {
            id: "ring",
            runtime: "javascript",
            entry: "ring.js",
            permissions: ["state.read"],
          },
        ],
        tools: [
          {
            name: "ring",
            description: "d",
            stages: ["input"],
            parameters: {
              type: "object",
              properties: { mode: { type: "string", maxLength: 8 } },
              required: ["mode"],
              additionalProperties: false,
            },
            permissions: ["state.read", "state.write"],
            handler: { kind: "script", script: "ring" },
          },
        ],
        ...extra,
      })
    ),
  }
}

const host: ScriptHost = {
  async run({ args }) {
    if (args.mode === "slow")
      throw new ToolTimeout("The script ran out of time.")
    if (args.mode === "write")
      return {
        result: "wrote",
        ops: [
          { type: "set", address: { scope: "story", key: "rings" }, value: 1 },
        ],
      }
    return { result: '{"error":"x"}' }
  },
}

function open() {
  const prepared = prepareModuleRuntime({
    resolution: resolveModules([scripted()]),
    scripts: host,
  })
  return prepared.open({
    state: createStateOverlay({
      fields: prepared.stateFields,
      base: [],
      entities: new Map(),
    }),
    storyId: "story",
    runId: "run",
    signal: new AbortController().signal,
  })
}

test("tools report failures by kind and never by their text", async () => {
  const runtime = open()
  let n = 0
  async function call(name: string, args: Record<string, unknown>) {
    const failures: ToolFailure[] = []
    const tool = runtime
      .tools()
      .find((t) => t.definition.function.name === name)
    if (!tool) throw new Error(`${name} is not offered`)
    const text = await tool.execute(args, {
      stage: "input",
      signal: new AbortController().signal,
      callId: `c${++n}`,
      failed: (kind) => failures.push(kind),
    })
    return { text, failures }
  }

  expect((await call("skill_load", { skill: "bell" })).failures).toEqual([])
  expect(await call("bell__ring", { mode: "plain" })).toEqual({
    text: '{"error":"x"}',
    failures: [],
  })
  expect(
    await call("skill_reference", {
      skill: "bell",
      reference: "file-notes-txt",
    })
  ).toEqual({ text: '{"error":"x"}', failures: [] })

  expect((await call("bell__ring", {})).failures).toEqual(["invalid"])
  expect(await call("bell__ring", { mode: "write" })).toEqual({
    text: JSON.stringify({ error: "This call may not write state." }),
    failures: ["refused"],
  })
  expect(await call("bell__ring", { mode: "slow" })).toEqual({
    text: JSON.stringify({ error: "The script ran out of time." }),
    failures: ["timeout"],
  })
  expect((await call("skill_load", { skill: "nope" })).failures).toEqual([
    "refused",
  ])
  expect((await call("skill_load", {})).failures).toEqual(["invalid"])
  expect((await call("skill_reference", { skill: "bell" })).failures).toEqual([
    "invalid",
  ])
  expect((await call("skill_reference", { skill: "nope" })).failures).toEqual([
    "invalid",
  ])
  expect(
    (await call("skill_reference", { skill: "nope", reference: "x" })).failures
  ).toEqual(["refused"])
})
