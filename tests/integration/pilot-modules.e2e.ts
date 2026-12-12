// The reference modules through the production HTTP server, a throwaway
// Postgres, the QuickJS script host and a controlled local model.
//
//   bun run build
//   DRAFT_ZERO_TEST_DATABASE_URL=postgres://…/draft_zero_pilots_test \
//     bun test ./tests/integration/pilot-modules.e2e.ts
import { afterAll, beforeAll, expect, test } from "bun:test"
import { join } from "node:path"
import { eq } from "drizzle-orm"
import { closeDb, getDb, migrateOnce } from "../db/harness"
import { engineHost } from "../fixtures/engine-host"
import type { RunWireEvent } from "@/lib/sync/types"
import { packModule } from "@/examples/modules/pack"
import type { OwnedStateOp } from "@/lib/generation/engine/state/ops"

const { installModule } =
  await import("@/lib/generation/engine/modules/service")
const { createLorebookEntry } = await import("@/lib/services/lorebook")
const { NO_ORIGIN } = await import("@/lib/services/context")
const { engineStateEffects, storyEntries } = await import("@/lib/db/schema")

const MODULES = ["economy", "physiology", "relationships"].map((id) =>
  packModule(join(import.meta.dir, "../../examples/modules", id))
)

type Call = { name: string; arguments: Record<string, unknown> }

beforeAll(migrateOnce)
afterAll(closeDb)

test("the reference modules settle purchases once across retry, undo and stories", async () => {
  /** The agent's input-stage rounds for the next run; story_write follows the last. */
  let plan: Call[][] = []
  const feedback: string[] = []
  const offered: string[][] = []
  const subscribed = Promise.withResolvers<void>()
  const host = engineHost(
    undefined,
    ({ messages, tools = [] }) => {
      const names = tools.map((t) => t.function.name)
      for (const message of messages)
        if (message.role === "tool") feedback.push(message.content)
      if (!names.includes("story_write")) return []
      offered.push(names)
      const round = messages.filter((m) => m.role === "assistant").length
      return (
        plan[round] ?? [
          { name: "story_write", arguments: { direction: "Keep it brief." } },
        ]
      )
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
        STORY_MODULE_SCRIPTS: "quickjs",
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdout: "pipe",
      stderr: "inherit",
    }
  )
  let base = ""
  const api = (path: string, body: unknown, method = "POST") =>
    fetch(base + path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  async function story(title: string, modules: boolean) {
    const created = await (await api("/api/stories", { title })).json()
    const id = created.data.id as string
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
    const mara = await createLorebookEntry(
      { storyId: id, name: "Mara", category: "character", npc: true },
      NO_ORIGIN
    )
    expect(mara.ok).toBe(true)
    if (modules)
      for (const manifest of MODULES)
        expect(
          (await installModule({ storyId: id, manifest }, NO_ORIGIN)).ok
        ).toBe(true)
    return { id, mara: mara.ok ? mara.data.record.id : "" }
  }
  async function generate(
    storyId: string,
    rounds: Call[][],
    variantGroupId?: string
  ) {
    plan = rounds
    feedback.length = 0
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
    // A replayed turn token never opens another provider request.
    expect((await api(path, request)).status).toBe(409)
    return { runId, end: frames.at(-1), feedback: [...feedback] }
  }
  const load = (...skills: string[]): Call[] =>
    skills.map((skill) => ({ name: "skill_load", arguments: { skill } }))
  const call = (name: string, args: Record<string, unknown>): Call => ({
    name,
    arguments: args,
  })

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
    const db = await getDb()
    const effects = async (storyId: string) =>
      (
        await db
          .select()
          .from(engineStateEffects)
          .where(eq(engineStateEffects.storyId, storyId))
      ).map((row) => JSON.parse(row.opsJson) as OwnedStateOp[])
    const valueOf = (ops: OwnedStateOp[], key: string) =>
      ops.findLast((o) => o.op.address.key === key && o.op.type === "set")
        ?.op as { value: unknown } | undefined

    const a = await story("Market fixture", true)
    const shopping = (mara: string) => [
      load("economy", "relationships"),
      [
        call("economy__purchase", { ref: "supper-1", item: "the usual" }),
        call("economy__purchase", { ref: "supper-1", item: "the usual" }),
        call("economy__purchase", { ref: "horse-1", item: "mount" }),
        call("economy__purchase", {
          ref: "ribbon-mara",
          item: "something pretty",
          recipient: mara,
        }),
      ],
    ]

    const first = await generate(a.id, shopping(a.mara))
    expect(first.end).toMatchObject({ status: "ok", entryId: first.runId })
    const results = first.feedback.filter((f) => f.startsWith("{"))
    expect(results.some((f) => f.includes('"duplicate":true'))).toBe(true)
    expect(results.some((f) => f.includes("insufficient_funds"))).toBe(true)
    const prompt = host.narratorPrompts.at(-1)!
    expect(prompt).toContain("Bought 1 × Bowl of tavern stew for 4 crowns")
    expect(prompt).toContain("Gave 1 × Silk ribbon for 8 crowns")
    expect(prompt).not.toContain("Riding horse")

    let rows = await effects(a.id)
    expect(rows).toHaveLength(1)
    expect(valueOf(rows[0], "purse")?.value).toBe(28)
    expect(valueOf(rows[0], "body")?.value).toEqual({
      hunger: 0,
      thirst: 10,
      fatigue: 10,
      warmth: 60,
    })
    expect(valueOf(rows[0], "bond")?.value).toMatchObject({
      affection: 4,
      gifts: 1,
    })

    // Retry recalculates from the state before the slot: one charge, not two.
    const retry = await generate(a.id, shopping(a.mara), first.runId)
    expect(retry.end).toMatchObject({ status: "ok", entryId: retry.runId })
    rows = await effects(a.id)
    expect(rows).toHaveLength(2)
    expect(valueOf(rows[1], "purse")?.value).toBe(28)

    // Undo back past the market: the purse is whole again.
    expect((await api("/api/stories/" + a.id + "/undo", {})).ok).toBe(true)
    expect((await api("/api/stories/" + a.id + "/undo", {})).ok).toBe(true)
    const entries = await db
      .select()
      .from(storyEntries)
      .where(eq(storyEntries.storyId, a.id))
    expect(entries.filter((e) => e.isActive && !e.deletedAt)).toHaveLength(0)
    const after = await generate(a.id, [
      load("economy"),
      [call("economy__wallet", {})],
    ])
    expect(after.end).toMatchObject({ status: "ok" })
    expect(after.feedback.some((f) => f.includes('"purse":40'))).toBe(true)

    // A second story with the same modules keeps its own purse and bonds.
    const b = await story("Second market", true)
    const other = await generate(b.id, [
      load("economy", "relationships"),
      [call("economy__wallet", {}), call("relationships__bonds", {})],
    ])
    expect(other.feedback.some((f) => f.includes('"purse":40'))).toBe(true)
    expect(other.feedback.some((f) => f.includes('"cells":[]'))).toBe(true)
    expect(other.feedback.some((f) => f.includes("supper-1"))).toBe(false)

    // A story without modules never sees them.
    offered.length = 0
    const c = await story("Plain story", false)
    const plain = await generate(c.id, [])
    expect(plain.end).toMatchObject({ status: "ok" })
    expect(offered.flat().some((n) => n.startsWith("economy__"))).toBe(false)
    expect((await effects(c.id)).flat()).toEqual([])
  } finally {
    subscribed.resolve()
    app.kill()
    await app.exited
    await host.server.stop(true)
  }
}, 60_000)
