// Deterministic scenarios for the three reference modules, run through the
// merged module runtime with the in-memory state overlay. Each turn commits by
// carrying its staged ops into the next turn's base, the way the passage
// transaction does, so retry and undo are modelled by choosing the base.
import { expect, test } from "bun:test"
import { join } from "node:path"

import { resolveModules } from "@/lib/generation/engine/modules/resolve"
import { prepareModuleRuntime } from "@/lib/generation/engine/runtime"
import type { OwnedStateOp } from "@/lib/generation/engine/state/ops"
import { createStateOverlay } from "@/lib/generation/engine/state/overlay"

import { packModule } from "./pack"
import { recordingScriptHost } from "./test-host"

const economy = packModule(join(import.meta.dir, "economy"))
const physiology = packModule(join(import.meta.dir, "physiology"))
const relationships = packModule(join(import.meta.dir, "relationships"))
const ALL = [economy, physiology, relationships]

const MARA = "lore-mara"
const ENTITIES = new Map([[MARA, crypto.randomUUID()]])

let calls = 0

function turn(
  base: readonly OwnedStateOp[] = [],
  modules = ALL,
  host = recordingScriptHost()
) {
  const prepared = prepareModuleRuntime({
    resolution: resolveModules(
      modules.map((manifest) => ({ enabled: true, manifest }))
    ),
    scripts: host,
  })
  const overlay = createStateOverlay({
    fields: prepared.stateFields,
    base,
    entities: ENTITIES,
  })
  const runtime = prepared.open({
    state: overlay,
    storyId: "story",
    runId: crypto.randomUUID(),
    signal: new AbortController().signal,
  })
  async function call(name: string, args: Record<string, unknown> = {}) {
    if (!name.includes("__")) throw new Error(name)
    const moduleId = name.split("__")[0]
    const offered = () =>
      runtime.tools().find((t) => t.definition.function.name === name)
    if (!offered()) await invoke("skill_load", { skill: moduleId })
    return JSON.parse(await invoke(name, args))
  }
  async function invoke(name: string, args: Record<string, unknown>) {
    const tool = runtime
      .tools()
      .find((t) => t.definition.function.name === name)
    if (!tool) throw new Error(`${name} is not offered`)
    return tool.execute(args, {
      stage: "input",
      signal: new AbortController().signal,
      callId: `c${++calls}`,
    })
  }
  /** Narrates, finishes, and returns the ops the passage would commit. */
  async function publish() {
    let direction: string | undefined
    await runtime.write(async (d) => {
      direction = d
      return "The market hummed."
    })()
    await runtime.finish({ status: "completed", passage: "The market hummed." })
    expect(runtime.readiness()).toEqual({ ready: true })
    return { direction, ops: [...base, ...overlay.pending()] }
  }
  const cell = (moduleId: string, key: string, entityId?: string) =>
    overlay
      .forModule(moduleId)
      .read()
      .find(
        (c) =>
          c.address.key === key &&
          (entityId === undefined ||
            (c.address.scope === "entity" && c.address.entityId === entityId))
      )?.value
  return { prepared, runtime, overlay, host, call, publish, cell }
}

test("packs into installable manifests that bind completely with a script host", () => {
  const { prepared } = turn()
  expect(prepared.modules).toEqual(["economy", "physiology", "relationships"])
  expect(prepared.issues).toEqual([])
})

test("without a script host every module still activates and keeps its builtin tools", () => {
  const prepared = prepareModuleRuntime({
    resolution: resolveModules(
      ALL.map((manifest) => ({ enabled: true, manifest }))
    ),
  })
  expect(prepared.modules).toEqual(["economy", "physiology", "relationships"])
  expect(new Set(prepared.issues.map((i) => i.kind))).toEqual(
    new Set(["script_unavailable"])
  )
  const bound = prepared.plan.modules.flatMap((m) =>
    m.tools.map((t) => `${m.manifest.id}__${t.tool.name}`)
  )
  expect(bound).toEqual([
    "economy__price_list",
    "physiology__set_surroundings",
    "relationships__bonds",
  ])
})

test("the skill guides an ambiguous request to one catalog purchase", async () => {
  const t = turn()
  const loaded = await t.runtime
    .tools()
    .find((tool) => tool.definition.function.name === "skill_load")!
    .execute(
      { skill: "economy" },
      {
        stage: "input",
        signal: new AbortController().signal,
        callId: "load",
      }
    )
  expect(loaded).toContain('"Something to eat" matches bread')
  expect(loaded).toContain("economy__purchase [input]")

  const catalog = await t.call("economy__price_list")
  expect(catalog.items.map((i: { id: string }) => i.id)).toContain("bread")

  const bought = await t.call("economy__purchase", {
    ref: "lunch-1",
    item: "Something to eat",
  })
  expect(bought.settled).toMatchObject({ item: "bread", qty: 1, total: 2 })
  expect(bought.purse).toBe(38)
  expect(t.cell("economy", "holdings")).toEqual([{ item: "bread", qty: 1 }])

  const unknown = await t.call("economy__purchase", {
    ref: "x-1",
    item: "a dragon",
  })
  expect(unknown).toMatchObject({ declined: "unknown_item", suggestions: [] })
  const vague = await t.call("economy__purchase", {
    ref: "x-2",
    item: "warm clothes please",
  })
  expect(vague.declined).toBe("unknown_item")
  expect(vague.suggestions.map((s: { id: string }) => s.id)).toContain("cloak")
  expect(t.cell("economy", "purse")).toBe(38)
})

test("a declined purchase changes nothing and never reaches other modules", async () => {
  const t = turn()
  const before = t.overlay.pending().length
  const horse = await t.call("economy__purchase", {
    ref: "horse-1",
    item: "mount",
  })
  expect(horse).toEqual({
    declined: "insufficient_funds",
    item: "horse",
    quantity: 1,
    total: 120,
    purse: 40,
    currency: "crowns",
  })
  expect(t.overlay.pending()).toHaveLength(before)
  expect(t.cell("physiology", "body")).toBeUndefined()
  expect(t.host.runs).toEqual(["economy/purchase"])
  const { direction } = await t.publish()
  expect(direction ?? "").not.toContain("horse")
})

test("one ref charges once; a new ref is a separate purchase", async () => {
  const t = turn()
  const first = await t.call("economy__purchase", {
    ref: "Bread-2",
    item: "bread",
    quantity: 2,
  })
  expect(first.purse).toBe(36)
  const again = await t.call("economy__purchase", {
    ref: "bread-2",
    item: "loaf",
    quantity: 2,
  })
  expect(again).toMatchObject({
    duplicate: true,
    transaction: { ref: "bread-2", total: 4 },
  })
  const reused = await t.call("economy__purchase", {
    ref: "bread-2",
    item: "bread",
    quantity: 3,
  })
  expect(reused.declined).toBe("ref_reused")
  const separate = await t.call("economy__purchase", {
    ref: "bread-3",
    item: "bread",
  })
  expect(separate.purse).toBe(34)
  expect(t.cell("economy", "purse")).toBe(34)
  expect(t.cell("economy", "holdings")).toEqual([{ item: "bread", qty: 3 }])

  const refunded = await t.call("economy__refund", { ref: "bread-3" })
  expect(refunded.purse).toBe(36)
  const twice = await t.call("economy__refund", { ref: "bread-3" })
  expect(twice.duplicate).toBe(true)
  expect(t.cell("economy", "purse")).toBe(36)
  const settled = await t.publish()
  expect(settled.direction).toContain("Bought 2 × Loaf of bread")
  expect(settled.direction).not.toContain("Bought 1 × Loaf of bread")
  expect(settled.direction).toContain(
    "Returned 1 × Loaf of bread for 2 crowns; the money was paid back"
  )

  // A turn offers eight module calls, so the rest happens on the next turn.
  const next = turn(settled.ops)
  await next.runtime.start()
  expect(
    (await next.call("economy__refund", { ref: "bread-2" })).declined
  ).toBe("not_this_turn")

  const paid = await next.call("economy__receive", {
    ref: "wages-1",
    amount: 10,
    source: "dock work",
  })
  expect(paid.purse).toBe(46)
  expect(
    (
      await next.call("economy__receive", {
        ref: "wages-1",
        amount: 10,
        source: "dock work",
      })
    ).duplicate
  ).toBe(true)
  expect(
    (await next.call("economy__receive", { ref: "wages-1", amount: 12 }))
      .declined
  ).toBe("ref_reused")
  expect(next.cell("economy", "purse")).toBe(46)
})

test("retry recalculates from the state before the slot, undo drops the charge, and refs persist", async () => {
  const first = turn()
  await first.call("economy__purchase", { ref: "stew-1", item: "the usual" })
  const committed = await first.publish()

  // Retry opens on the state before the newest slot: the same purchase charges once.
  const retry = turn([])
  const again = await retry.call("economy__purchase", {
    ref: "stew-1",
    item: "the usual",
  })
  expect(again.purse).toBe(36)
  const retried = await retry.publish()
  expect(retried.ops.filter((o) => o.op.address.key === "purse")).toHaveLength(
    1
  )

  // Undo leaves the base without the passage, so the purse is whole again.
  const undone = turn([])
  expect((await undone.call("economy__wallet")).purse).toBe(40)

  // A later turn sees the committed ledger, so the old ref cannot charge again.
  const next = turn(committed.ops)
  const replay = await next.call("economy__purchase", {
    ref: "stew-1",
    item: "stew",
  })
  expect(replay.duplicate).toBe(true)
  expect(next.cell("economy", "purse")).toBe(36)
})

test("the narrator hears exactly what settled this turn, and only this turn", async () => {
  const t = turn()
  await t.call("economy__purchase", { ref: "ale-1", item: "a drink" })
  await t.call("economy__purchase", { ref: "horse-1", item: "horse" })
  const { direction, ops } = await t.publish()
  expect(direction).toContain("Bought 1 × Mug of ale for 1 crowns")
  expect(direction).not.toContain("horse")

  const next = turn(ops)
  await next.runtime.start()
  expect(next.cell("economy", "receipts")).toBeUndefined()
  const quiet = await next.publish()
  expect(quiet.direction).toBeUndefined()
})

test("a meal feeds the body through a bounded event, and eating from the pack does too", async () => {
  const t = turn()
  await t.call("economy__purchase", {
    ref: "stew-1",
    item: "stew",
    quantity: 3,
  })
  // Three bowls ask for -135 hunger; the subscriber caps one event at -60.
  expect(t.cell("physiology", "body")).toEqual({
    hunger: 0,
    thirst: 0,
    fatigue: 10,
    warmth: 80,
  })
  expect(t.cell("economy", "holdings")).toBeUndefined()

  const fresh = turn()
  await fresh.call("economy__purchase", {
    ref: "rations-1",
    item: "provisions",
  })
  expect(fresh.cell("physiology", "body")).toBeUndefined()
  const eaten = await fresh.call("economy__consume", { item: "rations" })
  expect(eaten).toEqual({ consumed: "rations", qty: 1, left: 0 })
  expect(fresh.cell("physiology", "body")).toMatchObject({ hunger: 0 })
  expect(fresh.cell("economy", "holdings")).toEqual([])
  expect(
    (await fresh.call("economy__consume", { item: "rations" })).declined
  ).toBe("not_carried")
})

test("a gift warms its recipient by a capped amount and never enters the pack", async () => {
  const t = turn()
  const gift = await t.call("economy__purchase", {
    ref: "ribbon-mara",
    item: "something pretty",
    recipient: MARA,
  })
  expect(gift.settled).toMatchObject({ item: "ribbon", recipient: MARA })
  expect(t.cell("relationships", "bond", MARA)).toEqual({
    trust: 0,
    affection: 4,
    gifts: 1,
    last: "Received Silk ribbon",
  })
  expect(t.cell("economy", "holdings")).toBeUndefined()

  const bonds = await t.call("relationships__bonds")
  expect(bonds.cells).toEqual([
    {
      scope: "entity",
      entityId: MARA,
      key: "bond",
      value: { trust: 0, affection: 4, gifts: 1, last: "Received Silk ribbon" },
    },
  ])

  const supper = await t.call("economy__purchase", {
    ref: "stew-mara",
    item: "stew",
    recipient: MARA,
  })
  expect(supper.settled.recipient).toBe(MARA)
  expect(t.cell("physiology", "body")).toBeUndefined()
})

test("a gift to anyone outside the live lore is refused before it charges", async () => {
  const t = turn()
  const gift = await t.call("economy__purchase", {
    ref: "ribbon-mara",
    item: "something pretty",
    recipient: "Mara",
  })
  expect(gift).toEqual({ error: "The state entity is outside the live lore." })
  expect(t.overlay.pending()).toEqual([])
  expect(t.cell("economy", "purse")).toBeUndefined()
  const { direction } = await t.publish()
  expect(direction ?? "").not.toContain("Silk ribbon")

  const next = turn()
  const kept = await next.call("economy__purchase", {
    ref: "ribbon-mara",
    item: "something pretty",
    recipient: MARA,
  })
  expect(kept.settled).toMatchObject({ ref: "ribbon-mara", recipient: MARA })
  expect(next.cell("economy", "gifted", MARA)).toEqual({
    ref: "ribbon-mara",
    item: "ribbon",
    qty: 1,
  })
})

test("relationship records persist per character and stay bounded", async () => {
  const t = turn()
  const betrayed = await t.call("relationships__record", {
    character: MARA,
    kind: "betray",
    intensity: 3,
    note: "Sold her map to the harbormaster",
  })
  expect(betrayed.after).toEqual({ trust: -15, affection: -15 })
  expect(betrayed.feels).toBe("neutral")
  const committed = await t.publish()

  const later = turn(committed.ops)
  const helped = await later.call("relationships__record", {
    character: MARA,
    kind: "help",
  })
  expect(helped.before).toEqual({ trust: -15, affection: -15 })
  expect(helped.after).toEqual({ trust: -11, affection: -13 })

  const stranger = await later.call("relationships__record", {
    character: "lore-nobody",
    kind: "kindness",
  })
  expect(stranger.error).toContain("outside the live lore")
})

test("time passes only from the finish event's minutesElapsed, scaled by the surroundings", async () => {
  const host = recordingScriptHost()
  const tick = physiology.resources.find(
    (r) => r.path === "scripts/tick.js"
  )!.content
  const run = (state: { address: object; value: unknown }[], payload: object) =>
    host.run({
      moduleId: "physiology",
      script: "tick",
      source: tick,
      args: {},
      state: state as never,
      event: { name: "turn.finish", payload },
      passage: "x",
      signal: new AbortController().signal,
    })
  const env = (value: object) => ({
    address: { scope: "story", key: "environment" },
    value,
  })

  expect(await run([], { status: "completed" })).toEqual({ result: "" })
  expect(await run([], { status: "stopped", minutesElapsed: 60 })).toEqual({
    result: "",
  })
  expect(await run([], { status: "completed", minutesElapsed: 0 })).toEqual({
    result: "",
  })

  const march = await run(
    [env({ climate: "freezing", sheltered: false, exertion: "heavy" })],
    { status: "completed", minutesElapsed: 120 }
  )
  expect(march.ops).toEqual([
    {
      type: "set",
      address: { scope: "story", key: "body" },
      value: { hunger: 28, thirst: 32, fatigue: 34, warmth: 26 },
    },
  ])

  let body = { hunger: 20, thirst: 20, fatigue: 10, warmth: 50 }
  for (let n = 0; n < 20; n++) {
    const short = await run(
      [{ address: { scope: "story", key: "body" }, value: body }],
      { status: "completed", minutesElapsed: 3 }
    )
    body = (short.ops![0] as unknown as { value: typeof body }).value
  }
  expect(body).toEqual({ hunger: 24, thirst: 26, fatigue: 14, warmth: 50 })

  const inn = await run(
    [env({ climate: "freezing", sheltered: true, exertion: "sleeping" })],
    { status: "completed", minutesElapsed: 100_000 }
  )
  expect(inn.ops![0]).toMatchObject({
    value: { hunger: 100, thirst: 100, fatigue: 0, warmth: 50 },
  })
})

test("the turn.finish hook stays idle until the world reports minutes", async () => {
  const t = turn()
  const { ops } = await t.publish()
  expect(ops).toEqual([])
  expect(t.host.runs).toContain("physiology/tick")
})

test("the narrator hears how the body feels, never the numbers", async () => {
  const base: OwnedStateOp[] = [
    {
      moduleId: "physiology",
      op: {
        type: "set",
        address: { scope: "story", key: "body" },
        value: { hunger: 90, thirst: 10, fatigue: 70, warmth: 12 },
      },
    },
  ]
  const { direction } = await turn(base).publish()
  expect(direction).toBe(
    "The player character is starving, tired, freezing. Let it show in their body and choices; never quote numbers."
  )
})

test("each module installs and runs alone", async () => {
  const alone = turn([], [economy])
  expect(alone.prepared.issues).toEqual([])
  expect(
    (await alone.call("economy__purchase", { ref: "s-1", item: "stew" })).purse
  ).toBe(36)

  const body = turn([], [physiology])
  expect(body.prepared.issues).toEqual([])
  await body.call("physiology__set_surroundings", {
    value: { climate: "hot", sheltered: false, exertion: "light" },
  })
  expect((await body.call("physiology__status")).environment.climate).toBe(
    "hot"
  )

  const bonds = turn([], [relationships])
  expect(bonds.prepared.issues).toEqual([])
  expect(
    (
      await bonds.call("relationships__record", {
        character: MARA,
        kind: "flirt",
      })
    ).after
  ).toEqual({ trust: 0, affection: 3 })
})

test("a module cannot write another module's state", async () => {
  const t = turn()
  const view = t.overlay.forModule("relationships")
  expect(
    view.stage([
      { type: "set", address: { scope: "story", key: "purse" }, value: 999 },
    ])
  ).toMatchObject({ ok: false })
})

test("packing expands data markers in declared script resources too", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const dir = mkdtempSync(join(tmpdir(), "pack-"))
  writeFileSync(
    join(dir, "module.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "tiny",
      version: "1.0.0",
      name: "Tiny",
      resources: [
        {
          path: "data.json",
          mediaType: "application/json",
          content: '{"a":1}',
        },
        {
          path: "run.js",
          mediaType: "text/plain",
          content: "const D = /* @resource data.json */ null",
        },
      ],
      scripts: [{ id: "run", runtime: "javascript", entry: "run.js" }],
    })
  )
  const packed = packModule(dir)
  expect(packed.resources.find((r) => r.path === "run.js")!.content).toBe(
    'const D = {"a":1}'
  )
})

test("eaten goods cannot be refunded against newer stock, and a lone refund still reaches the narrator", async () => {
  const t = turn()
  await t.call("economy__purchase", { ref: "loaf-a", item: "bread" })
  await t.call("economy__consume", { item: "bread" })
  await t.call("economy__purchase", { ref: "loaf-b", item: "bread" })
  const refund = await t.call("economy__refund", { ref: "loaf-a" })
  expect(refund.declined).toBe("goods_gone")
  expect(t.cell("economy", "purse")).toBe(36)
  expect(t.cell("economy", "holdings")).toEqual([{ item: "bread", qty: 1 }])

  const lone = turn()
  await lone.call("economy__purchase", { ref: "rope-1", item: "rope" })
  await lone.call("economy__refund", { ref: "rope-1" })
  const { direction } = await lone.publish()
  expect(direction).toContain("Returned 1 × Coil of hemp rope")
  expect(direction).not.toContain("Bought")
})
