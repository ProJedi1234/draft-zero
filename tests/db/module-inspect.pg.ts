import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"

import { closeDb, migrateOnce, truncateAll } from "./harness"
import {
  fullManifestFixture,
  manifestFixture,
} from "@/lib/generation/engine/modules/fixtures"
import type { ModuleManifestInput } from "@/lib/generation/engine/modules/manifest"
import { moduleManifest } from "@/lib/generation/engine/modules/manifest"

const { NO_ORIGIN } = await import("@/lib/services/context")
const { createStory } = await import("@/lib/services/stories")
const modules = await import("@/lib/generation/engine/modules/service")
const inspect = await import("@/lib/generation/engine/modules/inspect")

beforeAll(migrateOnce)
beforeEach(truncateAll)
afterAll(closeDb)

async function story(): Promise<string> {
  const created = await createStory({ title: "Inspect fixture" }, NO_ORIGIN)
  if (!created.ok) throw Error(created.error)
  return created.data.id
}

function counter(overrides: Partial<ModuleManifestInput> = {}) {
  return manifestFixture({
    id: "counter",
    name: "Counter",
    permissions: ["state.read", "state.write", "narration.direct"],
    state: [{ key: "count", scope: "story", schema: { type: "integer" } }],
    tools: [
      {
        name: "bump",
        description: "Add to the count.",
        stages: ["input", "output"],
        permissions: ["state.read", "state.write"],
        parameters: {
          type: "object",
          properties: { by: { type: "integer", minimum: 1, maximum: 3 } },
          required: ["by"],
          additionalProperties: false,
        },
        handler: { kind: "builtin", name: "state.adjust" },
        config: { key: "count" },
      },
    ],
    hooks: [
      {
        id: "tally",
        event: "turn.afterWrite",
        target: { kind: "tool", tool: "bump" },
        permissions: ["state.read", "state.write"],
        arguments: { by: 1 },
        required: true,
      },
    ],
    ...overrides,
  })
}

test("the overview reports script tools as unbound without a host", async () => {
  const storyId = await story()
  await modules.installModule(
    { storyId, manifest: manifestFixture({ id: "core-state" }) },
    NO_ORIGIN
  )
  expect(
    (
      await modules.installModule(
        { storyId, manifest: fullManifestFixture() },
        NO_ORIGIN
      )
    ).ok
  ).toBe(true)
  const overview = await inspect.inspectStoryModules(storyId)
  if (!overview.ok) throw Error(overview.error)
  expect(overview.data.engineEnabled).toBe(false)
  expect(overview.data.active).toEqual(["core-state", "inventory"])
  expect(overview.data.bound).toEqual(["core-state", "inventory"])
  expect(overview.data.issues.map((i) => [i.kind, i.part])).toEqual([
    ["script_unavailable", { tool: "inventory_list" }],
    ["unbound_target", { hook: "tally" }],
  ])
  expect(await inspect.inspectStoryModules("missing")).toMatchObject({
    ok: false,
    code: "not_found",
  })
})

test("a dry run stages calls and hooks but commits nothing", async () => {
  const storyId = await story()
  const run = await inspect.dryRunModuleTurn({
    storyId,
    candidate: moduleManifest.parse(counter()),
    calls: [
      { tool: "counter__bump", stage: "input", args: { by: 2 } },
      { tool: "counter__bump", stage: "input", args: { by: 9 } },
      { tool: "counter__missing", stage: "output" },
    ],
    passage: "The bell rang.",
  })
  if (!run.ok) throw Error(run.error)
  const report = run.data
  expect(report.wouldRefuse).toBeNull()
  expect(report.tools).toEqual([
    { name: "counter__bump", stages: ["input", "output"] },
  ])
  expect(report.steps.map((s) => [s.step, s.ok])).toEqual([
    ["turn.start", true],
    ["call counter__bump", true],
    ["call counter__bump", false],
    ["narration", true],
    ["call counter__missing", false],
    ["turn.finish", true],
  ])
  expect(report.steps[2].result).toContain("at most 3")
  expect(report.ready).toBe(true)
  expect(report.changes).toEqual([
    {
      owner: "counter",
      address: { scope: "story", key: "count" },
      after: {
        owner: "counter",
        address: { scope: "story", key: "count" },
        value: 3,
      },
    },
  ])

  const state = await inspect.readStoryEngineState(storyId)
  expect(state).toEqual({ ok: true, data: { modules: [], cells: [] } })
})

test("a dry run reports a write the service would refuse and a failed required hook", async () => {
  const storyId = await story()
  const refused = await inspect.dryRunModuleTurn({
    storyId,
    candidate: moduleManifest.parse(
      counter({ dependencies: { "core-state": "^1.0.0" } })
    ),
    calls: [],
  })
  expect(refused.ok && refused.data.wouldRefuse).toBe(
    "counter needs core-state ^1.0.0, which is not installed."
  )
  expect(
    (await modules.installModule({ storyId, manifest: counter() }, NO_ORIGIN))
      .ok
  ).toBe(true)
  const blocked = await inspect.dryRunModuleTurn({
    storyId,
    candidate: moduleManifest.parse(
      counter({
        tools: [
          {
            ...counter().tools![0],
            when: { key: "count", scope: "story", present: true },
          },
        ],
      })
    ),
    calls: [],
    passage: "The bell rang.",
  })
  if (!blocked.ok) throw Error(blocked.error)
  expect(blocked.data.wouldRefuse).toBeNull()
  expect(blocked.data.ready).toBe(false)
  expect(blocked.data.blocked).toContain("counter hook tally")
  expect(blocked.data.diagnostics.map((d) => d.kind)).toEqual([
    "required_failed",
  ])
  expect(blocked.data.changes).toEqual([])
})

test("passage rounds come from the run's ledger ids, or from a window without them", async () => {
  const storyId = await story()
  const { generationCalls, storyEntries } = await import("@/lib/db/schema")
  const db = await (await import("./harness")).getDb()
  const at = (s: number) =>
    new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString()
  const entry = (id: string, position: number, s: number) => ({
    id,
    storyId,
    position,
    source: "generated" as const,
    text: id,
    variantGroupId: id,
    createdAt: at(s),
  })
  await db.insert(storyEntries).values([entry("p0", 0, 10), entry("p1", 1, 30)])
  const call = (id: string, s: number, storyEntryId: string | null = null) => ({
    id,
    storyId,
    storyEntryId,
    requestKind: "continue" as const,
    modelId: "m",
    status: "ok" as const,
    createdAt: at(s),
  })
  await db.insert(generationCalls).values([
    call("before", 5),
    call("failed-attempt", 15),
    // Stamped for a run that never published: never this passage's round.
    { ...call("other-run", 17), role: "agent" as const, runId: "run-x" },
    call("input", 20),
    call("narrator", 21, "p1"),
    call("output", 25),
    call("after", 40),
  ])

  const window = await inspect.readPassageTurn(storyId, 1)
  if (!window.ok) throw Error(window.error)
  expect(window.data.attribution).toBe("window")
  expect(window.data.rounds.map((r) => [r.id, r.role])).toEqual([
    ["failed-attempt", "unlinked"],
    ["input", "unlinked"],
    ["narrator", "narrator"],
    ["output", "unlinked"],
  ])

  const exact = await inspect.readPassageTurn(storyId, 1, (id) =>
    id === "p1"
      ? [
          { id: "input", role: "agent" },
          { id: "narrator", role: "narrator" },
          { id: "output", role: "agent" },
        ]
      : undefined
  )
  if (!exact.ok) throw Error(exact.error)
  expect(exact.data.attribution).toBe("exact")
  expect(exact.data.rounds.map((r) => [r.id, r.role])).toEqual([
    ["input", "agent"],
    ["narrator", "narrator"],
    ["output", "agent"],
  ])
})

test("after its trace is gone, a passage's rounds are the agent rows stamped with its run", async () => {
  const storyId = await story()
  const { generationCalls, storyEntries } = await import("@/lib/db/schema")
  const db = await (await import("./harness")).getDb()
  const at = (s: number) =>
    new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString()
  await db.insert(storyEntries).values({
    id: "run-1",
    storyId,
    position: 0,
    source: "generated",
    text: "Engine passage.",
    variantGroupId: "run-1",
    createdAt: at(30),
  })
  const call = (
    id: string,
    s: number,
    extra: { storyEntryId?: string; runId?: string } = {}
  ) => ({
    id,
    storyId,
    requestKind: "continue" as const,
    modelId: "m",
    status: "ok" as const,
    createdAt: at(s),
    ...(extra.runId ? { role: "agent" as const, runId: extra.runId } : {}),
    storyEntryId: extra.storyEntryId ?? null,
  })
  await db
    .insert(generationCalls)
    .values([
      call("lost-attempt", 10, { runId: "run-0" }),
      call("input", 20, { runId: "run-1" }),
      call("narrator", 21, { storyEntryId: "run-1" }),
      call("output", 25, { runId: "run-1" }),
    ])

  const turn = await inspect.readPassageTurn(storyId, 0)
  if (!turn.ok) throw Error(turn.error)
  expect(turn.data.attribution).toBe("exact")
  expect(turn.data.rounds.map((r) => [r.id, r.role])).toEqual([
    ["input", "agent"],
    ["narrator", "narrator"],
    ["output", "agent"],
  ])
})

test("a cancelled dry run runs no script, finish hooks included", async () => {
  const storyId = await story()
  const ran: string[] = []
  const stopped = new AbortController()
  stopped.abort()
  const run = await inspect.dryRunModuleTurn({
    storyId,
    candidate: moduleManifest.parse(
      manifestFixture({
        id: "late",
        name: "Late",
        resources: [
          { path: "end.js", mediaType: "text/plain", content: "end" },
        ],
        scripts: [
          {
            id: "end",
            runtime: "javascript",
            entry: "end.js",
            permissions: [],
          },
        ],
        hooks: [
          {
            id: "closing",
            event: "turn.finish",
            target: { kind: "script", script: "end" },
            permissions: [],
          },
        ],
      })
    ),
    calls: [],
    scripts: {
      async run({ script }) {
        ran.push(script)
        return { result: "" }
      },
    },
    signal: stopped.signal,
  })
  if (!run.ok) throw Error(run.error)
  expect(run.data.bound).toEqual(["late"])
  expect(ran).toEqual([])
})
