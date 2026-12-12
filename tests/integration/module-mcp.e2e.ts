// Run after bun run build with DRAFT_ZERO_TEST_DATABASE_URL set to a throwaway PG.
// Drives the module authoring tools over real MCP HTTP requests to the built app.
import { afterAll, beforeAll, expect, test } from "bun:test"

import { closeDb, migrateOnce } from "../db/harness"
import { engineHost } from "../fixtures/engine-host"
import { manifestFixture } from "@/lib/generation/engine/modules/fixtures"

beforeAll(migrateOnce)
afterAll(closeDb)

const bell = manifestFixture({
  id: "bell",
  name: "Bell",
  permissions: ["state.read", "state.write"],
  skills: [{ id: "ringing", name: "Ringing", markdown: "Ring once." }],
  state: [
    { key: "rings", scope: "module", schema: { type: "integer" } },
    { key: "rang", scope: "story", schema: { type: "boolean" } },
  ],
  tools: [
    {
      name: "ring",
      description: "Ring the bell.",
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
      name: "mark",
      description: "Mark that the bell rang.",
      stages: ["output"],
      permissions: ["state.write"],
      parameters: {
        type: "object",
        properties: { value: { type: "boolean" } },
        required: ["value"],
        additionalProperties: false,
      },
      handler: { kind: "builtin", name: "state.set" },
      config: { key: "rang" },
    },
  ],
  hooks: [
    {
      id: "marker",
      event: "turn.afterWrite",
      target: { kind: "tool", tool: "mark" },
      permissions: ["state.write"],
      arguments: { value: true },
      required: true,
    },
  ],
})

interface ToolAnswer {
  isError?: boolean
  text: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions walk arbitrary structured content
  data: Record<string, any>
}

test("module authoring tools over MCP HTTP against the built app", async () => {
  const subscribed = Promise.withResolvers<void>()
  const host = engineHost(
    undefined,
    ({ messages, tools = [] }) => {
      const names = tools.map((t) => t.function.name)
      if (!names.includes("story_write")) return []
      const last = messages.at(-1)!
      if (last.tool_name === "skill_load")
        return [{ name: "bell__ring", arguments: { by: 1 } }]
      if (last.tool_name === "bell__ring")
        return [{ name: "story_write", arguments: {} }]
      return [{ name: "skill_load", arguments: { skill: "bell" } }]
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
  let rpcId = 0
  const api = (path: string, body: unknown, method = "POST") =>
    fetch(base + path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  async function rpc(method: string, params: unknown) {
    const response = await fetch(base + "/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    })
    expect(response.status).toBe(200)
    const body = await response.text()
    const payload = body.startsWith("{")
      ? body
      : (body.match(/^data: (.*)$/m)?.[1] ?? "")
    const message = JSON.parse(payload)
    if (message.error) throw new Error(message.error.message)
    return message.result
  }
  async function call(
    name: string,
    args: Record<string, unknown>
  ): Promise<ToolAnswer> {
    const result = await rpc("tools/call", { name, arguments: args })
    return {
      isError: result.isError,
      text: result.content.map((c: { text: string }) => c.text).join("\n"),
      data: result.structuredContent,
    }
  }

  try {
    const reader = app.stdout.getReader()
    let output = ""
    while (!base) {
      const { value, done } = await reader.read()
      if (done) throw new Error("Next exited before serving the test app")
      output += new TextDecoder().decode(value)
      base = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0] ?? ""
    }
    reader.releaseLock()

    const listed = await rpc("tools/list", {})
    expect(listed.tools.map((t: { name: string }) => t.name)).toEqual(
      expect.arrayContaining([
        "modules",
        "engine_state",
        "test_module",
        "module_write",
        "uninstall_module",
      ])
    )

    const storyId = (
      await (await api("/api/stories", { title: "Bell" })).json()
    ).data.id as string
    expect(
      (
        await api(
          "/api/stories/" + storyId,
          {
            features: {
              engine: { enabled: true, agentModelId: "ollama:director" },
            },
          },
          "PATCH"
        )
      ).ok
    ).toBe(true)

    // Every schema problem comes back at once, and nothing is installed.
    const invalid = await call("module_write", {
      storyId,
      action: "install",
      manifest: { ...bell, id: "Bell!", version: "one" },
    })
    expect(invalid.isError).toBe(true)
    expect(invalid.text).toContain("id: A module id")
    expect(invalid.text).toContain("version: Use a MAJOR.MINOR.PATCH version.")

    const dry = await call("test_module", {
      storyId,
      manifest: bell,
      calls: [{ tool: "bell__ring", stage: "input", args: { by: 1 } }],
      passage: "The bell rang.",
    })
    expect(dry.isError).toBeUndefined()
    expect(dry.data.report).toMatchObject({
      wouldRefuse: null,
      bound: ["bell"],
      issues: [],
      ready: true,
    })
    expect(dry.data.report.changes).toHaveLength(2)
    expect((await call("modules", { storyId })).data.modules).toEqual([])

    const installed = await call("module_write", {
      storyId,
      action: "install",
      manifest: bell,
    })
    expect(installed.data).toMatchObject({
      moduleId: "bell",
      enabled: true,
      bound: true,
      issues: [],
    })
    const overview = await call("modules", { storyId })
    expect(overview.data).toMatchObject({
      engineEnabled: true,
      turnBlocked: null,
      totalIssues: 0,
      bound: ["bell"],
      modules: [{ moduleId: "bell", bound: true, tools: 2, hooks: 1 }],
    })
    const detail = await call("modules", { storyId, moduleId: "bell" })
    expect(
      detail.data.module.tools.map((t: { wireName: string }) => t.wireName)
    ).toEqual(["bell__ring", "bell__mark"])
    expect(
      (await call("modules", { storyId, moduleId: "bell", skill: "ringing" }))
        .data.text
    ).toBe("Ring once.")

    const path = "/api/stories/" + storyId + "/generation"
    const start = await (
      await api(path, {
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
    subscribed.resolve()
    const end = JSON.parse((await stream.text()).trim().split("\n").at(-1)!)
    expect(end).toMatchObject({ status: "ok", entryId: runId })

    const state = await call("engine_state", { storyId })
    expect(state.data.cells).toEqual([
      { owner: "bell", address: { scope: "module", key: "rings" }, value: 1 },
      { owner: "bell", address: { scope: "story", key: "rang" }, value: true },
    ])
    const [turn] = state.data.turns
    expect(turn).toMatchObject({
      runId,
      requestKind: "continue",
      status: "ok",
      modules: ["bell"],
      blocked: null,
      passage: { live: true },
    })
    expect(
      turn.calls.map((c: { tool: string; outcome: string }) => [
        c.tool,
        c.outcome,
      ])
    ).toEqual([
      ["skill_load", "ok"],
      ["bell__ring", "ok"],
    ])
    expect(JSON.stringify(state.data.turns)).not.toContain(host.passage)

    const atPassage = await call("engine_state", {
      storyId,
      position: turn.passage.position,
    })
    expect(atPassage.data.passage).toMatchObject({
      entryId: runId,
      effectCount: 2,
      attribution: "exact",
    })
    const roles = atPassage.data.passage.rounds.map(
      (r: { role: string }) => r.role
    )
    expect(roles).not.toContain("unlinked")
    expect(roles.filter((r: string) => r === "narrator")).toHaveLength(1)
    // The output stage asks the agent again after narration.
    expect(roles.at(-1)).toBe("agent")
    expect(roles.filter((r: string) => r === "agent").length).toBeGreaterThan(0)

    const disabled = await call("module_write", {
      storyId,
      action: "disable",
      moduleId: "bell",
    })
    expect(disabled.data).toMatchObject({ enabled: false, bound: false })
    const removed = await call("uninstall_module", {
      storyId,
      moduleId: "bell",
    })
    expect(removed.data).toEqual({ storyId, moduleId: "bell", removed: true })
    const missing = await call("modules", { storyId, moduleId: "bell" })
    expect(missing.isError).toBe(true)
    expect(missing.text).toContain("bell is not installed")
  } finally {
    subscribed.resolve()
    app.kill()
    await app.exited
    await host.server.stop(true)
  }
}, 60_000)
