// Run after bun run build with DRAFT_ZERO_TEST_DATABASE_URL set to a throwaway PG.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { closeDb, getDb, migrateOnce } from "../db/harness"
import { engineHost } from "../fixtures/engine-host"
import type { RunWireEvent } from "@/lib/sync/types"
import { manifestFixture } from "@/lib/generation/engine/modules/fixtures"

const { installModule, updateModule } =
  await import("@/lib/generation/engine/modules/service")
const { NO_ORIGIN } = await import("@/lib/services/context")
const { engineStateEffects } = await import("@/lib/db/schema")

const LANTERN = `
function run(input) {
  if (input.event && input.event.name === "turn.start") {
    if (input.args.hang) for (;;) {}
    return "ready"
  }
  if (input.event && input.event.name === "turn.beforeWrite")
    return "Mention the lantern's light."
  if (input.event && input.event.name === "turn.afterWrite")
    return {
      result: "saw",
      ops: [{ type: "set", address: { scope: "module", key: "seen" }, value: input.passage.length }],
    }
  const cell = input.state.find((c) => c.address.key === "lit")
  const lit = (cell ? cell.value : 0) + 1
  return {
    result: JSON.stringify({ lit, roll: Math.floor(Math.random() * 6) + 1, at: Date.now() }),
    ops: [{ type: "set", address: { scope: "module", key: "lit" }, value: lit }],
  }
}`

function lantern(hang = false) {
  const hook = (
    id: string,
    event: "turn.start" | "turn.beforeWrite" | "turn.afterWrite",
    permissions: ("state.write" | "narration.direct")[],
    extra: { arguments?: Record<string, unknown> } = {}
  ) => ({
    id,
    event,
    target: { kind: "script" as const, script: "main" },
    permissions,
    required: true,
    ...extra,
  })
  return manifestFixture({
    id: "lantern",
    name: "Lantern",
    permissions: ["state.read", "state.write", "narration.direct"],
    skills: [{ id: "light", name: "Light", markdown: "Light it first." }],
    resources: [{ path: "main.js", mediaType: "text/plain", content: LANTERN }],
    scripts: [
      {
        id: "main",
        runtime: "javascript",
        entry: "main.js",
        permissions: ["state.read", "state.write", "narration.direct"],
      },
    ],
    state: [
      { key: "lit", scope: "module", schema: { type: "integer" } },
      { key: "seen", scope: "module", schema: { type: "integer" } },
    ],
    tools: [
      {
        name: "light",
        description: "Light the lantern.",
        stages: ["input"],
        permissions: ["state.read", "state.write"],
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        handler: { kind: "script", script: "main" },
      },
    ],
    hooks: [
      hook("start", "turn.start", [], { arguments: { hang } }),
      hook("direct", "turn.beforeWrite", ["narration.direct"]),
      hook("after", "turn.afterWrite", ["state.write"]),
    ],
  })
}

beforeAll(migrateOnce)
afterAll(closeDb)

async function serve(env: Record<string, string>, ollama: string) {
  const app = Bun.spawn(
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
        ...process.env,
        NODE_ENV: "production",
        DATABASE_URL: process.env.DRAFT_ZERO_TEST_DATABASE_URL,
        OPENROUTER_API_KEY: "",
        OLLAMA_BASE_URL: ollama,
        STORY_AGENT_MAX_COST_USD: "",
        NEXT_TELEMETRY_DISABLED: "1",
        ...env,
      },
      stdout: "pipe",
      stderr: "inherit",
    }
  )
  const reader = app.stdout.getReader()
  let output = ""
  let base = ""
  while (!base) {
    const { value, done } = await reader.read()
    if (done) throw new Error("Next exited before serving the test app")
    output += new TextDecoder().decode(value)
    base = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0] ?? ""
  }
  reader.releaseLock()
  return { app, base }
}

test("a scripted module runs in the sandbox through the production HTTP server", async () => {
  const feedback: string[] = []
  const host = engineHost(undefined, ({ messages, tools = [] }) => {
    const names = tools.map((t) => t.function.name)
    for (const message of messages)
      if (message.role === "tool") feedback.push(message.content)
    const last = messages.at(-1)!
    if (!names.includes("story_write")) return []
    if (last.tool_name === "lantern__light")
      return [{ name: "story_write", arguments: {} }]
    if (last.tool_name === "skill_load")
      return [{ name: "lantern__light", arguments: {} }]
    return [{ name: "skill_load", arguments: { skill: "lantern" } }]
  })
  const servers: Awaited<ReturnType<typeof serve>>[] = []
  try {
    const on = await serve(
      { STORY_MODULE_SCRIPTS: "quickjs" },
      String(host.server.url)
    )
    servers.push(on)
    const api = (base: string, path: string, body?: unknown, method = "POST") =>
      fetch(base + path, {
        method,
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const created = await (
      await api(on.base, "/api/stories", { title: "Lantern fixture" })
    ).json()
    const id = created.data.id as string
    const engine = await api(
      on.base,
      "/api/stories/" + id,
      {
        features: {
          engine: { enabled: true, agentModelId: "ollama:director" },
        },
      },
      "PATCH"
    )
    expect(engine.ok).toBe(true)
    expect(
      (await installModule({ storyId: id, manifest: lantern() }, NO_ORIGIN)).ok
    ).toBe(true)

    async function generate(base: string) {
      const path = "/api/stories/" + id + "/generation"
      const start = await (
        await api(base, path, {
          turnId: crypto.randomUUID(),
          modelId: "ollama:narrator",
          requestKind: "continue",
        })
      ).json()
      expect(start.ok).toBe(true)
      const runId = start.data.runId as string
      const stream = await fetch(
        base +
          "/api/generation/subscribe?" +
          new URLSearchParams({ storyId: id, runId })
      )
      const frames = (await stream.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as RunWireEvent)
      return { runId, end: frames.at(-1) }
    }

    const db = await getDb()
    const effects = () =>
      db
        .select()
        .from(engineStateEffects)
        .where(eq(engineStateEffects.storyId, id))

    const first = await generate(on.base)
    expect(first.end).toMatchObject({ status: "ok", entryId: first.runId })
    expect(host.narratorPrompts.at(-1)).toContain(
      "Mention the lantern's light."
    )
    const lit = feedback
      .map((f) => f.match(/^\{"lit":1,"roll":(\d),"at":(\d+)\}$/))
      .find(Boolean)
    expect(lit).toBeDefined()
    expect(Math.abs(Number(lit![2]) - Date.now())).toBeLessThan(60_000)
    const rows = await effects()
    expect(rows).toHaveLength(1)
    expect(JSON.parse(rows[0].opsJson)).toEqual([
      {
        moduleId: "lantern",
        op: { type: "set", address: { scope: "module", key: "lit" }, value: 1 },
      },
      {
        moduleId: "lantern",
        op: {
          type: "set",
          address: { scope: "module", key: "seen" },
          value: host.passage.length,
        },
      },
    ])

    // A required hook that never returns fails the turn, and the server keeps answering meanwhile.
    expect(
      (await updateModule({ storyId: id, manifest: lantern(true) }, NO_ORIGIN))
        .ok
    ).toBe(true)
    const narrations = host.narratorPrompts.length
    const hung = generate(on.base)
    const probe = performance.now()
    expect((await api(on.base, "/api/stories", undefined, "GET")).ok).toBe(true)
    expect(performance.now() - probe).toBeLessThan(1_000)
    expect((await hung).end).toMatchObject({ status: "error", entryId: null })
    expect(host.narratorPrompts).toHaveLength(narrations)
    expect(await effects()).toHaveLength(1)

    // Without the opt-in, the required script hooks cannot bind and the turn fails closed.
    expect(
      (await updateModule({ storyId: id, manifest: lantern() }, NO_ORIGIN)).ok
    ).toBe(true)
    on.app.kill()
    await on.app.exited
    const off = await serve(
      { STORY_MODULE_SCRIPTS: "" },
      String(host.server.url)
    )
    servers.push(off)
    const closed = await generate(off.base)
    expect(closed.end).toMatchObject({ status: "error", entryId: null })
    expect(host.narratorPrompts).toHaveLength(narrations)
    expect(await effects()).toHaveLength(1)
  } finally {
    for (const { app } of servers) {
      app.kill()
      await app.exited
    }
    await host.server.stop(true)
  }
}, 60_000)
