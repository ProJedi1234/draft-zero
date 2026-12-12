// End-to-end gameplay regressions for programmable story turns: the reference
// modules, character lookup and the Living World clock through the production
// HTTP server, a throwaway Postgres, the QuickJS script host and the fixed
// local model in tests/fixtures/engine-host.ts. Timings and token counts come
// from that fixed provider, so they measure the engine and never model quality.
//
//   bun run build
//   DRAFT_ZERO_TEST_DATABASE_URL=postgres://…/draft_zero_gameplay_test \
//     bun test ./tests/integration/gameplay.e2e.ts
import { afterAll, beforeAll, expect, test } from "bun:test"
import { join } from "node:path"
import { and, eq, isNull } from "drizzle-orm"

import { closeDb, getDb, migrateOnce } from "../db/harness"
import { engineHost, type DirectorRequest } from "../fixtures/engine-host"
import { buildZip } from "../helpers/zip"
import { packModule } from "@/examples/modules/pack"
import type { ModuleManifest } from "@/lib/generation/engine/modules/manifest"
import type { OwnedStateOp } from "@/lib/generation/engine/state/ops"
import type { RunWireEvent } from "@/lib/sync/types"

const { installModule } =
  await import("@/lib/generation/engine/modules/service")
const { NO_ORIGIN } = await import("@/lib/services/context")
const { engineStateEffects, generationCalls, storyEntries, worldPatches } =
  await import("@/lib/db/schema")

const pack = (id: string) =>
  packModule(join(import.meta.dir, "../../examples/modules", id))
const economy = pack("economy")
const physiology = pack("physiology")
const relationships = pack("relationships")

/** Physiology as an author might ship it without asking for the world clock. */
function withoutWorldRead(manifest: ModuleManifest): ModuleManifest {
  const strip = <T extends { permissions?: string[] }>(item: T): T => ({
    ...item,
    permissions: item.permissions?.filter((p) => p !== "world.read"),
  })
  return {
    ...strip(manifest),
    scripts: manifest.scripts?.map(strip),
    hooks: manifest.hooks?.map(strip),
  } as ModuleManifest
}

type Call = { name: string; arguments: Record<string, unknown> }
interface Round {
  names: string[]
  /** Tool feedback in this transcript, by tool name. */
  results: Record<string, string[]>
  /** Assistant turns before this request. */
  round: number
}
interface Turn {
  input?: (round: Round) => Call[]
  observe?: Record<string, unknown>
  retry?: string
  started?: (runId: string) => void
  beforeNarration?: () => Promise<void>
  stop?: boolean
  fail?: boolean
}

const BACKGROUND_MINUTES = 90

let beforeWorld: (() => Promise<"commits" | "fails">) | undefined
let script: Turn = {}
let rounds: Round[] = []
const host = engineHost(
  undefined,
  (request) => {
    const names = (request.tools ?? []).map((t) => t.function.name)
    const results: Record<string, string[]> = {}
    for (const m of request.messages)
      if (m.role === "tool") (results[m.tool_name ?? ""] ??= []).push(m.content)
    const round = request.messages.filter((m) => m.role === "assistant").length
    rounds.push({ names, results, round })
    if (names.includes("story_write")) {
      const calls = script.input?.({ names, results, round }) ?? []
      return calls.length ? calls : [call("story_write")]
    }
    if (
      script.observe &&
      names.includes("story_observe") &&
      !results.story_observe
    )
      return [{ name: "story_observe", arguments: script.observe }]
    return []
  },
  () => script.beforeNarration?.() ?? Promise.resolve(),
  { background: backgroundWorld }
)

async function backgroundWorld(request: DirectorRequest) {
  if (request.model !== "world") return undefined
  const reply = (content: string) => ({
    done: true,
    prompt_eval_count: 10,
    eval_count: 5,
    message: { role: "assistant", content },
  })
  if (
    request.messages[0]?.content.includes(
      "fold the new passages into the running summary"
    )
  )
    return reply("The courier kept moving.")
  if ((await beforeWorld?.()) === "fails")
    return reply("Malformed world output")
  let npcs: { loreEntryId: string }[] = []
  try {
    npcs = JSON.parse(request.messages.at(-1)!.content).npcs ?? []
  } catch {}
  return reply(
    JSON.stringify({
      minutesElapsed: BACKGROUND_MINUTES,
      minuteOfDay: 600,
      npcs: npcs.map(({ loreEntryId }) => ({
        loreEntryId,
        mind: "Keep watch.",
        memories: [{ text: "Time passed.", importance: 1 }],
      })),
    })
  )
}

let app: ReturnType<typeof Bun.spawn> | undefined
let base = ""

async function startApp() {
  const child = Bun.spawn(
    [
      "node",
      "node_modules/next/dist/bin/next",
      "start",
      "-H",
      "127.0.0.1",
      "-p",
      "0",
    ],
    {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        DATABASE_URL: process.env.DRAFT_ZERO_TEST_DATABASE_URL,
        OPENROUTER_API_KEY: "",
        OLLAMA_BASE_URL: String(host.server.url),
        STORY_AGENT_MAX_COST_USD: "",
        STORY_MODULE_SCRIPTS: "quickjs",
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdout: "pipe",
      stderr: "inherit",
    }
  )
  app = child
  const reader = child.stdout.getReader()
  let output = ""
  base = ""
  try {
    while (!base) {
      const { value, done } = await reader.read()
      if (done) throw new Error("Next exited. Build the app first.")
      output += new TextDecoder().decode(value)
      base = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0] ?? ""
    }
  } finally {
    reader.releaseLock()
  }
}

async function stopApp() {
  app?.kill()
  await app?.exited
}

async function request(path: string, body?: unknown, method?: string) {
  const res = await fetch(base + path, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok)
    throw new Error(`${path} returned ${res.status}: ${await res.text()}`)
  return res
}

async function api<T>(path: string, body?: unknown, method?: string) {
  const result = await (await request(path, body, method)).json()
  if (!result.ok) throw new Error(`${path}: ${result.error}`)
  return result.data as T
}

const storyPath = (id: string) => `/api/stories/${id}`

async function configure(
  id: string,
  { engine = true, world = false }: { engine?: boolean; world?: boolean }
) {
  await api(
    storyPath(id),
    {
      features: {
        cards: { enabled: false },
        world: { enabled: world },
        engine: engine
          ? { enabled: true, agentModelId: "ollama:director" }
          : { enabled: false },
      },
    },
    "PATCH"
  )
  await api(`${storyPath(id)}/tint`, { hue: 25, auto: false }, "PATCH")
}

async function install(id: string, ...modules: ModuleManifest[]) {
  for (const manifest of modules)
    expect(
      await installModule({ storyId: id, manifest }, NO_ORIGIN)
    ).toMatchObject({
      ok: true,
    })
}

async function story(
  title: string,
  options: {
    engine?: boolean
    world?: boolean
    modules?: ModuleManifest[]
  } = {}
) {
  const { id } = await api<{ id: string }>("/api/stories", { title })
  await configure(id, options)
  await install(id, ...(options.modules ?? []))
  if (options.world)
    await api(`${storyPath(id)}/world/patch`, {
      ops: [{ type: "set-clock", minutes: 480 }],
    })
  return id
}

async function card(
  storyId: string,
  name: string,
  extra: { category?: string; enabled?: boolean } = {}
) {
  const { record } = await api<{ record: { id: string } }>("/api/lorebook", {
    storyId,
    name,
    keys: [name],
    content: `${name} is part of the fixture.`,
    category: extra.category ?? "character",
    enabled: extra.enabled ?? true,
  })
  return record.id
}

async function turn(storyId: string, next: Turn = {}) {
  script = next
  rounds = []
  const held = Promise.withResolvers<void>()
  if (next.stop) host.fault.holdNarration = held.promise
  host.fault.interruptNarration = Boolean(next.fail)
  const path = `${storyPath(storyId)}/generation`
  const started = performance.now()
  try {
    const { runId } = await api<{ runId: string }>(path, {
      turnId: crypto.randomUUID(),
      modelId: "ollama:narrator",
      variantGroupId: next.retry,
      requestKind: next.retry ? "retry" : "continue",
    })
    next.started?.(runId)
    const stream = await request(
      `/api/generation/subscribe?${new URLSearchParams({ storyId, runId })}`
    )
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
    let end: RunWireEvent | undefined
    let text = ""
    let buffer = ""
    let stopped = false
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      const lines = (buffer + value).split("\n")
      buffer = lines.pop()!
      for (const line of lines) {
        const frame = JSON.parse(line) as RunWireEvent
        end = frame
        if (frame.type === "run") text = frame.text
        if (frame.type === "text") text += frame.value
        if (next.stop && text && !stopped) {
          stopped = true
          await api(path, { runId }, "DELETE")
          held.resolve()
        }
      }
    }
    if (end?.type !== "end")
      throw new Error("Run finished without an end frame")
    return { runId, end, text, ms: performance.now() - started, rounds }
  } finally {
    held.resolve()
    host.fault.holdNarration = undefined
    host.fault.interruptNarration = false
  }
}

/** The live value of a state cell: committed effects on active passages, in order. */
async function cell(storyId: string, key: string, entityId?: string) {
  const db = await getDb()
  const rows = await db
    .select({
      ops: engineStateEffects.opsJson,
      position: storyEntries.position,
    })
    .from(engineStateEffects)
    .innerJoin(storyEntries, eq(storyEntries.id, engineStateEffects.entryId))
    .where(
      and(
        eq(engineStateEffects.storyId, storyId),
        eq(storyEntries.isActive, true),
        isNull(storyEntries.deletedAt)
      )
    )
  let value: unknown
  for (const row of rows.sort((a, b) => a.position - b.position))
    for (const { op } of JSON.parse(row.ops) as OwnedStateOp[]) {
      const address = op.address as { key: string; entityId?: string }
      if (address.key !== key || address.entityId !== entityId) continue
      value = op.type === "set" ? op.value : undefined
    }
  return value
}

async function effectRows(storyId: string) {
  const db = await getDb()
  return db
    .select()
    .from(engineStateEffects)
    .where(eq(engineStateEffects.storyId, storyId))
}

/** How many committed effects ever wrote this key, across every take. */
async function writes(storyId: string, key: string) {
  return (await effectRows(storyId))
    .flatMap((row) => JSON.parse(row.opsJson) as OwnedStateOp[])
    .filter(({ op }) => op.address.key === key).length
}

let rpcId = 0
/** The live run's trace as MCP `engine_state` reports it. */
async function trace(storyId: string, runId: string) {
  const response = await fetch(base + "/api/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpcId,
      method: "tools/call",
      params: { name: "engine_state", arguments: { storyId } },
    }),
  })
  expect(response.status).toBe(200)
  const body = await response.text()
  const message = JSON.parse(
    body.startsWith("{") ? body : (body.match(/^data: (.*)$/m)?.[1] ?? "")
  )
  const turns = message.result.structuredContent.turns as {
    runId: string
    status?: string
    calls: { tool: string; outcome: string }[]
  }[]
  return turns.find((t) => t.runId === runId)
}

async function clock(id: string) {
  return (await api<{ state: { minutes: number } }>(`${storyPath(id)}/world`))
    .state.minutes
}

async function ledger(storyId: string) {
  const db = await getDb()
  return db
    .select()
    .from(generationCalls)
    .where(eq(generationCalls.storyId, storyId))
}

/** Waits for at least `count` background world passes, all finished and no more starting. */
async function settledWorld(storyId: string, count: number) {
  const deadline = Date.now() + 15_000
  let last = -1
  let quietSince = Date.now()
  for (;;) {
    const runs = (await ledger(storyId)).filter(
      (row) => row.requestKind === "world"
    )
    const busy = runs.some((row) => row.status === "streaming")
    if (busy || runs.length !== last) quietSince = Date.now()
    last = runs.length
    if (runs.length >= count && Date.now() - quietSince > 500) return runs
    if (Date.now() > deadline) throw new Error("Background world never settled")
    await Bun.sleep(25)
  }
}

const call = (name: string, args: Record<string, unknown> = {}): Call => ({
  name,
  arguments: args,
})
const load = (...skills: string[]) =>
  skills.map((skill) => call("skill_load", { skill }))
const observe = (minutesElapsed: number, minuteOfDay?: number) => ({
  world: { minutesElapsed, minuteOfDay, npcs: [] },
})
function matchesOf(result: string | undefined) {
  const parsed = JSON.parse(result ?? "null") as {
    matches?: { id: string; name: string }[]
  } | null
  if (!Array.isArray(parsed?.matches))
    throw new Error(`character_lookup did not answer: ${result}`)
  return parsed.matches
}

beforeAll(async () => {
  await migrateOnce()
  await startApp()
  const local = { thinking: "off", providerTag: null, zdr: false }
  await api(
    "/api/settings",
    {
      summarizer: {
        ...local,
        modelId: "ollama:world",
        temperature: 0,
        targetWords: null,
        maxTokens: null,
      },
    },
    "PATCH"
  )
}, 20_000)

afterAll(async () => {
  await stopApp()
  await host.server.stop(true)
  await closeDb()
})

test.each(["commits", "fails"] as const)(
  "an engine turn can start while a legacy world pass %s",
  async (outcome) => {
    const id = await story("Catch-up overlap", {
      engine: false,
      world: true,
      modules: [physiology],
    })
    await api(`${storyPath(id)}/world/patch`, {
      ops: [{ type: "set-clock", minutes: 690 }],
    })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    beforeWorld = async () => {
      entered.resolve()
      await release.promise
      return outcome
    }
    try {
      const plain = await turn(id)
      expect(plain.end.status).toBe("ok")
      await entered.promise
      await configure(id, { world: true })
      const path = `${storyPath(id)}/generation`
      async function startWaiting() {
        const started = Promise.withResolvers<string>()
        const result = turn(id, {
          started: started.resolve,
          observe: observe(60),
        })
        void result.catch(started.reject)
        return { runId: await started.promise, result }
      }
      const modelsBefore = host.models.length
      const stopped = await startWaiting()
      await api(path, { runId: stopped.runId }, "DELETE")
      expect((await stopped.result).end).toMatchObject({
        status: "aborted",
        entryId: null,
      })
      expect(host.models.length).toBe(modelsBefore)
      const other = await story("Independent engine turn")
      expect((await turn(other)).end.status).toBe("ok")
      const beforePlay = host.models.length
      const waiting = await startWaiting()
      release.resolve()
      const played = await waiting.result
      expect(played.end).toMatchObject({ status: "ok", entryId: played.runId })
      expect(host.models.slice(beforePlay)).toEqual([
        "director",
        "narrator",
        "director",
        "director",
      ])
      expect(await writes(id, "body")).toBe(1)
      const elapsed = outcome === "commits" ? BACKGROUND_MINUTES : 0
      expect(await clock(id)).toBe(690 + elapsed + 60)
      expect(host.narratorPrompts.at(-1)).toContain(
        outcome === "commits"
          ? "[World: day 1, afternoon]"
          : "[World: day 1, morning]"
      )
      expect(
        (await ledger(id))
          .filter((row) => row.requestKind === "world")
          .map((row) => row.status)
      ).toEqual([outcome === "commits" ? "ok" : "error"])
    } finally {
      release.resolve()
      beforeWorld = undefined
    }
  },
  30_000
)

test("an independent world edit during narration rejects the passage and its dependent effects", async () => {
  const id = await story("Independent clock edit", {
    world: true,
    modules: [physiology],
  })
  const run = await turn(id, {
    observe: observe(60),
    beforeNarration: async () => {
      // Simulate a writer outside the server's single-process turn registry.
      const db = await getDb()
      await db.insert(worldPatches).values({
        id: crypto.randomUUID(),
        storyId: id,
        entryId: null,
        source: "manual",
        opsJson: JSON.stringify([{ type: "advance-clock", minutes: 5 }]),
        createdAt: new Date().toISOString(),
      })
    },
  })
  expect(run.end).toMatchObject({
    status: "error",
    entryId: null,
    error:
      "Living World changed before its dependent module effects could commit.",
  })
  expect(await effectRows(id)).toEqual([])
  expect(await clock(id)).toBe(485)
  const db = await getDb()
  expect(
    await db.select().from(storyEntries).where(eq(storyEntries.id, run.runId))
  ).toEqual([])
  expect((await turn(id, { observe: observe(60) })).end.status).toBe("ok")
  expect(await clock(id)).toBe(545)
  expect(await writes(id, "body")).toBe(1)
}, 30_000)

test("lookup and skill_load share a round; the gift lands on the returned stable ID", async () => {
  const id = await story("Lookup fixture", {
    modules: [economy, relationships],
  })
  const tobin = await card(id, "Tobin")
  await card(id, "Tobin Hale")
  await card(id, "Tobin's Ferry", { category: "location" })
  const vance = await card(id, "Mara Vance")
  const quill = await card(id, "Mara Quill")
  await card(id, "Mara Old", { enabled: false })
  const other = await story("Other lookup fixture", {
    modules: [economy, relationships],
  })
  const otherTobin = await card(other, "Tobin")

  /** Gifts only when the lookup named exactly one character. */
  const giftIfUnique =
    (query: string, ref: string) =>
    ({ round, results }: Round): Call[] => {
      if (round === 0)
        return [
          call("character_lookup", { query }),
          ...load("economy", "relationships"),
        ]
      if (round > 1) return []
      const matches = matchesOf(results.character_lookup?.[0])
      return matches.length === 1
        ? [
            call("economy__purchase", {
              ref,
              item: "something pretty",
              recipient: matches[0]!.id,
            }),
          ]
        : [call("relationships__bonds")]
    }

  const gift = await turn(id, { input: giftIfUnique("tobin", "ribbon-1") })
  expect(gift.end).toMatchObject({ status: "ok", entryId: gift.runId })
  const [opening, followUp] = gift.rounds
  expect(opening!.names).toContain("character_lookup")
  expect(opening!.names).not.toContain("economy__purchase")
  expect(followUp!.names).toContain("economy__purchase")
  // Exact names win over prefixes, and locations never match a character lookup.
  expect(matchesOf(followUp!.results.character_lookup?.[0])).toEqual([
    { id: tobin, name: "Tobin" },
  ])
  expect(followUp!.results.skill_load).toHaveLength(2)
  expect(await cell(id, "purse")).toBe(32)
  expect(await cell(id, "bond", tobin)).toMatchObject({
    affection: 4,
    gifts: 1,
  })

  // An ambiguous or empty lookup hands back no target, so nothing is charged.
  for (const query of ["Mara", "nobody here"]) {
    const asked = await turn(id, {
      input: giftIfUnique(query, `ribbon-${query}`),
    })
    expect(asked.end).toMatchObject({ status: "ok" })
    const matches = matchesOf(asked.rounds[1]!.results.character_lookup?.[0])
    expect(matches.map((m) => m.id).sort()).toEqual(
      query === "Mara" ? [quill, vance].sort() : []
    )
  }
  expect(await cell(id, "purse")).toBe(32)
  expect(await cell(id, "bond", vance)).toBeUndefined()
  expect(await cell(id, "bond", quill)).toBeUndefined()

  // The ID outlives a rename; the old name is now only a prefix of two cards.
  await api(`/api/lorebook/${tobin}`, { name: "Tobin Ashe" }, "PATCH")
  const renamed = await turn(id, {
    input: giftIfUnique("Tobin Ashe", "ribbon-2"),
  })
  expect(matchesOf(renamed.rounds[1]!.results.character_lookup?.[0])).toEqual([
    { id: tobin, name: "Tobin Ashe" },
  ])
  expect(await cell(id, "bond", tobin)).toMatchObject({ gifts: 2 })
  expect(await cell(id, "purse")).toBe(24)
  const prefix = await turn(id, { input: giftIfUnique("Tobin", "ribbon-3") })
  expect(
    matchesOf(prefix.rounds[1]!.results.character_lookup?.[0])
  ).toHaveLength(2)
  expect(await cell(id, "purse")).toBe(24)

  // Another story's Tobin is its own card with its own purse and no bonds.
  const elsewhere = await turn(other, {
    input: giftIfUnique("Tobin", "ribbon-1"),
  })
  expect(matchesOf(elsewhere.rounds[1]!.results.character_lookup?.[0])).toEqual(
    [{ id: otherTobin, name: "Tobin" }]
  )
  expect(await cell(other, "purse")).toBe(32)
  expect(await cell(other, "bond", tobin)).toBeUndefined()
  expect(await cell(other, "bond", otherTobin)).toMatchObject({ gifts: 1 })
}, 60_000)

test("a gift to a name instead of an ID charges nothing and bonds no one", async () => {
  const id = await story("Unresolved gift", {
    modules: [economy, relationships],
  })
  await card(id, "Mara Vance")
  await card(id, "Mara Quill")
  const run = await turn(id, {
    input: ({ round }) =>
      round === 0
        ? load("economy", "relationships")
        : round === 1
          ? [
              call("economy__purchase", {
                ref: "ribbon-mara",
                item: "something pretty",
                recipient: "Mara",
              }),
            ]
          : [],
  })
  expect(run.end).toMatchObject({ status: "ok", entryId: run.runId })
  const feedback = run.rounds.at(-1)!.results.economy__purchase?.[0] ?? ""
  expect(JSON.parse(feedback)).toEqual({
    error: "The state entity is outside the live lore.",
  })
  expect(await cell(id, "purse")).toBeUndefined()
  expect(await cell(id, "bond", "Mara")).toBeUndefined()
  expect(host.narratorPrompts.at(-1)).not.toContain("Silk ribbon")
  // The live trace reports the refusal as an outcome, never its text.
  const traced = await trace(id, run.runId)
  expect(traced?.calls.map((c) => [c.tool, c.outcome])).toEqual([
    ["skill_load", "ok"],
    ["skill_load", "ok"],
    ["economy__purchase", "refused"],
  ])
  expect(JSON.stringify(traced)).not.toContain("live lore")
}, 30_000)

test("the body follows the Living World clock and nothing else", async () => {
  // Initialization sets the clock; it is not elapsed time.
  const fresh = await story("Clock start", { modules: [physiology] })
  await configure(fresh, { world: true })
  const init = await turn(fresh, { observe: observe(600, 480) })
  expect(init.end).toMatchObject({ status: "ok", entryId: init.runId })
  expect(await clock(fresh)).toBe(480)
  expect(await cell(fresh, "body")).toBeUndefined()

  const id = await story("Clock fixture", {
    world: true,
    modules: [physiology],
  })
  const hour = await turn(id, { observe: observe(60) })
  expect(hour.end).toMatchObject({ status: "ok", entryId: hour.runId })
  expect(await clock(id)).toBe(540)
  const afterHour = { hunger: 24, thirst: 26, fatigue: 14, warmth: 50 }
  expect(await cell(id, "body")).toEqual(afterHour)
  expect(await writes(id, "body")).toBe(1)

  // Retry recalculates from the state before its slot: the hour is replaced, not added to.
  const retried = await turn(id, { observe: observe(30), retry: hour.runId })
  expect(retried.end).toMatchObject({ status: "ok", entryId: retried.runId })
  const db = await getDb()
  const takes = await db
    .select()
    .from(storyEntries)
    .where(eq(storyEntries.variantGroupId, hour.runId))
  expect(takes.map((t) => [t.id, t.isActive]).sort()).toEqual(
    [
      [hour.runId, false],
      [retried.runId, true],
    ].sort()
  )
  expect(await clock(id)).toBe(510)
  const afterHalf = { hunger: 22, thirst: 23, fatigue: 12, warmth: 50 }
  expect(await cell(id, "body")).toEqual(afterHalf)
  await api(`${storyPath(id)}/undo`, {})
  expect(await clock(id)).toBe(540)
  expect(await cell(id, "body")).toEqual(afterHour)
  await api(`${storyPath(id)}/redo`, {})
  expect(await clock(id)).toBe(510)
  expect(await cell(id, "body")).toEqual(afterHalf)

  // Zero minutes is an accepted advance that moves nothing.
  const still = await turn(id, { observe: observe(0) })
  expect(still.end).toMatchObject({ status: "ok", entryId: still.runId })
  expect(
    (
      await db
        .select()
        .from(worldPatches)
        .where(eq(worldPatches.entryId, still.runId))
    ).map((row) => row.source)
  ).toEqual(["world"])
  expect(await clock(id)).toBe(510)
  expect(await cell(id, "body")).toEqual(afterHalf)

  // Stop and a failed narrator publish their partial passage but never tick the body.
  const stopped = await turn(id, { stop: true, observe: observe(45) })
  expect(stopped.end).toMatchObject({
    status: "aborted",
    entryId: stopped.runId,
  })
  expect(stopped.text).toBe("The skiff turned. ")
  expect(await cell(id, "body")).toEqual(afterHalf)
  const failed = await turn(id, { fail: true, observe: observe(45) })
  expect(failed.end).toMatchObject({ status: "error", entryId: failed.runId })
  expect(failed.text).toBe("The skiff turned. ")
  expect(await cell(id, "body")).toEqual(afterHalf)
  // One write for the hour and one for its retried take; nothing else ticked.
  expect(await writes(id, "body")).toBe(2)
}, 60_000)

test("background clock advances and absent world.read never tick the body", async () => {
  // A declined observation falls back to the background world pass, which
  // moves the clock without running module hooks.
  const id = await story("Fallback clock", {
    world: true,
    modules: [physiology],
  })
  const declined = await turn(id, {})
  expect(declined.end).toMatchObject({ status: "ok", entryId: declined.runId })
  expect(
    (await settledWorld(id, 1)).map((row) => `${row.requestKind}:${row.status}`)
  ).toEqual(["world:ok"])
  expect(await clock(id)).toBe(480 + BACKGROUND_MINUTES)
  expect(await cell(id, "body")).toBeUndefined()
  expect((await effectRows(id)).map((row) => row.opsJson)).toEqual(["[]"])

  const blind = await story("No clock permission", {
    world: true,
    modules: [withoutWorldRead(physiology)],
  })
  const run = await turn(blind, { observe: observe(60) })
  expect(run.end).toMatchObject({ status: "ok", entryId: run.runId })
  expect(await clock(blind)).toBe(540)
  expect(await cell(blind, "body")).toBeUndefined()
}, 30_000)

/** A synthetic backup shaped like a large imported franchise story. */
function syntheticBackup(cardCount: number, actionCount: number) {
  const first = [
    "Ari",
    "Bex",
    "Cato",
    "Dara",
    "Eli",
    "Fen",
    "Gio",
    "Hana",
    "Ivo",
    "Juno",
    "Kai",
    "Lena",
    "Milo",
    "Nia",
    "Oren",
    "Pia",
    "Quin",
    "Rhea",
    "Sol",
    "Tess",
    "Uma",
    "Vic",
    "Wren",
    "Xan",
    "Yara",
    "Zed",
    "Abe",
    "Bryn",
    "Cole",
    "Dina",
  ]
  const last = [
    "Marsh",
    "Vale",
    "Cross",
    "Reyes",
    "Okafor",
    "Lund",
    "Pike",
    "Shaw",
    "Hart",
    "Quon",
    "Ruiz",
    "Stone",
    "Tran",
    "Ueda",
    "Voss",
    "Wade",
    "Yeo",
    "Zane",
    "Abbot",
    "Brandt",
    "Caro",
    "Diaz",
    "Eze",
    "Frey",
    "Gale",
    "Holt",
    "Ito",
    "Jain",
    "Kerr",
    "Lowe",
  ]
  const kinds = ["character", "location", "faction", "item", "character"]
  const cards = Array.from({ length: cardCount }, (_, i) => {
    const type = kinds[i % kinds.length]!
    const name =
      type === "character"
        ? `${i % 7 === 0 ? "Courier " : ""}${first[i % 30]} ${last[Math.floor(i / 30) % 30]}${i >= 900 ? ` ${i}` : ""}`
        : `${type === "location" ? "District" : type === "faction" ? "Crew" : "Item"} ${i}`
    const text = `${name} is a synthetic ${type} in the harbor city. `.repeat(6)
    return { keys: name, value: text, type, title: name, description: text }
  })
  const actions = Array.from({ length: actionCount }, (_, i) => ({
    id: String(i),
    type: i === 0 ? "start" : i % 2 ? "do" : "continue",
    text:
      i % 2 && i
        ? `> You check the route to District ${i}.`
        : `The harbor city hums at dusk. A courier crosses District ${i}. `.repeat(
            5
          ),
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
  }))
  return buildZip({
    "metadata.json": JSON.stringify({
      exportedAt: "2026-01-02T00:00:00.000Z",
      adventure: {
        title: "Synthetic harbor city",
        description: "Generated fixture",
        memory: "You are a courier in the harbor city.",
        authorsNote: "",
        tags: [],
      },
      state: { storyCards: cards, memories: [] },
      totalActionCount: actions.length,
      totalParts: 1,
    }),
    "actions-001.json": JSON.stringify({
      partNumber: 1,
      totalParts: 1,
      actions,
    }),
  })
}

test("a 2,175-card imported story plays ordinary and engine turns", async () => {
  const observations: Record<string, unknown>[] = []
  const zip = syntheticBackup(2_175, 600)
  let started = performance.now()
  const imported = await fetch(base + "/api/import/backup", {
    method: "POST",
    headers: { "content-type": "application/zip" },
    body: new Blob([zip as Uint8Array<ArrayBuffer>]),
  })
  const summary = (await imported.json()).data as {
    storyId: string
    passageCount: number
    lorebookEntryCount: number
  }
  observations.push({
    step: "import",
    ms: Math.round(performance.now() - started),
    bytes: zip.byteLength,
    cards: summary.lorebookEntryCount,
    passages: summary.passageCount,
  })
  expect(summary.lorebookEntryCount).toBe(2_175)
  expect(summary.passageCount).toBe(600)
  const id = summary.storyId

  // The plain passage starts the bounded catch-up on this imported history.
  await configure(id, { engine: false, world: true })
  await install(id, economy, physiology, relationships)
  const promptsBefore = host.narratorPrompts.length
  const plain = await turn(id)
  expect(plain.end).toMatchObject({ status: "ok" })
  expect(plain.end.entryId).toBeTruthy()
  expect(plain.rounds).toEqual([])
  expect(host.narratorPrompts.length).toBe(promptsBefore + 1)
  expect(await effectRows(id)).toEqual([])
  observations.push({
    step: "engine off",
    ms: Math.round(plain.ms),
    narratorPromptChars: host.narratorPrompts.at(-1)!.length,
  })

  await configure(id, { world: true })
  started = performance.now()
  const engine = await turn(id, {
    observe: observe(45),
    input: ({ round }) =>
      round === 0
        ? [
            call("character_lookup", { query: "courier" }),
            call("character_lookup", { query: "Eli Marsh" }),
            ...load("economy", "physiology"),
          ]
        : round === 1
          ? [
              call("economy__purchase", {
                ref: "rifle-1",
                item: "plasma rifle",
              }),
              call("economy__purchase", { ref: "stew-1", item: "the usual" }),
              call("economy__purchase", { ref: "stew-1", item: "the usual" }),
              call("economy__purchase", { ref: "stew-1", item: "mount" }),
            ]
          : [],
  })
  expect(engine.end).toMatchObject({ status: "ok", entryId: engine.runId })
  const results = engine.rounds.at(-1)!.results
  const [broad, exact] = (results.character_lookup ?? []).map(matchesOf)
  expect(broad).toHaveLength(8)
  expect(broad!.every((m) => m.name.startsWith("Courier "))).toBe(true)
  expect(exact!.map((m) => m.name)).toEqual(["Eli Marsh"])
  const purchases = results.economy__purchase ?? []
  expect(purchases[0]).toContain("unknown_item")
  expect(purchases[1]).toContain('"settled"')
  expect(purchases[2]).toContain('"duplicate":true')
  expect(purchases[3]).toContain("ref_reused")
  expect(await cell(id, "purse")).toBe(36)
  // Stew feeds the player in the input stage; the clock ticks once at finish.
  expect(await cell(id, "body")).toEqual({
    hunger: 3,
    thirst: 14.5,
    fatigue: 13,
    warmth: 51,
  })
  const catchUp = (await ledger(id)).filter(
    (row) => row.requestKind === "world"
  )
  expect(catchUp.map((row) => row.status)).toEqual(Array(5).fill("ok"))
  expect(await clock(id)).toBe(600 + 4 * BACKGROUND_MINUTES + 45)
  // Business declines are normal returns; the trace keeps no lookup results.
  const traced = await trace(id, engine.runId)
  expect(traced).toMatchObject({ status: "ok", blocked: null })
  expect(traced!.calls.map((c) => [c.tool, c.outcome])).toEqual([
    ["character_lookup", "ok"],
    ["character_lookup", "ok"],
    ["skill_load", "ok"],
    ["skill_load", "ok"],
    ...Array(4).fill(["economy__purchase", "ok"]),
    ["story_observe", "ok"],
  ])
  expect(JSON.stringify(traced)).not.toContain("Eli Marsh")
  const rows = (await ledger(id)).filter(
    (row) =>
      row.subjectGroupId === engine.runId || row.storyEntryId === engine.runId
  )
  const firstAgent = engine.rounds[0]!
  observations.push({
    step: "world catch-up",
    backgroundWorldPasses: catchUp.length,
  })
  observations.push({
    step: "engine on",
    ms: Math.round(engine.ms),
    agentRequests: engine.rounds.length,
    toolsOffered: firstAgent.names.length,
    ledgerRows: rows.length,
    promptTokens: rows.reduce((sum, row) => sum + (row.promptTokens ?? 0), 0),
    completionTokens: rows.reduce(
      (sum, row) => sum + (row.completionTokens ?? 0),
      0
    ),
  })

  // Module state lives in the database, not the server process.
  await stopApp()
  await startApp()
  const wallet = await turn(id, {
    observe: observe(0),
    input: ({ round }) =>
      round === 0
        ? load("economy")
        : round === 1
          ? [call("economy__wallet")]
          : [],
  })
  expect(wallet.end).toMatchObject({ status: "ok" })
  // Traces live in the server process, so only the new run is traced.
  expect(await trace(id, engine.runId)).toBeUndefined()
  expect(await trace(id, wallet.runId)).toMatchObject({ status: "ok" })
  expect(wallet.rounds.at(-1)!.results.economy__wallet?.[0]).toContain(
    '"purse":36'
  )
  observations.push({ step: "after restart", ms: Math.round(wallet.ms) })

  console.info(
    "[gameplay] fixed-provider observations (engine cost, not model quality)\n" +
      observations.map((row) => JSON.stringify(row)).join("\n")
  )
  // Generous ceilings catch pathological regressions, not normal variance.
  expect(plain.ms).toBeLessThan(10_000)
  expect(engine.ms).toBeLessThan(15_000)
}, 120_000)
