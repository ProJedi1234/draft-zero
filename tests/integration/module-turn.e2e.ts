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
const { engineStateEffects, storyEntries, lorebookEntries } =
  await import("@/lib/db/schema")

const expectedOps = [
  {
    moduleId: "harbor",
    op: { type: "set", address: { scope: "module", key: "rings" }, value: 1 },
  },
  {
    moduleId: "harbor",
    op: {
      type: "set",
      address: { scope: "module", key: "cleared" },
      value: true,
    },
  },
]

function harbor(
  gate:
    "turn.beforeWrite" | "turn.afterWrite" | "turn.finish" = "turn.beforeWrite"
) {
  return manifestFixture({
    id: "harbor",
    name: "Harbor",
    permissions: ["state.read", "state.write"],
    skills: [
      {
        id: "bells",
        name: "Bell watch",
        markdown: "Ring once before casting off.",
      },
    ],
    state: [
      { key: "rings", scope: "module", schema: { type: "integer" } },
      { key: "cleared", scope: "module", schema: { type: "boolean" } },
    ],
    tools: [
      {
        name: "ring",
        description: "Ring once.",
        stages: ["input"],
        permissions: ["state.read", "state.write"],
        parameters: {
          type: "object",
          properties: { by: { type: "integer", enum: [1] } },
          required: ["by"],
          additionalProperties: false,
        },
        handler: { kind: "builtin", name: "state.adjust" },
        config: { key: "rings" },
      },
      {
        name: "clear",
        description: "Clear the departure.",
        stages: [gate === "turn.beforeWrite" ? "input" : "output"],
        permissions: ["state.read", "state.write"],
        parameters: {
          type: "object",
          properties: { value: { type: "boolean" } },
          required: ["value"],
          additionalProperties: false,
        },
        when: { key: "rings", equals: gate === "turn.finish" ? 2 : 1 },
        handler: { kind: "builtin", name: "state.set" },
        config: { key: "cleared" },
      },
    ],
    hooks: [
      {
        id: "clearance",
        event: gate,
        target: { kind: "tool", tool: "clear" },
        permissions: ["state.read", "state.write"],
        arguments: { value: true },
        required: true,
      },
    ],
  })
}

beforeAll(migrateOnce)
afterAll(closeDb)

test("an installed module owns one reversible turn through the production HTTP server", async () => {
  const characterMatches: { id: string; name: string }[][] = []
  const calls: string[][] = []
  const feedback: string[] = []
  let skipOperation: "write" | "exhaust" | undefined
  const subscribed = Promise.withResolvers<void>()
  const host = engineHost(
    undefined,
    ({ messages, tools = [] }) => {
      const names = tools.map((t) => t.function.name)
      calls.push(names)
      const last = messages.at(-1)!
      for (const message of messages)
        if (message.role === "tool") feedback.push(message.content)
      if (!names.includes("story_write")) {
        if (last.tool_name === "character_lookup") {
          characterMatches.push(JSON.parse(last.content).matches)
        } else if (names.includes("character_lookup")) {
          return [{ name: "character_lookup", arguments: { query: "captain" } }]
        }
        return []
      }
      if (skipOperation === "exhaust")
        return [{ name: "skill_search", arguments: { query: "harbor" } }]
      if (
        !messages.some((m) => m.content?.includes("Skills (load with")) ||
        skipOperation
      )
        return [{ name: "story_write", arguments: {} }]
      if (last.tool_name === "skill_load")
        return [
          { name: "harbor__ring", arguments: { by: 2 } },
          { name: "harbor__ring", arguments: { by: 1 } },
        ]
      if (last.tool_name === "harbor__ring")
        return [
          { name: "story_write", arguments: { direction: "Ring the bell." } },
        ]
      return [{ name: "skill_load", arguments: { skill: "harbor" } }]
    },
    () => subscribed.promise
  )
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
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdout: "pipe",
      stderr: "inherit",
    }
  )
  let base = ""
  async function api(path: string, body: unknown, method = "POST") {
    return fetch(base + path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  }
  async function story() {
    const created = await (
      await api("/api/stories", { title: "Harbor fixture" })
    ).json()
    const id = created.data.id as string
    expect(
      (
        await api(
          "/api/stories/" + id,
          {
            features: {
              engine: { enabled: true, agentModelId: "ollama:director" },
            },
          },
          "PATCH"
        )
      ).ok
    ).toBe(true)
    return id
  }
  async function generate(
    storyId: string,
    variantGroupId?: string,
    checkReceipt = true
  ) {
    const path = "/api/stories/" + storyId + "/generation"
    const request = {
      turnId: crypto.randomUUID(),
      modelId: "ollama:narrator",
      variantGroupId,
      requestKind: variantGroupId ? "retry" : "continue",
    }
    const start = await (await api(path, request)).json()
    expect(start.ok).toBe(true)
    const runId = start.data.runId as string
    const stream = await fetch(
      base +
        "/api/generation/subscribe?" +
        new URLSearchParams({ storyId, runId })
    )
    subscribed.resolve()
    const frames = (await stream.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as RunWireEvent)
    const prose = frames
      .map((f) =>
        f.type === "text" ? f.value : f.type === "run" ? f.text : ""
      )
      .join("")
    if (checkReceipt) expect((await api(path, request)).status).toBe(409)
    return { runId, prose, end: frames.at(-1), frames }
  }
  try {
    // The server reports the ephemeral port assigned to its own socket.
    const reader = app.stdout.getReader()
    let output = ""
    while (!base) {
      const { value, done } = await reader.read()
      if (done) throw new Error("Next exited before serving the test app")
      output += new TextDecoder().decode(value)
      base = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0] ?? ""
    }
    reader.releaseLock()
    const id = await story()
    const installed = await installModule(
      { storyId: id, manifest: harbor() },
      NO_ORIGIN
    )
    expect(installed.ok).toBe(true)
    const db = await getDb()
    const captain = {
      storyId: id,
      name: "Captain Vale",
      category: "character",
      keysJson: "[]",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    const captainId = crypto.randomUUID()
    await db.insert(lorebookEntries).values([
      { ...captain, id: captainId },
      { ...captain, id: crypto.randomUUID(), enabled: false },
      { ...captain, id: crypto.randomUUID(), storyId: await story() },
    ])
    const deleted = crypto.randomUUID()
    await db.insert(lorebookEntries).values({ ...captain, id: deleted })
    await db.delete(lorebookEntries).where(eq(lorebookEntries.id, deleted))
    const first = await generate(id)
    expect(first.end).toMatchObject({ status: "ok", entryId: first.runId })
    expect(first.prose).toBe(host.passage)
    expect(first.frames[0]).toMatchObject({ type: "run", text: "" })
    expect(first.frames.filter((frame) => frame.type === "text")).toHaveLength(
      2
    )
    const snapshot = first.frames[0]
    if (snapshot?.type !== "run" || !snapshot.progress)
      throw new Error("No engine snapshot")
    const steps = snapshot.progress.steps.slice()
    for (const frame of first.frames)
      if (frame.type === "turn-step") steps[frame.index] = frame.step
    expect(steps.some((s) => s.name === "harbor__ring" && s.failed)).toBeTrue()
    expect(
      steps.some(
        (s) => s.kind === "hook" && s.name.includes("clearance") && !s.failed
      )
    ).toBeTrue()
    expect(steps.find((s) => s.kind === "narration")?.firstTextMs).toBeNumber()
    expect(JSON.stringify(steps)).not.toContain(host.passage)
    const history = await (
      await fetch(base + "/api/stories/" + id + "/engine")
    ).json()
    expect(history.data.engine.recentTurns[0]).toMatchObject({
      entryId: first.runId,
      steps,
    })
    const replay = await fetch(
      base +
        "/api/generation/subscribe?" +
        new URLSearchParams({ storyId: id, runId: first.runId })
    )
    const reattached = (await replay.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(reattached.map((f) => f.type)).toEqual(["run", "end"])
    expect(reattached[0].progress.steps).toEqual(steps)
    expect(feedback).toContain(host.passage)
    expect(
      feedback.some((message) => message.includes("must be one of 1"))
    ).toBe(true)
    expect(host.narratorPrompts).toHaveLength(1)
    expect(calls.some((names) => names.includes("harbor__ring"))).toBe(true)
    const effects = () =>
      db
        .select()
        .from(engineStateEffects)
        .where(eq(engineStateEffects.storyId, id))
    const entries = () =>
      db.select().from(storyEntries).where(eq(storyEntries.storyId, id))
    expect(await effects()).toHaveLength(1)
    await db.insert(lorebookEntries).values({
      ...captain,
      id: crypto.randomUUID(),
      origin: "auto",
      anchorEntryId: first.runId,
    })
    const retry = await generate(id, first.runId)
    expect(characterMatches).toEqual([
      [{ id: captainId, name: captain.name }],
      [{ id: captainId, name: captain.name }],
    ])
    expect(retry.end).toMatchObject({ status: "ok", entryId: retry.runId })
    expect(host.narratorPrompts).toHaveLength(2)
    const rows = await effects()
    expect(rows).toHaveLength(2)
    expect(rows.map((row) => JSON.parse(row.opsJson))).toEqual([
      expectedOps,
      expectedOps,
    ])
    expect((await api("/api/stories/" + id + "/undo", {})).ok).toBe(true)
    expect(
      (await entries())
        .filter((e) => e.isActive && !e.deletedAt)
        .map((e) => e.id)
    ).toEqual([first.runId])
    calls.length = 0
    const otherStory = await story()
    const other = await generate(otherStory)
    expect(other.end).toMatchObject({ status: "ok" })
    expect(calls.flat()).not.toContain("skill_load")
    const narrations = host.narratorPrompts.length
    for (skipOperation of ["write", "exhaust"] as const) {
      const blocked = await generate(id, first.runId)
      expect(blocked.end).toMatchObject({ status: "error", entryId: null })
      expect(blocked.prose).toBe("")
      const history = await (
        await fetch(base + "/api/stories/" + id + "/engine")
      ).json()
      expect(history.data.engine.recentTurns[0]).toMatchObject({
        entryId: null,
        status: "error",
        steps: expect.arrayContaining([
          expect.objectContaining({ kind: "hook", failed: true }),
        ]),
      })
    }
    expect(
      (
        await installModule(
          { storyId: otherStory, manifest: harbor() },
          NO_ORIGIN
        )
      ).ok
    ).toBe(true)
    const isolated = await generate(otherStory)
    expect(isolated.end).toMatchObject({ status: "error", entryId: null })
    expect(host.narratorPrompts).toHaveLength(narrations)
    expect(await effects()).toHaveLength(2)
    skipOperation = undefined
    expect(
      (
        await updateModule(
          { storyId: id, manifest: harbor("turn.finish") },
          NO_ORIGIN
        )
      ).ok
    ).toBe(true)
    const unfinished = await generate(id, first.runId)
    expect(unfinished.prose).toBe(host.passage)
    expect(unfinished.end).toMatchObject({ status: "error", entryId: null })
    expect(await effects()).toHaveLength(2)
    expect(
      (
        await updateModule(
          { storyId: id, manifest: harbor("turn.afterWrite") },
          NO_ORIGIN
        )
      ).ok
    ).toBe(true)
    host.fault.interruptNarration = true
    const partial = await generate(id, first.runId)
    expect(partial.prose).toBe("The skiff turned. ")
    expect(partial.end).toMatchObject({ status: "error", entryId: null })
    expect(await effects()).toHaveLength(2)
    expect(await entries()).toHaveLength(2)
    host.fault.interruptNarration = false
    const disabled = await api(
      "/api/stories/" + id,
      { features: { engine: { enabled: false } } },
      "PATCH"
    )
    expect(disabled.ok).toBe(true)
    const callCount = host.models.length
    const legacy = await generate(id, undefined, false)
    expect(legacy.end).toMatchObject({ status: "ok" })
    expect(host.models.slice(callCount)).toEqual(["narrator"])
    expect(await effects()).toHaveLength(2)
  } finally {
    subscribed.resolve()
    app.kill()
    await app.exited
    await host.server.stop(true)
  }
}, 30_000)
