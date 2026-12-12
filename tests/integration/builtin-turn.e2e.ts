// Run after bun run build with DRAFT_ZERO_TEST_DATABASE_URL set to a throwaway PG.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { eq, sql } from "drizzle-orm"

import {
  engineStateEffects,
  generationCalls,
  lorebookEntries,
  lorePasses,
  loreRevisions,
  storyEntries,
  storyRecaps,
  worldPatches,
} from "@/lib/db/schema"
import { manifestFixture } from "@/lib/generation/engine/modules/fixtures"
import type { ServiceResult } from "@/lib/services/result"
import type { WorldState } from "@/lib/services/world.schema"
import type { StoryWorkspacePayload } from "@/lib/story/workspace-payload"
import type { RunWireEvent } from "@/lib/sync/types"
import type { LorebookEntry } from "@/lib/types"

import { closeDb, getDb, migrateOnce } from "../db/harness"

const { installModule } =
  await import("@/lib/generation/engine/modules/service")
const { NO_ORIGIN } = await import("@/lib/services/context")

const firstChunk = "At the pier, Neris handed Mirelle a lantern. "
const lastChunk = "The skiff drifted into the fog."
const recapText = "You waited at the harbor and watched the tide."
const models = ["director", "narrator", "cards", "world", "atmosphere"]

interface Chat {
  model: string
  messages: { role: string; content: string; tool_name?: string }[]
  tools?: {
    function: {
      name: string
      parameters?: { properties?: Record<string, unknown> }
    }
  }[]
}

interface Take {
  started?: (id: string) => void
  duringNarration?: () => Promise<void>
  observe?: Record<string, unknown>
  first?: string
  last?: string
  retry?: string
  stop?: boolean
}

interface Gates {
  cards?: boolean
  world?: boolean
  atmosphere?: boolean
  legacy?: boolean
}

let take: Take = {}
const chats: Chat[] = []
let app: ReturnType<typeof startApp> | undefined
let host: ReturnType<typeof startHost> | undefined
let base: string

function createCard(content = "Mirelle carries a lantern on the pier.") {
  return {
    type: "create",
    name: "Mirelle",
    category: "character",
    keys: ["Mirelle"],
    content,
  }
}

function npcDetails(text: string, mind: string) {
  return { mind, memories: [{ text, importance: 3 }] }
}

function completion(content: string, tool?: string, args = {}) {
  return {
    done: true,
    prompt_eval_count: 10,
    eval_count: 5,
    message: {
      role: "assistant",
      content,
      ...(tool
        ? { tool_calls: [{ function: { name: tool, arguments: args } }] }
        : {}),
    },
  }
}

function startHost() {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      switch (new URL(request.url).pathname) {
        case "/api/tags":
          return Response.json({ models: models.map((name) => ({ name })) })
        case "/api/version":
          return Response.json({ version: "fixture" })
        case "/api/ps":
          return Response.json({ models: [] })
        case "/api/show":
          return Response.json({ capabilities: ["completion", "tools"] })
        case "/api/chat": {
          const chat = (await request.json()) as Chat
          chats.push(chat)
          const tools = chat.tools?.map(({ function: { name } }) => name) ?? []
          const last = chat.messages.at(-1)
          switch (chat.model) {
            case "director":
              if (tools.includes("story_write")) {
                return Response.json(completion("", "story_write"))
              }
              if (
                tools.includes("story_observe") &&
                last?.tool_name !== "story_observe" &&
                take.observe
              ) {
                return Response.json(
                  completion("", "story_observe", take.observe)
                )
              }
              return Response.json(completion("Done."))
            case "narrator": {
              await take.duringNarration?.()
              const line =
                JSON.stringify({
                  message: { content: take.first ?? firstChunk },
                }) + "\n"
              if (take.stop) {
                return new Response(
                  new ReadableStream({
                    start(controller) {
                      controller.enqueue(new TextEncoder().encode(line))
                    },
                  })
                )
              }
              return new Response(
                line + JSON.stringify(completion(take.last ?? lastChunk)) + "\n"
              )
            }
            case "cards":
              return Response.json(
                completion(
                  JSON.stringify({
                    ops: [
                      createCard(
                        "Mirelle received a lantern in the legacy card pass."
                      ),
                    ],
                  })
                )
              )
            case "world": {
              if (
                chat.messages[0]?.content.includes(
                  "fold the new passages into the running summary"
                )
              ) {
                return Response.json(completion(recapText))
              }
              const input = JSON.parse(last!.content) as {
                npcs: { loreEntryId: string }[]
              }
              return Response.json(
                completion(
                  JSON.stringify({
                    minutesElapsed: 0,
                    minuteOfDay: 480,
                    npcs: input.npcs.map(({ loreEntryId }) => ({
                      loreEntryId,
                      ...npcDetails(
                        "I saw the lantern change hands.",
                        "Watch the pier."
                      ),
                    })),
                  })
                )
              )
            }
            case "atmosphere":
              return Response.json(completion("amber"))
          }
        }
      }
      return new Response(null, { status: 404 })
    },
  })
}

function startApp(ollamaUrl: URL) {
  return Bun.spawn(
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
        OLLAMA_BASE_URL: String(ollamaUrl),
        OPENROUTER_API_KEY: "",
        STORY_AGENT_MAX_COST_USD: "",
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdout: "pipe",
      stderr: "inherit",
    }
  )
}

async function request(
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST"
) {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
  })
  if (!res.ok)
    throw new Error(
      `${method} ${path} returned ${res.status}: ${await res.text()}`
    )
  return res
}

async function api<T = unknown>(
  path: string,
  body?: unknown,
  method?: string
): Promise<T> {
  const result = (await (
    await request(path, body, method)
  ).json()) as ServiceResult<T>
  if (!result.ok) throw new Error(`${path}: ${result.error}`)
  return result.data
}

const storyPath = (id: string) => `/api/stories/${id}`

async function story(gates: Gates) {
  const { id } = await api<{ id: string }>("/api/stories", {
    title: "Pier fixture",
  })
  await api(
    storyPath(id),
    {
      features: {
        cards: { enabled: gates.cards ?? false },
        world: { enabled: gates.world ?? false },
        ...(gates.legacy
          ? {}
          : { engine: { enabled: true, agentModelId: "ollama:director" } }),
      },
    },
    "PATCH"
  )
  if (!gates.atmosphere) {
    await api(`${storyPath(id)}/tint`, { hue: 25, auto: false }, "PATCH")
  }
  return id
}

async function addNpc(storyId: string, name: string, autoUpdate = false) {
  const { record } = await api<{ record: LorebookEntry }>("/api/lorebook", {
    storyId,
    name,
    keys: [name],
    content: `${name} works on the pier.`,
    category: "character",
    npc: true,
    autoUpdate,
  })
  return record
}

async function runTurn(id: string, next: Take) {
  take = next
  const offset = chats.length
  const path = `${storyPath(id)}/generation`
  const { runId } = await api<{ runId: string }>(path, {
    turnId: crypto.randomUUID(),
    modelId: "ollama:narrator",
    variantGroupId: next.retry,
    requestKind: next.retry ? "retry" : "continue",
  })
  next.started?.(runId)
  const stream = await request(
    `/api/generation/subscribe?${new URLSearchParams({ storyId: id, runId })}`
  )
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
  let last: RunWireEvent | undefined
  let text = ""
  let buffer = ""
  let stopped = false
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      const lines = (buffer + value).split("\n")
      buffer = lines.pop()!
      for (const line of lines) {
        const frame = JSON.parse(line) as RunWireEvent
        last = frame
        if (frame.type === "run") text = frame.text
        if (frame.type === "text") text += frame.value
        if (next.stop && text && !stopped) {
          await api(path, { runId }, "DELETE")
          stopped = true
        }
      }
    }
  } finally {
    reader.releaseLock()
  }
  if (last?.type !== "end") throw new Error("Run finished without an end frame")
  return {
    runId,
    end: last,
    text,
    director: chats.slice(offset).filter(({ model }) => model === "director"),
  }
}

async function generate(id: string, next: Take = {}) {
  const run = await runTurn(id, next)
  expect(run.end.status).toBe(next.stop ? "aborted" : "ok")
  if (!run.end.entryId) throw new Error("No passage was committed")
  return { ...run, entryId: run.end.entryId }
}

async function workspace(id: string): Promise<StoryWorkspacePayload> {
  return (await request(`/api/story/${id}/workspace`)).json()
}

async function world(id: string) {
  return (await api<{ state: WorldState }>(`${storyPath(id)}/world`)).state
}

async function journals(id: string) {
  const db = await getDb()
  const [cards, revisions, world] = await Promise.all([
    db.select().from(lorePasses).where(eq(lorePasses.storyId, id)),
    db.select().from(loreRevisions).where(eq(loreRevisions.storyId, id)),
    db.select().from(worldPatches).where(eq(worldPatches.storyId, id)),
  ])
  return { cards, revisions, world }
}

async function background(id: string) {
  const db = await getDb()
  const calls = await db
    .select()
    .from(generationCalls)
    .where(eq(generationCalls.storyId, id))
  return calls.filter(({ requestKind }) =>
    ["cards", "world", "atmosphere", "summarize"].includes(requestKind)
  )
}

async function expectBackground(id: string, kinds: string[]) {
  const expected = kinds.map((kind) => `${kind}:ok`).sort()
  const deadline = Date.now() + 5_000
  let actual: string[]
  do {
    const calls = await background(id)
    actual = calls
      .map(({ requestKind, status }) => `${requestKind}:${status}`)
      .sort()
    if (actual.join() === expected.join()) break
    await Bun.sleep(25)
  } while (Date.now() < deadline)
  expect(actual).toEqual(expected)
}

function offered(chat: Chat) {
  return chat.tools?.map(({ function: { name } }) => name) ?? []
}

beforeAll(async () => {
  await migrateOnce()
  host = startHost()
  app = startApp(host.url)
  const reader = app.stdout.getReader()
  const decoder = new TextDecoder()
  let output = ""
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done)
        throw new Error(
          "Next exited before serving the test app. Build the app first."
        )
      output += decoder.decode(value, { stream: true })
      const port = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
      if (port) {
        base = port
        break
      }
    }
  } finally {
    reader.releaseLock()
  }
  const local = { thinking: "off", providerTag: null, zdr: false }
  await api(
    "/api/settings",
    {
      cards: {
        ...local,
        modelId: "ollama:cards",
        passagesBetweenUpdates: 4,
        defaultInstructions: "",
        disabledCategories: [],
      },
      summarizer: {
        ...local,
        modelId: "ollama:world",
        temperature: 0,
        targetWords: null,
        maxTokens: null,
      },
      atmosphere: {
        ...local,
        engine: "llm",
        modelId: "ollama:atmosphere",
        minConfidence: 0.6,
        temperature: 0,
        maxTokens: 64,
        passagesBetweenChecks: 1,
      },
    },
    "PATCH"
  )
}, 15_000)

afterAll(async () => {
  app?.kill()
  await app?.exited
  await host?.stop(true)
  await closeDb()
})

test.each([
  ["cards", { cards: true }],
  ["world", { world: true }],
  ["atmosphere", { atmosphere: true }],
  ["disabled", {}],
] satisfies [string, Gates][])(
  "exposes and applies the %s feature gate",
  async (_name, gates: Gates) => {
    const id = await story(gates)
    const neris = await addNpc(id, "Neris")
    const observe = {
      ...(gates.cards ? { cards: { ops: [createCard()] } } : {}),
      ...(gates.world
        ? {
            world: {
              minuteOfDay: 555,
              minutesElapsed: 10,
              npcs: [
                {
                  loreEntryId: neris.id,
                  ...npcDetails("I handed over a lantern.", "Watch the fog."),
                },
              ],
            },
          }
        : {}),
      ...(gates.atmosphere ? { atmosphere: "lagoon" } : {}),
    }
    const run = await generate(id, { observe })
    expect(run.entryId).toBe(run.runId)
    expect(offered(run.director[0]!)).toContain("story_write")
    expect(offered(run.director[0]!)).not.toContain("story_observe")
    const observer = run.director
      .slice(1)
      .flatMap((chat) => chat.tools ?? [])
      .find(({ function: tool }) => tool.name === "story_observe")
    if (Object.keys(observe).length === 0) expect(observer).toBeUndefined()
    else {
      expect(observer).toBeDefined()
      expect(
        Object.keys(observer?.function.parameters?.properties ?? {}).sort()
      ).toEqual(Object.keys(observe).sort())
    }
    const { story: saved, lorebookEntries } = await workspace(id)
    expect(saved.tintHue).toBe(gates.atmosphere ? 200 : 25)
    expect(saved.tintStrength).toBe(gates.atmosphere ? 0.85 : 1)
    expect(
      lorebookEntries.filter(({ origin }) => origin === "auto")
    ).toMatchObject(
      gates.cards
        ? [{ name: "Mirelle", anchorEntryId: run.entryId, npc: false }]
        : []
    )
    expect(await world(id)).toMatchObject({
      minutes: gates.world ? 555 : 0,
      npcs: [
        {
          loreEntryId: neris.id,
          mind: gates.world ? "Watch the fog." : "",
          memories: gates.world
            ? [{ text: "I handed over a lantern.", entryId: run.entryId }]
            : [],
        },
      ],
    })
    const rows = await journals(id)
    expect(rows.cards.map(({ entryId }) => entryId)).toEqual(
      gates.cards ? [run.entryId] : []
    )
    expect(rows.world.map(({ entryId }) => entryId)).toEqual(
      gates.world ? [run.entryId] : []
    )
    expect(await background(id)).toEqual([])
  }
)

test("joined cards and world share the passage anchor across retry and undo", async () => {
  const id = await story({ cards: true, world: true, atmosphere: true })
  const neris = await addNpc(id, "Neris", true)
  const offstage = await addNpc(id, "Orinth")
  const proposal = (
    revision: string,
    minuteOfDay: number,
    atmosphere: string
  ) => ({
    cards: {
      ops: [
        createCard(`Mirelle carries the ${revision} lantern.`),
        {
          type: "update",
          loreEntryId: neris.id,
          content: `Neris gave away the ${revision} lantern.`,
        },
      ],
    },
    world: {
      minutesElapsed: 10,
      minuteOfDay,
      npcs: [
        {
          loreEntryId: neris.id,
          ...npcDetails(
            `I handed over the ${revision} lantern.`,
            `Look for the ${revision} skiff.`
          ),
        },
        {
          cardName: "Mirelle",
          ...npcDetails(
            `I took the ${revision} lantern.`,
            `Shield the ${revision} flame.`
          ),
        },
      ],
    },
    atmosphere,
  })

  async function expectTake(
    entryId: string,
    revision: string,
    minutes: number,
    tintHue: number
  ) {
    const saved = await workspace(id)
    expect(saved.story.entries.map(({ id }) => id)).toEqual([entryId])
    expect(saved.story.tintHue).toBe(tintHue)
    expect(
      saved.lorebookEntries.find(({ id }) => id === neris.id)?.content
    ).toBe(`Neris gave away the ${revision} lantern.`)
    const auto = saved.lorebookEntries.filter(({ origin }) => origin === "auto")
    expect(auto).toMatchObject([
      {
        name: "Mirelle",
        content: `Mirelle carries the ${revision} lantern.`,
        anchorEntryId: entryId,
        npc: true,
      },
    ])
    const mirelle = auto[0]!
    const state = await world(id)
    expect(state.minutes).toBe(minutes)
    expect(state.npcs).toHaveLength(3)
    expect(
      state.npcs.find(({ loreEntryId }) => loreEntryId === mirelle.id)
    ).toMatchObject({
      mind: `Shield the ${revision} flame.`,
      memories: [
        {
          text: `I took the ${revision} lantern.`,
          importance: 3,
          entryId,
          minutes,
        },
      ],
    })
    expect(
      state.npcs.find(({ loreEntryId }) => loreEntryId === neris.id)
    ).toMatchObject({
      mind: `Look for the ${revision} skiff.`,
      memories: [
        { text: `I handed over the ${revision} lantern.`, entryId, minutes },
      ],
    })
    expect(
      state.npcs.find(({ loreEntryId }) => loreEntryId === offstage.id)
    ).toMatchObject({
      mind: "",
      memories: [],
    })
    return mirelle.id
  }

  const first = await generate(id, {
    last: "The blue flame flickered as the blue skiff passed.",
    observe: proposal("blue", 540, "lagoon"),
  })
  expect(first.director.flatMap(({ messages }) => messages)).toContainEqual({
    role: "tool",
    tool_name: "story_write",
    content: first.text,
  })
  const mirelleId = await expectTake(first.entryId, "blue", 540, 200)
  const retry = await generate(id, {
    retry: first.entryId,
    last: "The red flame flickered as the red skiff passed.",
    observe: proposal("red", 660, "ember"),
  })
  const retriedMirelleId = await expectTake(retry.entryId, "red", 660, 25)
  expect(retriedMirelleId).not.toBe(mirelleId)

  const rows = await journals(id)
  for (const journal of [rows.cards, rows.revisions, rows.world]) {
    expect(journal.map(({ entryId }) => entryId).sort()).toEqual(
      [first.entryId, retry.entryId].sort()
    )
  }
  await api(`${storyPath(id)}/undo`, {})
  expect(await expectTake(first.entryId, "blue", 540, 200)).toBe(mirelleId)
  expect(await background(id)).toEqual([])
}, 15_000)

test.each([
  ["missing observer output", {}],
  ["partial Stop", { stop: true }],
  ["legacy story", { legacy: true }],
])(
  "uses the legacy passes once after %s",
  async (_name, mode) => {
    const { legacy, stop } = mode as { legacy?: boolean; stop?: boolean }
    const id = await story({
      cards: true,
      world: true,
      atmosphere: true,
      legacy,
    })
    const chatStart = chats.length
    const run = await generate(id, { stop })
    expect(run.text).toBe(stop ? firstChunk : firstChunk + lastChunk)
    if (legacy) expect(run.director).toEqual([])
    else
      expect(
        run.director.some((chat) => offered(chat).includes("story_observe"))
      ).toBe(!stop)

    await expectBackground(id, ["cards", "world", "atmosphere"])
    const fallback = chats.slice(chatStart)
    const prompt = (model: string) =>
      fallback.find((chat) => chat.model === model)?.messages.at(-1)?.content
    expect(JSON.parse(prompt("cards")!)).toMatchObject({
      passages: [{ text: run.text.trim() }],
    })
    expect(JSON.parse(prompt("world")!)).toMatchObject({
      passage: run.text.trim(),
    })
    const saved = await workspace(id)
    expect(saved.story.entries).toMatchObject([
      { id: run.entryId, text: run.text.trim() },
    ])
    expect(saved.story.tintHue).toBe(60)
    const auto = saved.lorebookEntries.filter(({ origin }) => origin === "auto")
    expect(auto).toMatchObject([
      {
        name: "Mirelle",
        content: "Mirelle received a lantern in the legacy card pass.",
        npc: true,
        anchorEntryId: run.entryId,
      },
    ])
    expect(await world(id)).toMatchObject({
      minutes: 480,
      npcs: [
        {
          loreEntryId: auto[0]!.id,
          mind: "Watch the pier.",
          memories: [
            { text: "I saw the lantern change hands.", entryId: run.entryId },
          ],
        },
      ],
    })
    const rows = await journals(id)
    expect(rows.cards.map(({ entryId }) => entryId)).toEqual([run.entryId])
    expect(rows.world.map(({ entryId }) => entryId)).toEqual([run.entryId])
  },
  15_000
)

test("rolling recap still runs through its own scheduler on an observed turn", async () => {
  const id = await story({ atmosphere: true })
  await api(`${storyPath(id)}/profile`, { profileId: null })
  await api(
    `${storyPath(id)}/generation-settings`,
    { contextWindow: 2048 },
    "PATCH"
  )
  const opening = await api<{ entry: { id: string } }>("/api/entries", {
    storyId: id,
    mode: "narration",
    text: "The harbor was quiet as you waited for the tide.\n\n".repeat(300),
  })
  await generate(id, { observe: { atmosphere: "lagoon" } })
  await expectBackground(id, ["summarize"])
  expect((await workspace(id)).story.tintHue).toBe(200)
  const db = await getDb()
  expect(
    await db.select().from(storyRecaps).where(eq(storyRecaps.storyId, id))
  ).toMatchObject([{ throughEntryId: opening.entry.id, text: recapText }])
}, 15_000)

test("a world write failure rolls back its dependent finish hook and retry", async () => {
  const id = await story({ cards: true, world: true })
  await api(`${storyPath(id)}/world/patch`, {
    ops: [{ type: "set-clock", minutes: 480 }],
  })
  const permissions = ["world.read", "state.write"] as const
  expect(
    await installModule(
      {
        storyId: id,
        manifest: manifestFixture({
          id: "clock-watch",
          permissions: [...permissions],
          state: [
            { key: "finished", scope: "module", schema: { type: "boolean" } },
          ],
          tools: [
            {
              name: "mark",
              description: "Mark the finish.",
              stages: ["output"],
              permissions: [...permissions],
              parameters: {
                type: "object",
                properties: { value: { type: "boolean" } },
                required: ["value"],
                additionalProperties: false,
              },
              handler: { kind: "builtin", name: "state.set" },
              config: { key: "finished" },
            },
          ],
          hooks: [
            {
              id: "finish",
              event: "turn.finish",
              target: { kind: "tool", tool: "mark" },
              permissions: [...permissions],
              arguments: { value: true },
              required: true,
            },
          ],
        }),
      },
      NO_ORIGIN
    )
  ).toMatchObject({ ok: true })

  const first = await generate(id, {
    first: "The skiff turned. ",
    observe: { cards: { ops: [] }, world: { minutesElapsed: 5, npcs: [] } },
  })
  const db = await getDb()
  const moduleEffects = () =>
    db
      .select()
      .from(engineStateEffects)
      .where(eq(engineStateEffects.storyId, id))
  expect(await moduleEffects()).toMatchObject([{ entryId: first.entryId }])
  expect((await world(id)).minutes).toBe(485)

  // Hold publication after the providers finish and issue Stop against the still-visible run.
  const locked = Promise.withResolvers<number>()
  const release = Promise.withResolvers<void>()
  const started = Promise.withResolvers<string>()
  const takeLock = Promise.withResolvers<void>()
  const blocker = db.transaction(async (tx) => {
    await takeLock.promise
    const result = await tx.execute<{ pid: number }>(
      sql`SELECT pg_backend_pid() AS pid FROM stories WHERE id = ${id} FOR NO KEY UPDATE`
    )
    locked.resolve(result.rows[0]!.pid)
    await release.promise
  })
  const finishing = generate(id, {
    started: started.resolve,
    first: "The skiff turned. ",
    retry: first.entryId,
    duringNarration: async () => {
      takeLock.resolve()
      await locked.promise
    },
    observe: { cards: { ops: [] }, world: { minutesElapsed: 5, npcs: [] } },
  })
  try {
    const pid = await locked.promise
    const deadline = Date.now() + 4000
    for (;;) {
      const wait = await db.execute(
        sql`SELECT 1 FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid)) AND query LIKE '%for update%'`
      )
      if (wait.rows.length) break
      if (Date.now() >= deadline)
        throw new Error("Publication did not wait for the story lock")
      await Bun.sleep(10)
    }
    await api(
      storyPath(id) + "/generation",
      { runId: await started.promise },
      "DELETE"
    )
  } finally {
    release.resolve()
    await blocker
  }
  const published = await finishing
  expect(published.end).toMatchObject({
    status: "ok",
    entryId: published.entryId,
  })
  expect((await world(id)).minutes).toBe(485)
  // Undo the successful retry so the injected failure below starts from the original take.
  await api(storyPath(id) + "/undo", {})
  const beforeFailure = await moduleEffects()
  const beforeEntries = await db
    .select()
    .from(storyEntries)
    .where(eq(storyEntries.storyId, id))
  const beforePatches = (await journals(id)).world

  const name = `fixture_${crypto.randomUUID().replaceAll("-", "")}`
  const trigger = sql.identifier(name)
  const attempt = sql.identifier(`${name}_attempt`)
  const attemptLiteral = sql.raw(`'${name}_attempt'`)
  const storyLiteral = sql.raw(`'${id.replaceAll("'", "''")}'`)
  try {
    // Sequence increments survive rollback, proving the trigger rejected the write.
    await db.execute(sql`CREATE SEQUENCE ${attempt}`)
    await db.execute(sql`CREATE FUNCTION ${trigger}() RETURNS trigger AS $$
      BEGIN
        PERFORM nextval(${attemptLiteral});
        RAISE EXCEPTION 'Fixture rejected a world patch';
      END;
      $$ LANGUAGE plpgsql`)
    await db.execute(sql`CREATE TRIGGER ${trigger} BEFORE INSERT ON ${worldPatches}
      FOR EACH ROW WHEN (NEW.story_id = ${storyLiteral} AND NEW.source = 'world')
      EXECUTE FUNCTION ${trigger}()`)

    const failed = await runTurn(id, {
      retry: first.entryId,
      observe: {
        cards: { ops: [createCard()] },
        world: {
          minutesElapsed: 20,
          npcs: [
            {
              cardName: "Mirelle",
              ...npcDetails("I took the lantern.", "Watch the fog."),
            },
          ],
        },
      },
    })
    expect(failed.text).toBe(firstChunk + lastChunk)
    expect(failed.end).toMatchObject({ status: "error", entryId: null })
    const attempts = await db.execute<{
      last_value: string
      is_called: boolean
    }>(sql`SELECT last_value, is_called FROM ${attempt}`)
    expect(attempts.rows).toEqual([{ last_value: "1", is_called: true }])
    expect(await moduleEffects()).toEqual(beforeFailure)
    expect(
      await db.select().from(storyEntries).where(eq(storyEntries.storyId, id))
    ).toEqual(beforeEntries)
    expect(
      await db
        .select()
        .from(lorebookEntries)
        .where(eq(lorebookEntries.storyId, id))
    ).toEqual([])
    const journal = await journals(id)
    expect(journal.cards).toEqual([])
    expect(journal.world).toEqual(beforePatches)
    expect((await world(id)).minutes).toBe(485)
    expect(await background(id)).toEqual([])
  } finally {
    await db.execute(sql`DROP TRIGGER IF EXISTS ${trigger} ON ${worldPatches}`)
    await db.execute(sql`DROP FUNCTION IF EXISTS ${trigger}()`)
    await db.execute(sql`DROP SEQUENCE IF EXISTS ${attempt}`)
  }
}, 15_000)

test("enabling Living World mid-passage schedules the anchor; an older gap permits agent observations", async () => {
  const id = await story({})
  const duringNarration = async () => {
    await api(
      storyPath(id),
      { features: { world: { enabled: true } } },
      "PATCH"
    )
    await api(storyPath(id) + "/tint/auto", { auto: true }, "PATCH")
  }
  await generate(id, { duringNarration })
  await expectBackground(id, ["world", "atmosphere"])
  const gap = await story({})
  await generate(gap)
  await api(storyPath(gap), { features: { world: { enabled: true } } }, "PATCH")
  const observed = await generate(gap, {
    observe: { world: { minutesElapsed: 4, npcs: [] }, atmosphere: "keep" },
  })
  expect(
    observed.director.some((chat) =>
      chat.tools?.some((tool) => tool.function.name === "story_observe")
    )
  ).toBe(true)
  expect(
    (await journals(gap)).world.some((row) => row.entryId === observed.entryId)
  ).toBe(true)
  expect(await background(gap)).toHaveLength(0)
})

test("disabling the engine during narration hands auto tint to the legacy runner", async () => {
  const id = await story({ atmosphere: true })
  await generate(id, {
    duringNarration: async () => {
      await api(
        storyPath(id),
        { features: { engine: { enabled: false } } },
        "PATCH"
      )
    },
    observe: { atmosphere: "lagoon" },
  })
  await expectBackground(id, ["atmosphere"])
  expect((await workspace(id)).story.tintHue).toBe(60)
})

test.each(["full", "delta"])(
  "a retry committing during a %s snapshot is delivered by the next delta",
  async (mode) => {
    const db = await getDb()
    const id = await story({ legacy: true })
    const first = await generate(id)
    await story({ atmosphere: true })
    const path = "/api/store/snapshot"
    type Snapshot = {
      serverTime: string
      rows: { id: string; version: string }[]
    }
    const read = (url: string): Promise<Snapshot> =>
      request(url).then((r) => r.json())
    const locked = Promise.withResolvers<number>()
    const release = Promise.withResolvers<void>()
    // Block the tint projection after the story/version SELECT has established the snapshot.
    const blocker = db.transaction(async (tx) => {
      await tx.execute(
        sql`LOCK TABLE engine_state_effects IN ACCESS EXCLUSIVE MODE`
      )
      const pid = await tx.execute<{ pid: number }>(
        sql`SELECT pg_backend_pid() AS pid`
      )
      locked.resolve(pid.rows[0]!.pid)
      await release.promise
    })
    const pid = await locked.promise
    const reading = read(
      mode === "full" ? path : path + "?since=2000-01-01T00:00:00.000Z"
    )
    try {
      const deadline = Date.now() + 4000
      for (;;) {
        const waiting = await db.execute(
          sql`SELECT 1 FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid)) AND query LIKE '%engine_state_effects%'`
        )
        if (waiting.rows.length) break
        if (Date.now() >= deadline)
          throw new Error("Snapshot did not wait for its tint projection")
        await Bun.sleep(10)
      }
      await generate(id, { retry: first.entryId, first: "A new take. " })
    } finally {
      release.resolve()
      await blocker
    }
    const before = await reading
    const after = await read(
      path + "?since=" + encodeURIComponent(before.serverTime)
    )
    const oldRow = before.rows.find((row) => row.id === id)
    const newRow = after.rows.find((row) => row.id === id)
    expect(oldRow).toBeDefined()
    expect(newRow).toBeDefined()
    expect(newRow!.version > oldRow!.version).toBe(true)
  },
  15000
)
