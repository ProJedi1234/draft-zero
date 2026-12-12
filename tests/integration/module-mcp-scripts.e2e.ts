// Run after bun run build with DRAFT_ZERO_TEST_DATABASE_URL set to a throwaway PG.
// The module MCP tools against the built app with module scripts off and on,
// using the reference modules, the QuickJS host and a controlled local model.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { join } from "node:path"
import { eq } from "drizzle-orm"

import { closeDb, getDb, migrateOnce } from "../db/harness"
import { engineHost } from "../fixtures/engine-host"
import { packModule } from "@/examples/modules/pack"
import { manifestFixture } from "@/lib/generation/engine/modules/fixtures"

const { engineStateEffects, generationCalls } = await import("@/lib/db/schema")

beforeAll(migrateOnce)
afterAll(closeDb)

const PILOTS = ["economy", "physiology", "relationships"].map((id) =>
  packModule(join(import.meta.dir, "../../examples/modules", id))
)
const LOOKALIKE = '{"error":"x"}'
const WITHHELD =
  "Scripts did not run: this dry run did not opt in to running them."

/** Tools whose successful text looks like a refusal, and one that never ends. */
const echo = manifestFixture({
  id: "echo",
  name: "Echo",
  resources: [
    {
      path: "say.js",
      mediaType: "text/plain",
      content: `function run(input) { return ${JSON.stringify(LOOKALIKE)} }`,
    },
    {
      path: "spin.js",
      mediaType: "text/plain",
      content: "function run(input) { while (true) {} }",
    },
    { path: "note.txt", mediaType: "text/plain", content: LOOKALIKE },
  ],
  scripts: [
    { id: "say", runtime: "javascript", entry: "say.js", permissions: [] },
    { id: "spin", runtime: "javascript", entry: "spin.js", permissions: [] },
  ],
  tools: [
    {
      name: "say",
      description: "Say something.",
      stages: ["input"],
      permissions: [],
      parameters: {
        type: "object",
        properties: { word: { type: "string", maxLength: 8 } },
        required: ["word"],
        additionalProperties: false,
      },
      handler: { kind: "script", script: "say" },
    },
    {
      name: "spin",
      description: "Never finish.",
      stages: ["input"],
      permissions: [],
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      handler: { kind: "script", script: "spin" },
    },
    {
      name: "note",
      description: "Read the note.",
      stages: ["input"],
      permissions: [],
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      handler: { kind: "builtin", name: "resource.read" },
      config: { path: "note.txt" },
    },
  ],
})

interface ToolAnswer {
  isError?: boolean
  text: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions walk arbitrary structured content
  data: Record<string, any>
}
type Call = { name: string; arguments: Record<string, unknown> }

async function startApp(scripts: boolean) {
  let plan: Call[][] = []
  const host = engineHost(undefined, ({ messages, tools = [] }) => {
    if (!tools.some((t) => t.function.name === "story_write")) return []
    const round = messages.filter((m) => m.role === "assistant").length
    return plan[round] ?? [{ name: "story_write", arguments: {} }]
  })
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
        OLLAMA_BASE_URL: String(host.server.url),
        STORY_AGENT_MAX_COST_USD: "",
        STORY_MODULE_SCRIPTS: scripts ? "quickjs" : "",
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdout: "pipe",
      stderr: "inherit",
    }
  )
  let base = ""
  const reader = app.stdout.getReader()
  let output = ""
  while (!base) {
    const { value, done } = await reader.read()
    if (done) throw new Error("Next exited before serving the test app")
    output += new TextDecoder().decode(value)
    base = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0] ?? ""
  }
  reader.releaseLock()

  const api = (path: string, body: unknown, method = "POST") =>
    fetch(base + path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  let rpcId = 0
  async function call(
    name: string,
    args: Record<string, unknown>
  ): Promise<ToolAnswer> {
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
        params: { name, arguments: args },
      }),
    })
    expect(response.status).toBe(200)
    const body = await response.text()
    const message = JSON.parse(
      body.startsWith("{") ? body : (body.match(/^data: (.*)$/m)?.[1] ?? "")
    )
    if (message.error) throw new Error(message.error.message)
    return {
      isError: message.result.isError,
      text: message.result.content
        .map((c: { text: string }) => c.text)
        .join("\n"),
      data: message.result.structuredContent,
    }
  }
  async function story(title: string) {
    const id = (await (await api("/api/stories", { title })).json()).data
      .id as string
    const patched = await api(
      "/api/stories/" + id,
      {
        features: {
          engine: { enabled: true, agentModelId: "ollama:director" },
        },
      },
      "PATCH"
    )
    expect(patched.ok).toBe(true)
    for (const manifest of PILOTS) {
      const written = await call("module_write", {
        storyId: id,
        action: "install",
        manifest,
      })
      expect(written.isError).toBeUndefined()
      expect(written.data.scripts).toBe(scripts ? "quickjs" : "off")
      expect(written.data.bound).toBe(true)
      const scriptIssues = written.data.issues.filter(
        (i: { kind: string }) => i.kind === "script_unavailable"
      )
      if (scripts) expect(scriptIssues).toEqual([])
      else expect(scriptIssues.length).toBeGreaterThan(0)
    }
    return id
  }
  async function generate(storyId: string, rounds: Call[][]) {
    plan = rounds
    const start = await (
      await api("/api/stories/" + storyId + "/generation", {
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
        new URLSearchParams({ storyId, runId })
    )
    return {
      runId,
      end: JSON.parse((await stream.text()).trim().split("\n").at(-1)!),
    }
  }
  async function stop() {
    app.kill()
    await app.exited
    await host.server.stop(true)
  }
  return { call, story, generate, stop, host }
}

async function durable(storyId: string) {
  const db = await getDb()
  const [effects, calls] = await Promise.all([
    db
      .select()
      .from(engineStateEffects)
      .where(eq(engineStateEffects.storyId, storyId)),
    db
      .select()
      .from(generationCalls)
      .where(eq(generationCalls.storyId, storyId)),
  ])
  return { effects: effects.length, calls: calls.length }
}

const purchase = {
  tool: "economy__purchase",
  stage: "input",
  args: { ref: "stew-1", item: "the usual" },
}

test("with scripts off, reads say so and a dry run refuses to run them", async () => {
  const app = await startApp(false)
  try {
    const storyId = await app.story("Scripts off")
    const listed = await app.call("modules", { storyId })
    expect(listed.data).toMatchObject({ scripts: "off", turnBlocked: null })
    expect(
      listed.data.issues.some(
        (i: { kind: string }) => i.kind === "script_unavailable"
      )
    ).toBe(true)
    const economy = await app.call("modules", { storyId, moduleId: "economy" })
    const bound = Object.fromEntries(
      economy.data.module.tools.map((t: { name: string; bound: boolean }) => [
        t.name,
        t.bound,
      ])
    )
    expect(bound).toMatchObject({ wallet: false, price_list: true })
    expect((await app.call("engine_state", { storyId })).data.scripts).toBe(
      "off"
    )

    const refused = await app.call("test_module", {
      storyId,
      calls: [purchase],
      runScripts: true,
    })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain("this server runs no module scripts")

    const plain = await app.call("test_module", { storyId, calls: [purchase] })
    expect(plain.data.scripts).toBe("off")
    expect(plain.data.report.steps[1]).toMatchObject({
      step: "call economy__purchase",
      ok: false,
    })
    expect(plain.data.report.steps[1].error).toContain("is not offered")
    expect(app.host.models).toEqual([])
    expect(await durable(storyId)).toEqual({ effects: 0, calls: 0 })
  } finally {
    await app.stop()
  }
}, 90_000)

test("with scripts on, reads bind them without running and a dry run runs them only on request", async () => {
  const app = await startApp(true)
  try {
    const storyId = await app.story("Scripts on")
    const listed = await app.call("modules", { storyId })
    expect(listed.data).toMatchObject({
      scripts: "quickjs",
      turnBlocked: null,
      totalIssues: 0,
      bound: ["economy", "physiology", "relationships"],
    })
    const economy = await app.call("modules", { storyId, moduleId: "economy" })
    expect(
      economy.data.module.tools.every((t: { bound: boolean }) => t.bound)
    ).toBe(true)
    const before = await app.call("engine_state", { storyId })
    expect(before.data.scripts).toBe("quickjs")

    // Bound, but not run: every script answers that it was withheld.
    const plain = await app.call("test_module", { storyId, calls: [purchase] })
    expect(plain.data.scripts).toBe("quickjs")
    const step = plain.data.report.steps.find(
      (s: { step: string }) => s.step === "call economy__purchase"
    )
    expect(step).toMatchObject({ ok: false, failure: "refused" })
    expect(step.result).toContain(WITHHELD)
    expect(
      plain.data.report.diagnostics.some((d: { message: string }) =>
        d.message.includes(WITHHELD)
      )
    ).toBe(true)
    expect(plain.data.report.changes).toEqual([])

    const ran = await app.call("test_module", {
      storyId,
      calls: [purchase, { tool: "economy__wallet", stage: "input" }],
      passage: "Mara set down a bowl of stew.",
      runScripts: true,
    })
    expect(ran.isError).toBeUndefined()
    const calls = ran.data.report.steps.filter((s: { step: string }) =>
      s.step.startsWith("call ")
    )
    expect(calls.map((s: { ok: boolean }) => s.ok)).toEqual([true, true])
    expect(JSON.parse(calls[0].result).settled).toMatchObject({
      item: "stew",
      status: "settled",
    })
    expect(ran.data.report.changes.length).toBeGreaterThan(0)

    // The dry run held its state apart: nothing live or durable moved.
    const after = await app.call("engine_state", { storyId })
    expect(after.data.cells).toEqual(before.data.cells)
    expect(app.host.models).toEqual([])
    expect(await durable(storyId)).toEqual({ effects: 0, calls: 0 })

    const install = await app.call("module_write", {
      storyId,
      action: "install",
      manifest: echo,
    })
    expect(install.data).toMatchObject({ scripts: "quickjs", bound: true })
    const timed = await app.call("test_module", {
      storyId,
      calls: [
        { tool: "echo__spin", stage: "input" },
        { tool: "echo__say", stage: "input", args: { word: "hi" } },
        { tool: "echo__say", stage: "input", args: {} },
      ],
      runScripts: true,
    })
    const echoed = timed.data.report.steps.filter((s: { step: string }) =>
      s.step.startsWith("call ")
    )
    expect(
      echoed.map((s: { ok: boolean; failure?: string }) => [s.ok, s.failure])
    ).toEqual([
      [false, "timeout"],
      [true, undefined],
      [false, "invalid"],
    ])
    expect(echoed[1].result).toBe(LOOKALIKE)

    // A live turn traces reported outcomes, never the text.
    const turn = await app.generate(storyId, [
      [{ name: "skill_load", arguments: { skill: "echo" } }],
      [
        { name: "echo__say", arguments: { word: "hi" } },
        { name: "echo__note", arguments: {} },
        { name: "echo__say", arguments: {} },
        { name: "echo__spin", arguments: {} },
      ],
    ])
    expect(turn.end).toMatchObject({ status: "ok", entryId: turn.runId })
    const traced = (await app.call("engine_state", { storyId })).data.turns[0]
    expect(traced.runId).toBe(turn.runId)
    expect(
      traced.calls.map((c: { tool: string; outcome: string }) => [
        c.tool,
        c.outcome,
      ])
    ).toEqual([
      ["skill_load", "ok"],
      ["echo__say", "ok"],
      ["echo__note", "ok"],
      ["echo__say", "invalid"],
      ["echo__spin", "timeout"],
    ])
    expect(JSON.stringify(traced)).not.toContain(LOOKALIKE)
    expect(JSON.stringify(traced)).not.toContain("ran out of time")
  } finally {
    await app.stop()
  }
}, 120_000)
