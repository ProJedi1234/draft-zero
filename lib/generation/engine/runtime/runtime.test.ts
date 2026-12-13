import { expect, test } from "bun:test"

import type { TurnProgress } from "@/lib/story/turn-progress"
import { trackTurn } from "../progress"
import { manifestFixture } from "../modules/fixtures"
import { moduleManifest, type ModuleManifestInput } from "../modules/manifest"
import { resolveModules } from "../modules/resolve"
import { createStateOverlay } from "../state/overlay"
import { runEngineTurn } from "../turn"
import {
  RequiredOperationError,
  type AgentCall,
  type AgentRound,
} from "../types"
import {
  BuiltinRefusal,
  createBuiltinRegistry,
  DEFAULT_BUILTINS,
  prepareModuleRuntime,
  type BuiltinDefinition,
  type ModuleRuntime,
  type OpenModuleRuntimeInput,
  type PrepareModuleRuntimeInput,
  type ScriptHost,
} from "."
import { z } from "zod"

const EMPTY = { type: "object", properties: {}, additionalProperties: false }

function mod(id: string, extra: Partial<ModuleManifestInput> = {}) {
  return {
    enabled: true,
    manifest: moduleManifest.parse(
      manifestFixture({ id, version: "1.0.0", name: id, ...extra })
    ),
  }
}

const gold = {
  key: "gold",
  scope: "story" as const,
  schema: { type: "integer", minimum: 0 },
}

function bank(extra: Partial<ModuleManifestInput> = {}) {
  return mod("bank", {
    description: "Tracks the player's coins.",
    permissions: ["state.read", "state.write", "events.emit"],
    state: [gold],
    skills: [{ id: "coins", name: "Coins", markdown: "Pay before you buy." }],
    tools: [
      {
        name: "earn",
        description: "Add coins.",
        stages: ["input", "output"],
        parameters: {
          type: "object",
          properties: { by: { type: "integer", minimum: -100, maximum: 100 } },
          required: ["by"],
          additionalProperties: false,
        },
        permissions: ["state.read", "state.write"],
        handler: { kind: "builtin", name: "state.adjust" },
        config: { key: "gold", min: 0 },
      },
      {
        name: "balance",
        description: "Read coins.",
        stages: ["input"],
        parameters: EMPTY,
        permissions: ["state.read"],
        handler: { kind: "builtin", name: "state.read" },
      },
    ],
    ...extra,
  })
}

function setup(
  installed: ReturnType<typeof mod>[],
  options: Omit<PrepareModuleRuntimeInput, "resolution"> & {
    limits?: Parameters<
      ReturnType<typeof prepareModuleRuntime>["open"]
    >[0]["limits"]
    skillLimits?: Parameters<
      ReturnType<typeof prepareModuleRuntime>["open"]
    >[0]["skillLimits"]
    signal?: AbortSignal
    observer?: OpenModuleRuntimeInput["observer"]
  } = {}
) {
  const { limits, skillLimits, signal, observer, ...prepare } = options
  const prepared = prepareModuleRuntime({
    resolution: resolveModules(installed),
    ...prepare,
  })
  const state = createStateOverlay({
    fields: prepared.stateFields,
    base: [],
    entities: new Map(),
  })
  const runtime = prepared.open({
    state,
    storyId: "story",
    runId: "run",
    signal: signal ?? new AbortController().signal,
    limits,
    skillLimits,
    observer,
  })
  return { prepared, state, runtime }
}

let callCount = 0
async function call(
  runtime: ModuleRuntime,
  name: string,
  args: Record<string, unknown> = {},
  signal = new AbortController().signal,
  stage: "input" | "output" = "input"
) {
  const tool = runtime.tools().find((t) => t.definition.function.name === name)
  if (!tool) throw new Error(`${name} is not offered`)
  return tool.execute(args, { stage, signal, callId: `c${++callCount}` })
}

const story = (state: ReturnType<typeof setup>["state"], moduleId = "bank") =>
  state.forModule(moduleId).read()

function registryWith(...extra: BuiltinDefinition<never>[]) {
  return createBuiltinRegistry([...DEFAULT_BUILTINS.values(), ...extra])
}

test("adapts a module into one namespaced skill and its state fields", async () => {
  const { prepared, runtime } = setup([bank()])
  expect(prepared.modules).toEqual(["bank"])
  expect(prepared.issues).toEqual([])
  expect(
    prepared.stateFields.map(({ scope, key, moduleId }) => [
      scope,
      key,
      moduleId,
    ])
  ).toEqual([["story", "gold", "bank"]])
  expect(runtime.index()).toContain("- bank: Tracks the player's coins.")

  const loaded = await call(runtime, "skill_load", { skill: "bank" })
  expect(loaded).toContain("Pay before you buy.")
  expect(loaded).toContain("bank__earn [input, output]")
  expect(runtime.tools().map((t) => t.definition.function.name)).toEqual([
    "skill_search",
    "skill_load",
    "skill_reference",
    "bank__earn",
    "bank__balance",
  ])
})

test("drops tools the server cannot bind and explains each", () => {
  const { prepared } = setup([
    bank({
      tools: [
        {
          name: "a",
          description: "d",
          stages: ["input"],
          parameters: EMPTY,
          permissions: [],
          handler: { kind: "builtin", name: "nope" },
        },
        {
          name: "b",
          description: "d",
          stages: ["input"],
          parameters: EMPTY,
          permissions: ["state.write"],
          handler: { kind: "builtin", name: "state.set" },
          config: { key: "silver" },
        },
        {
          name: "c",
          description: "d",
          stages: ["input"],
          parameters: EMPTY,
          permissions: [],
          handler: { kind: "builtin", name: "state.set" },
          config: { key: "gold" },
        },
      ],
    }),
  ])
  expect(prepared.issues.map((i) => [i.kind, i.part])).toEqual([
    ["unknown_builtin", { tool: "a" }],
    ["invalid_config", { tool: "b" }],
    ["missing_permission", { tool: "c" }],
  ])
  expect(prepared.modules).toEqual(["bank"])
})

test("blocks a module whose required hook cannot bind, and its dependents", () => {
  const script = {
    resources: [
      { path: "s.js", mediaType: "text/plain" as const, content: "" },
    ],
    scripts: [{ id: "s", runtime: "javascript" as const, entry: "s.js" }],
    hooks: [
      {
        id: "h",
        event: "turn.start" as const,
        target: { kind: "script" as const, script: "s" },
        required: true,
      },
    ],
  }
  const { prepared } = setup([
    mod("base", script),
    mod("top", { dependencies: { base: "*" } }),
  ])
  expect(prepared.modules).toEqual([])
  expect(prepared.stateFields).toEqual([])
  expect(prepared.issues.map((i) => [i.moduleId, i.kind])).toEqual([
    ["base", "script_unavailable"],
    ["base", "required_hook_unbound"],
    ["top", "inactive_dependency"],
  ])
})

test("stages a successful call's effects and clamps through the builtin", async () => {
  const { runtime, state } = setup([bank()])
  await call(runtime, "skill_load", { skill: "bank" })
  expect(JSON.parse(await call(runtime, "bank__earn", { by: 5 }))).toEqual({
    key: "gold",
    before: 0,
    after: 5,
  })
  expect(JSON.parse(await call(runtime, "bank__earn", { by: -9 }))).toEqual({
    key: "gold",
    before: 5,
    after: 0,
  })
  expect(story(state)).toEqual([
    { address: { scope: "story", key: "gold" }, value: 0 },
  ])
  expect(JSON.parse(await call(runtime, "bank__balance"))).toEqual({
    cells: [{ scope: "story", key: "gold", value: 0 }],
  })
})

test("discards a refused call's partial effects", async () => {
  const half: BuiltinDefinition<undefined> = {
    name: "test.half",
    description: "Stages, then declines.",
    permissions: ["state.write"],
    config: z.undefined(),
    execute({ state }) {
      state.stage([
        { type: "set", address: { scope: "story", key: "gold" }, value: 9 },
      ])
      throw new BuiltinRefusal("The merchant is closed.")
    },
  }
  const { runtime, state } = setup(
    [
      bank({
        tools: [
          {
            name: "half",
            description: "d",
            stages: ["input"],
            parameters: EMPTY,
            permissions: ["state.write"],
            handler: { kind: "builtin", name: "test.half" },
          },
        ],
      }),
    ],
    { registry: registryWith(half as BuiltinDefinition<never>) }
  )
  await call(runtime, "skill_load", { skill: "bank" })
  expect(JSON.parse(await call(runtime, "bank__half"))).toEqual({
    error: "The merchant is closed.",
  })
  expect(story(state)).toEqual([])
})

test("stages nothing from a call that times out or is stopped mid-flight", async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const slow: BuiltinDefinition<undefined> = {
    name: "test.slow",
    description: "Stages, then waits.",
    permissions: ["state.write"],
    config: z.undefined(),
    async execute({ state }) {
      state.stage([
        { type: "set", address: { scope: "story", key: "gold" }, value: 7 },
      ])
      await gate
      return "done"
    },
  }
  const { runtime, state } = setup(
    [
      bank({
        tools: [
          {
            name: "slow",
            description: "d",
            stages: ["input"],
            parameters: EMPTY,
            permissions: ["state.write"],
            handler: { kind: "builtin", name: "test.slow" },
          },
        ],
      }),
    ],
    {
      registry: registryWith(slow as BuiltinDefinition<never>),
      skillLimits: { timeoutMs: 20 },
    }
  )
  await call(runtime, "skill_load", { skill: "bank" })
  expect(JSON.parse(await call(runtime, "bank__slow"))).toEqual({
    error: "The tool timed out.",
  })
  release()
  await Bun.sleep(5)
  expect(story(state)).toEqual([])

  const stop = new AbortController()
  const pending = call(runtime, "bank__slow", {}, stop.signal)
  stop.abort(new Error("stopped"))
  await expect(pending).rejects.toThrow("stopped")
  expect(story(state)).toEqual([])
})

function emitter(required: boolean, subscriberTool = "earn") {
  const shop = mod("shop", {
    permissions: ["events.emit"],
    tools: [
      {
        name: "buy",
        description: "Buy an item.",
        stages: ["input"],
        parameters: {
          type: "object",
          properties: { price: { type: "integer", minimum: 0, maximum: 100 } },
          required: ["price"],
          additionalProperties: false,
        },
        permissions: ["events.emit"],
        handler: { kind: "builtin", name: "events.emit" },
        config: { topic: "shop.bought" },
      },
    ],
  })
  const ledger = bank({
    hooks: [
      {
        id: "charge",
        event: "module.event",
        topic: "shop.bought",
        from: "shop",
        target: { kind: "tool", tool: subscriberTool },
        arguments: { by: -3 },
        permissions: ["state.read", "state.write"],
        required,
      },
    ],
  })
  return [shop, ledger]
}

test("delivers an event to a subscriber inside the emitting call's transaction", async () => {
  const { runtime, state } = setup(emitter(false))
  await call(runtime, "skill_load", { skill: "shop" })
  expect(JSON.parse(await call(runtime, "shop__buy", { price: 3 }))).toEqual({
    emitted: "shop.bought",
  })
  // gold starts at 0 and the bank clamps to its minimum.
  expect(story(state)).toEqual([
    { address: { scope: "story", key: "gold" }, value: 0 },
  ])
})

test("a declining required subscriber discards the emitting call and fails the turn", async () => {
  const refuse: BuiltinDefinition<undefined> = {
    name: "test.refuse",
    description: "Declines after staging.",
    permissions: ["state.write"],
    config: z.undefined(),
    execute({ state }) {
      state.stage([
        { type: "set", address: { scope: "story", key: "gold" }, value: 1 },
      ])
      throw new BuiltinRefusal("Insufficient funds.")
    },
  }
  const registry = registryWith(refuse as BuiltinDefinition<never>)
  const ledger = (required: boolean) =>
    bank({
      tools: [
        {
          name: "refuse",
          description: "d",
          stages: ["input"],
          parameters: {
            type: "object",
            properties: { by: { type: "integer" } },
            additionalProperties: false,
          },
          permissions: ["state.write"],
          handler: { kind: "builtin", name: "test.refuse" },
        },
      ],
      hooks: [
        {
          id: "charge",
          event: "module.event",
          topic: "shop.bought",
          target: { kind: "tool", tool: "refuse" },
          arguments: { by: -3 },
          permissions: ["state.write"],
          required,
        },
      ],
    })
  const [shop] = emitter(false)
  const strict = setup([shop, ledger(true)], { registry })
  await call(strict.runtime, "skill_load", { skill: "shop" })
  await expect(
    call(strict.runtime, "shop__buy", { price: 3 })
  ).rejects.toBeInstanceOf(RequiredOperationError)
  expect(story(strict.state)).toEqual([])
  await strict.runtime.finish({ status: "failed" })
  expect(strict.runtime.readiness()).toEqual({
    ready: false,
    reason: "bank hook charge: Insufficient funds.",
  })

  // The same failure in an optional subscriber keeps the emitter and records it.
  const optional = setup([shop, ledger(false)], { registry })
  await call(optional.runtime, "skill_load", { skill: "shop" })
  expect(
    JSON.parse(await call(optional.runtime, "shop__buy", { price: 3 }))
  ).toEqual({ emitted: "shop.bought" })
  expect(optional.runtime.diagnostics()).toEqual([
    {
      moduleId: "bank",
      kind: "hook_failed",
      hook: "charge",
      message: "Insufficient funds.",
    },
  ])
})

test("bounds the events a turn may emit", async () => {
  const { runtime } = setup(emitter(false), { limits: { maxEvents: 1 } })
  await call(runtime, "skill_load", { skill: "shop" })
  await call(runtime, "shop__buy", { price: 1 })
  expect(JSON.parse(await call(runtime, "shop__buy", { price: 1 }))).toEqual({
    error: "Modules have emitted their events for this turn.",
  })
})

function hooked(
  event: "turn.start" | "turn.beforeWrite" | "turn.afterWrite" | "turn.finish",
  tool: string,
  extra: Record<string, unknown> = {}
) {
  return {
    id: `on-${event.split(".")[1].toLowerCase()}`,
    event,
    target: { kind: "tool" as const, tool },
    ...extra,
  }
}

test("a failed required beforeWrite hook stops narration before it starts", async () => {
  const { runtime } = setup(
    [
      bank({
        hooks: [
          hooked("turn.beforeWrite", "earn", {
            arguments: { by: 1 },
            permissions: ["state.read", "state.write"],
            required: true,
          }),
        ],
      }),
    ],
    { grants: ["state.read"] }
  )
  // The hook needs state.write, which this run does not grant.
  expect(runtime.modules).toEqual([])

  const declined: BuiltinDefinition<undefined> = {
    name: "test.no",
    description: "Always declines.",
    permissions: [],
    config: z.undefined(),
    execute() {
      throw new BuiltinRefusal("Roll for initiative first.")
    },
  }
  const strict = setup(
    [
      bank({
        tools: [
          {
            name: "gate",
            description: "d",
            stages: ["input"],
            parameters: EMPTY,
            permissions: [],
            handler: { kind: "builtin", name: "test.no" },
          },
        ],
        hooks: [hooked("turn.beforeWrite", "gate", { required: true })],
      }),
    ],
    { registry: registryWith(declined as BuiltinDefinition<never>) }
  )
  let wrote = false
  const write = strict.runtime.write(async () => {
    wrote = true
    return "prose"
  })
  await expect(write()).rejects.toBeInstanceOf(RequiredOperationError)
  expect(wrote).toBe(false)
})

test("narration.direct hooks add to the direction and afterWrite hooks see the passage", async () => {
  const seen: (string | undefined)[] = []
  const note: BuiltinDefinition<undefined> = {
    name: "test.note",
    description: "Echoes.",
    permissions: [],
    config: z.undefined(),
    execute: ({ passage }) => {
      seen.push(passage)
      return "Mention the coin purse."
    },
  }
  const { runtime } = setup(
    [
      bank({
        permissions: ["state.read", "state.write", "narration.direct"],
        tools: [
          {
            name: "note",
            description: "d",
            stages: ["input", "output"],
            parameters: EMPTY,
            permissions: [],
            handler: { kind: "builtin", name: "test.note" },
          },
        ],
        hooks: [
          hooked("turn.beforeWrite", "note", {
            permissions: ["narration.direct"],
          }),
          hooked("turn.afterWrite", "note"),
        ],
      }),
    ],
    { registry: registryWith(note as BuiltinDefinition<never>) }
  )
  let direction: string | undefined
  const passage = await runtime.write(async (d) => {
    direction = d
    return "The purse jingles."
  })("Keep it short.")
  expect(passage).toBe("The purse jingles.")
  expect(direction).toBe("Keep it short.\n\nMention the coin purse.")
  expect(seen).toEqual([undefined, "The purse jingles."])
})

test("finish seals the runtime and gates readiness", async () => {
  const { runtime, state } = setup([
    bank({
      hooks: [
        hooked("turn.finish", "earn", {
          arguments: { by: 2 },
          permissions: ["state.read", "state.write"],
        }),
      ],
    }),
  ])
  await call(runtime, "skill_load", { skill: "bank" })
  expect(runtime.readiness()).toEqual({
    ready: false,
    reason: "The module runtime has not finished the turn.",
  })
  await Promise.all([
    runtime.finish({ status: "completed" }),
    runtime.finish({ status: "completed" }),
  ])
  expect(story(state)).toEqual([
    { address: { scope: "story", key: "gold" }, value: 2 },
  ])
  expect(runtime.readiness()).toEqual({ ready: true })
  expect(runtime.tools()).toEqual([])
})

test("finish hooks observe Stop but stage nothing new", async () => {
  const stop = new AbortController()
  const statuses: unknown[] = []
  const watch: BuiltinDefinition<undefined> = {
    name: "test.watch",
    description: "Records the status and writes.",
    permissions: ["state.write"],
    config: z.undefined(),
    execute({ event, state }) {
      statuses.push(event?.payload)
      state.stage([
        { type: "set", address: { scope: "story", key: "gold" }, value: 9 },
      ])
      return "ok"
    },
  }
  const { runtime, state } = setup(
    [
      bank({
        tools: [
          {
            name: "watch",
            description: "d",
            stages: ["output"],
            parameters: EMPTY,
            permissions: ["state.write"],
            handler: { kind: "builtin", name: "test.watch" },
          },
        ],
        hooks: [
          hooked("turn.finish", "watch", {
            permissions: ["state.write"],
            required: true,
          }),
        ],
      }),
    ],
    {
      signal: stop.signal,
      registry: registryWith(watch as BuiltinDefinition<never>),
    }
  )
  stop.abort()
  await runtime.finish({ status: "stopped" })
  expect(statuses).toEqual([{ status: "stopped" }])
  expect(story(state)).toEqual([])
  expect(runtime.readiness()).toEqual({ ready: true })
})

test("a tool call that outlives finish stages nothing", async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const slow: BuiltinDefinition<undefined> = {
    name: "test.late",
    description: "Waits.",
    permissions: ["state.write"],
    config: z.undefined(),
    async execute({ state }) {
      state.stage([
        { type: "set", address: { scope: "story", key: "gold" }, value: 4 },
      ])
      await gate
      return "late"
    },
  }
  const { runtime, state } = setup(
    [
      bank({
        tools: [
          {
            name: "late",
            description: "d",
            stages: ["input"],
            parameters: EMPTY,
            permissions: ["state.write"],
            handler: { kind: "builtin", name: "test.late" },
          },
        ],
      }),
    ],
    { registry: registryWith(slow as BuiltinDefinition<never>) }
  )
  await call(runtime, "skill_load", { skill: "bank" })
  const pending = call(runtime, "bank__late")
  await Bun.sleep(1)
  await runtime.finish({ status: "completed" })
  release()
  expect(JSON.parse(await pending)).toEqual({ error: "The turn has finished." })
  expect(story(state)).toEqual([])
  expect(runtime.diagnostics().map((d) => d.kind)).toEqual(["call_discarded"])
})

test("offers tools only while their state conditions hold", async () => {
  const { runtime } = setup([
    bank({
      state: [{ key: "open", scope: "module", schema: { type: "boolean" } }],
      tools: [
        {
          name: "open",
          description: "d",
          stages: ["input"],
          parameters: {
            type: "object",
            properties: { value: { type: "boolean" } },
            required: ["value"],
            additionalProperties: false,
          },
          permissions: ["state.write"],
          handler: { kind: "builtin", name: "state.set" },
          config: { key: "open" },
        },
        {
          name: "trade",
          description: "d",
          stages: ["input"],
          parameters: EMPTY,
          permissions: ["state.read"],
          handler: { kind: "builtin", name: "dice.roll" },
          when: { key: "open", equals: true },
        },
        {
          name: "close",
          description: "d",
          stages: ["input"],
          parameters: EMPTY,
          permissions: ["state.read", "state.write"],
          handler: { kind: "builtin", name: "state.delete" },
          config: { key: "open" },
        },
      ],
    }),
  ])
  await call(runtime, "skill_load", { skill: "bank" })
  const names = () =>
    runtime
      .tools()
      .map((t) => t.definition.function.name)
      .filter((n) => n.startsWith("bank__"))
  expect(names()).toEqual(["bank__open"])
  await call(runtime, "bank__open", { value: true })
  expect(names()).toEqual(["bank__open", "bank__trade", "bank__close"])
  await call(runtime, "bank__close")
  expect(names()).toEqual(["bank__open"])

  // A tool offered at the start of a round is admitted again when it runs.
  await call(runtime, "bank__open", { value: true })
  const trade = runtime
    .tools()
    .find((t) => t.definition.function.name === "bank__trade")!
  await call(runtime, "bank__close")
  expect(
    JSON.parse(
      await trade.execute(
        {},
        { stage: "input", signal: new AbortController().signal, callId: "late" }
      )
    )
  ).toEqual({
    error: "trade is not available right now.",
  })
})

test("a state condition needs state.read, and offers read only what the tool may", () => {
  const { prepared } = setup([
    bank({
      state: [{ key: "open", scope: "module", schema: { type: "boolean" } }],
      tools: [
        {
          name: "trade",
          description: "d",
          stages: ["input"],
          parameters: EMPTY,
          permissions: [],
          handler: { kind: "builtin", name: "dice.roll" },
          when: { key: "open" },
        },
      ],
    }),
  ])
  expect(prepared.issues.map((i) => [i.kind, i.message])).toEqual([
    [
      "missing_permission",
      "Tool trade must list state.read to use dice.roll with a condition.",
    ],
  ])
  const peek: BuiltinDefinition<undefined> = {
    name: "test.peek",
    description: "Reads state to decide.",
    permissions: [],
    config: z.undefined(),
    available: () => true,
    execute: () => "",
  }
  expect(() => registryWith(peek as BuiltinDefinition<never>)).toThrow(
    "without state.read"
  )
})

test("dice rolls repeat for the same run and call id", async () => {
  const roller = () =>
    setup([
      mod("dice", {
        tools: [
          {
            name: "roll",
            description: "d",
            stages: ["input"],
            parameters: EMPTY,
            permissions: [],
            handler: { kind: "builtin", name: "dice.roll" },
            config: { sides: 6, count: 3 },
          },
        ],
      }),
    ]).runtime
  const results = await Promise.all(
    [roller(), roller()].map(async (runtime) => {
      await runtime
        .tools()
        .find((t) => t.definition.function.name === "skill_load")!
        .execute(
          { skill: "dice" },
          {
            stage: "input",
            signal: new AbortController().signal,
            callId: "load",
          }
        )
      return runtime
        .tools()
        .find((t) => t.definition.function.name === "dice__roll")!
        .execute(
          {},
          {
            stage: "input",
            signal: new AbortController().signal,
            callId: "same",
          }
        )
    })
  )
  expect(results[0]).toBe(results[1])
  expect(JSON.parse(results[0] as string).rolls).toHaveLength(3)
})

test("a script host plugs in through the same transaction and permission checks", async () => {
  const runs: string[] = []
  const host: ScriptHost = {
    async run({ script, source, args }) {
      runs.push(`${script}:${source}:${JSON.stringify(args)}`)
      return {
        result: "scripted",
        ops: [
          { type: "set", address: { scope: "story", key: "gold" }, value: 11 },
        ],
      }
    },
  }
  const scripted = bank({
    resources: [{ path: "tick.js", mediaType: "text/plain", content: "tick" }],
    scripts: [
      {
        id: "tick",
        runtime: "javascript",
        entry: "tick.js",
        permissions: ["state.write"],
      },
    ],
    tools: [
      {
        name: "tick",
        description: "d",
        stages: ["input"],
        parameters: EMPTY,
        permissions: ["state.write"],
        handler: { kind: "script", script: "tick" },
      },
    ],
  })
  expect(setup([scripted]).prepared.issues.map((i) => i.kind)).toEqual([
    "script_unavailable",
  ])

  const { runtime, state } = setup([scripted], { scripts: host })
  await call(runtime, "skill_load", { skill: "bank" })
  expect(await call(runtime, "bank__tick")).toBe("scripted")
  expect(runs).toEqual(["tick:tick:{}"])
  expect(story(state)).toEqual([
    { address: { scope: "story", key: "gold" }, value: 11 },
  ])

  // The script's own declaration caps the tool.
  const capped = bank({
    resources: scripted.manifest.resources,
    scripts: [
      { id: "tick", runtime: "javascript", entry: "tick.js", permissions: [] },
    ],
    tools: scripted.manifest.tools,
  })
  const narrow = setup([capped], { scripts: host })
  await call(narrow.runtime, "skill_load", { skill: "bank" })
  expect(JSON.parse(await call(narrow.runtime, "bank__tick"))).toEqual({
    error: "This call may not write state.",
  })
  expect(story(narrow.state)).toEqual([])
})

test("runs a module turn end to end through runEngineTurn", async () => {
  const { runtime, state } = setup([bank()])
  const plan: AgentCall[][] = [
    [{ id: "1", name: "skill_load", arguments: '{"skill":"bank"}' }],
    [{ id: "2", name: "bank__earn", arguments: '{"by":4}' }],
    [{ id: "3", name: "story_write", arguments: "{}" }],
    [],
  ]
  const round: AgentRound = async () => ({
    text: null,
    calls: plan.shift() ?? [],
  })
  await runtime.start()
  const passage = await runEngineTurn({
    messages: [{ role: "user", content: runtime.index() }],
    round,
    signal: new AbortController().signal,
    tools: runtime.tools,
    write: runtime.write(async () => "You count four coins."),
  })
  await runtime.finish({ status: "completed", passage })
  expect(passage).toBe("You count four coins.")
  expect(story(state)).toEqual([
    { address: { scope: "story", key: "gold" }, value: 4 },
  ])
  expect(runtime.readiness()).toEqual({ ready: true })
})

test("hook permissions are a ceiling, not a union with the target's", () => {
  const { prepared } = setup([
    bank({ hooks: [hooked("turn.finish", "earn", { arguments: { by: 1 } })] }),
  ])
  expect(prepared.issues.map((i) => [i.kind, i.message])).toEqual([
    [
      "missing_permission",
      "Hook on-finish must list state.read, state.write to run earn.",
    ],
  ])
})

test("a lifecycle hook runs its tool in a fixed stage the tool must declare", () => {
  const { prepared } = setup([
    bank({
      hooks: [
        hooked("turn.afterWrite", "balance", { permissions: ["state.read"] }),
      ],
    }),
  ])
  expect(prepared.issues.map((i) => i.kind)).toEqual(["stage_mismatch"])
})

function gated(required: boolean) {
  return bank({
    state: [
      gold,
      { key: "paid", scope: "module", schema: { type: "boolean" } },
    ],
    tools: [
      {
        name: "pay",
        description: "d",
        stages: ["input"],
        parameters: {
          type: "object",
          properties: { value: { type: "boolean" } },
          required: ["value"],
          additionalProperties: false,
        },
        permissions: ["state.write"],
        handler: { kind: "builtin", name: "state.set" },
        config: { key: "paid" },
      },
      {
        name: "check",
        description: "d",
        stages: ["input"],
        parameters: EMPTY,
        permissions: ["state.read"],
        handler: { kind: "builtin", name: "state.read" },
        config: { keys: ["paid"] },
        when: { key: "paid", equals: true },
      },
    ],
    hooks: [
      hooked("turn.beforeWrite", "check", {
        permissions: ["state.read"],
        required,
      }),
    ],
  })
}

test("a required hook's state condition gates narration", async () => {
  const { runtime } = setup([gated(true)])
  let writes = 0
  const write = runtime.write(async () => {
    writes++
    return "prose"
  })
  await expect(write()).rejects.toThrow(
    "bank hook on-beforewrite: check is not available right now."
  )
  expect(writes).toBe(0)

  await runtime.finish({ status: "failed" })
  expect(runtime.readiness().ready).toBe(false)

  const paid = setup([gated(true)])
  await call(paid.runtime, "skill_load", { skill: "bank" })
  await call(paid.runtime, "bank__pay", { value: true })
  expect(await paid.runtime.write(async () => "prose")()).toBe("prose")
  await paid.runtime.finish({ status: "completed" })
  expect(paid.runtime.readiness()).toEqual({ ready: true })

  const optional = setup([gated(false)])
  expect(await optional.runtime.write(async () => "prose")()).toBe("prose")
  expect(optional.runtime.diagnostics().map((d) => d.kind)).toEqual([
    "hook_failed",
  ])
})

test("required hooks fail closed when the hook budget is spent", async () => {
  const { runtime } = setup([gated(true)], { limits: { maxHookRuns: 0 } })
  await expect(runtime.write(async () => "prose")()).rejects.toThrow(
    "The hook budget is spent."
  )
})

test("required afterWrite and finish hooks block publication without throwing from finish", async () => {
  const declined: BuiltinDefinition<undefined> = {
    name: "test.no",
    description: "Always declines.",
    permissions: [],
    config: z.undefined(),
    execute() {
      throw new BuiltinRefusal("Not tallied.")
    },
  }
  const registry = registryWith(declined as BuiltinDefinition<never>)
  const manifest = (event: "turn.afterWrite" | "turn.finish") =>
    bank({
      tools: [
        {
          name: "tally",
          description: "d",
          stages: ["output"],
          parameters: EMPTY,
          permissions: [],
          handler: { kind: "builtin", name: "test.no" },
        },
      ],
      hooks: [hooked(event, "tally", { required: true })],
    })

  // Narration that never completes leaves the required afterWrite hook outstanding.
  const turn: TurnProgress = { runId: "run", userEntryId: null, steps: [] }
  const skipped = setup([manifest("turn.afterWrite")], {
    registry,
    observer: trackTurn(turn, [], () => {}),
  })
  await expect(
    skipped.runtime.write(async () => {
      throw new Error("stopped mid-stream")
    })()
  ).rejects.toThrow()
  await skipped.runtime.finish({ status: "stopped", passage: "partial" })
  expect(turn.steps[0]?.result).toContain("stopped")
  expect(turn.steps[0]?.failed).toBeUndefined()
  expect(skipped.runtime.readiness()).toEqual({
    ready: false,
    reason: "bank hook on-afterwrite: Narration ended before the hook ran.",
  })

  const after = setup([manifest("turn.afterWrite")], { registry })
  expect(await after.runtime.write(async () => "prose")()).toBe("prose")
  await after.runtime.finish({ status: "completed", passage: "prose" })
  expect(after.runtime.readiness()).toEqual({
    ready: false,
    reason: "bank hook on-afterwrite: Not tallied.",
  })

  const finish = setup([manifest("turn.finish")], { registry })
  await finish.runtime.finish({ status: "completed" })
  expect(finish.runtime.readiness()).toEqual({
    ready: false,
    reason: "bank hook on-finish: Not tallied.",
  })
})

test("required start hooks must run before the runtime is ready", async () => {
  const { runtime } = setup([
    bank({
      hooks: [
        hooked("turn.start", "balance", {
          permissions: ["state.read"],
          required: true,
        }),
      ],
    }),
  ])
  await runtime.finish({ status: "failed" })
  expect(runtime.readiness()).toEqual({
    ready: false,
    reason: "Required turn.start hooks did not run.",
  })
})

test("non-script resources become lazy references with stable, unique names", async () => {
  const { runtime } = setup([
    bank({
      skills: [
        {
          id: "file-data-items-json",
          name: "Clashing guide",
          markdown: "guide",
        },
      ],
      resources: [
        {
          path: "data/items.json",
          mediaType: "application/json",
          content: '{"rope":1}',
        },
        { path: "data/items-json", mediaType: "text/plain", content: "second" },
        { path: "s.js", mediaType: "text/plain", content: "secret source" },
      ],
      scripts: [{ id: "s", runtime: "javascript", entry: "s.js" }],
    }),
  ])
  const loaded = await call(runtime, "skill_load", { skill: "bank" })
  expect(loaded).toContain("- file-data-items-json: Clashing guide")
  expect(loaded).toContain("- file-data-items-json-2: data/items.json")
  expect(loaded).toContain("- file-data-items-json-3: data/items-json")
  expect(loaded).not.toContain("file-s-js")
  expect(
    await call(runtime, "skill_reference", {
      skill: "bank",
      reference: "file-data-items-json-2",
    })
  ).toBe('{"rope":1}')
})

test("a required event deadline blocks fallback and discards late state", async () => {
  const gate = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  const slow = {
    ...DEFAULT_BUILTINS.get("state.adjust")!,
    async execute(context: Parameters<BuiltinDefinition["execute"]>[0]) {
      await gate.promise
      context.state.stage([
        { type: "set", address: { scope: "story", key: "gold" }, value: 7 },
      ])
      done.resolve()
      return "late"
    },
  }
  const registry = new Map(DEFAULT_BUILTINS).set("state.adjust", slow)
  const { runtime, state } = setup(emitter(true), {
    registry,
    limits: { hookTimeoutMs: 5 },
  })
  await call(runtime, "skill_load", { skill: "shop" })
  await expect(call(runtime, "shop__buy", { price: 3 })).rejects.toBeInstanceOf(
    RequiredOperationError
  )
  let narrations = 0
  await expect(
    runtime.write(async () => {
      narrations++
      return "prose"
    })()
  ).rejects.toBeInstanceOf(RequiredOperationError)
  expect(narrations).toBe(0)
  await runtime.finish({ status: "failed" })
  expect(runtime.readiness().ready).toBe(false)
  gate.resolve()
  await done.promise
  expect(story(state)).toEqual([])
})

test("an optional beforeWrite emitter cannot bypass a timed-out required subscriber", async () => {
  const [shop, receiver] = emitter(true)
  shop.manifest.hooks.push(
    moduleManifest.parse({
      ...shop.manifest,
      hooks: [
        hooked("turn.beforeWrite", "buy", {
          permissions: ["events.emit"],
          arguments: { price: 3 },
        }),
      ],
    }).hooks[0]
  )
  const gate = Promise.withResolvers<void>()
  const registry = new Map(DEFAULT_BUILTINS)
  registry.set("state.adjust", {
    ...registry.get("state.adjust")!,
    execute: async () => {
      await gate.promise
      return "late"
    },
  })
  const { runtime } = setup([shop, receiver], {
    registry,
    limits: { hookTimeoutMs: 5 },
  })
  let wrote = false
  try {
    await expect(
      runtime.write(async () => {
        wrote = true
        return "prose"
      })()
    ).rejects.toBeInstanceOf(RequiredOperationError)
    expect(wrote).toBe(false)
  } finally {
    gate.resolve()
  }
})

test("a slow optional subscriber cannot hide a later required delivery", async () => {
  const [shop, receiver] = emitter(true)
  const slow = mod("ahead", {
    tools: [
      {
        name: "wait",
        description: "Wait.",
        stages: ["input"],
        parameters: EMPTY,
        handler: { kind: "builtin", name: "test.wait" },
      },
    ],
    hooks: [
      {
        id: "wait",
        event: "module.event",
        topic: "shop.bought",
        target: { kind: "tool", tool: "wait" },
      },
    ],
  })
  const gate = Promise.withResolvers<void>()
  const registry = new Map(DEFAULT_BUILTINS).set("test.wait", {
    name: "test.wait",
    description: "Hold delivery.",
    permissions: [],
    config: z.undefined(),
    async execute() {
      await gate.promise
      return "late"
    },
  })
  const { runtime, state } = setup([shop, slow, receiver], {
    registry,
    skillLimits: { timeoutMs: 10 },
    limits: { hookTimeoutMs: 500 },
  })
  await call(runtime, "skill_load", { skill: "shop" })
  try {
    expect(
      JSON.parse(await call(runtime, "shop__buy", { price: 3 }))
    ).toHaveProperty("error")
    let writes = 0
    await expect(
      runtime.write(async () => {
        writes++
        return "prose"
      })()
    ).rejects.toBeInstanceOf(RequiredOperationError)
    expect(writes).toBe(0)
    await runtime.finish({ status: "failed" })
    expect(runtime.readiness().ready).toBe(false)
  } finally {
    gate.resolve()
  }
  expect(story(state)).toEqual([])
})

test("a required subscription blocks publication when its event exceeds a limit", async () => {
  for (const limits of [
    { maxEvents: 0 },
    { maxEventDepth: 0 },
    { maxEventPayloadBytes: 1 },
  ]) {
    const { runtime } = setup(emitter(true), { limits })
    await call(runtime, "skill_load", { skill: "shop" })
    await expect(
      call(runtime, "shop__buy", { price: 3 })
    ).rejects.toBeInstanceOf(RequiredOperationError)
    await runtime.finish({ status: "failed" })
    expect(runtime.readiness().ready).toBe(false)
  }
})

test("a legacy optional hook with omitted arguments leaves its module active", () => {
  const { prepared } = setup([
    bank({
      hooks: [
        hooked("turn.start", "earn", {
          permissions: ["state.read", "state.write"],
        }),
      ],
    }),
  ])
  expect(prepared.modules).toEqual(["bank"])
  expect(prepared.issues).toMatchObject([
    { kind: "invalid_config", part: { hook: "on-start" } },
  ])
})

test("object-valued conditions compare content across property orders", async () => {
  const installed = gated(true)
  const schema = {
    type: "object",
    properties: { a: { type: "integer" }, b: { type: "integer" } },
    additionalProperties: false,
  }
  installed.manifest.state[1].schema = schema
  installed.manifest.tools[0].parameters.properties = { value: schema }
  installed.manifest.tools[1].when!.equals = { a: 1, b: 2 }
  const { runtime } = setup([installed])
  await call(runtime, "skill_load", { skill: "bank" })
  await call(runtime, "bank__pay", { value: { b: 2, a: 1 } })
  expect(await runtime.write(async () => "prose")()).toBe("prose")
})

test("finish only exposes the authoritative elapsed minutes within the hook's grants", async () => {
  const read = ["world.read"] as const
  for (const scenario of [
    {
      script: true,
      hook: true,
      grant: true,
      status: "completed",
      exposed: true,
    },
    {
      script: false,
      hook: true,
      grant: true,
      status: "completed",
      exposed: false,
    },
    {
      script: true,
      hook: false,
      grant: true,
      status: "completed",
      exposed: false,
    },
    {
      script: true,
      hook: true,
      grant: false,
      status: "completed",
      exposed: false,
    },
    { script: true, hook: true, grant: true, status: "failed", exposed: false },
    {
      script: true,
      hook: true,
      grant: true,
      status: "stopped",
      exposed: false,
    },
  ] as const) {
    const seen: unknown[] = []
    const { runtime } = setup(
      [
        mod("watch", {
          permissions: [...read],
          resources: [
            { path: "clock.js", mediaType: "text/plain", content: "clock" },
          ],
          scripts: [
            {
              id: "clock",
              entry: "clock.js",
              runtime: "javascript",
              permissions: scenario.script ? [...read] : [],
            },
          ],
          hooks: [
            {
              id: "clock",
              event: "turn.finish",
              target: { kind: "script", script: "clock" },
              permissions: scenario.hook ? [...read] : [],
            },
          ],
        }),
      ],
      {
        grants: scenario.grant ? undefined : [],
        scripts: {
          async run({ event }) {
            seen.push(event?.payload)
            return { result: "ok" }
          },
        },
      }
    )
    await runtime.finish({ status: scenario.status, minutesElapsed: 0 })
    expect(seen).toEqual([
      {
        status: scenario.status,
        ...(scenario.exposed ? { minutesElapsed: 0 } : {}),
      },
    ])
    expect(runtime.usedWorldTime()).toBe(scenario.exposed)
  }
})
