import { afterAll, beforeAll, expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { closeDb, getDb, migrateOnce } from "./harness"
import { manifestFixture } from "@/lib/generation/engine/modules/fixtures"
import { engineHost } from "../fixtures/engine-host"

const { installModule } =
  await import("@/lib/generation/engine/modules/service")
const { attachRun, findRun } = await import("@/lib/generation/live")
const { NO_ORIGIN } = await import("@/lib/services/context")
const { createStory, updateStoryMeta } = await import("@/lib/services/stories")
const { startGeneration, stopGeneration } =
  await import("@/lib/services/generation")
const { getStoryCostProfile } = await import("@/lib/db/cost-queries")
const { getStory } = await import("@/lib/db/queries")
const { generationCalls } = await import("@/lib/db/schema")

beforeAll(migrateOnce)
afterAll(async () => {
  // The end frame precedes detached post-turn reads. Let them release the pool.
  const jobs = globalThis as typeof globalThis & {
    __draftZeroPostTurn: Map<string, unknown>
    __draftZeroSummary: { inFlight: Set<string> }
    __draftZeroAtmosphere: { inFlight: Set<string> }
  }
  const pending = () =>
    jobs.__draftZeroPostTurn.size +
    jobs.__draftZeroSummary.inFlight.size +
    jobs.__draftZeroAtmosphere.inFlight.size
  for (let attempt = 0; pending() && attempt < 200; attempt++)
    await Bun.sleep(10)
  expect(pending()).toBe(0)
  await closeDb()
})

for (const stop of [false, true]) {
  test(`engine output stage, stop=${stop}: one passage across stream, replay, and recovery`, async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const host = engineHost(async () => {
      entered.resolve()
      await release.promise
    })
    const original = process.env.OLLAMA_BASE_URL
    process.env.OLLAMA_BASE_URL = String(host.server.url)
    try {
      const created = await createStory({ title: "Fixture skiff" }, NO_ORIGIN)
      if (!created.ok) throw Error(created.error)
      const storyId = created.data.id
      expect(
        await updateStoryMeta(
          {
            id: storyId,
            patch: {
              features: {
                engine: { enabled: true, agentModelId: "ollama:cloud-alias" },
              },
            },
          },
          NO_ORIGIN
        )
      ).toMatchObject({ ok: false, code: "invalid" })
      const features = {
        engine: { enabled: true, agentModelId: "ollama:director" },
      }
      expect(
        (await updateStoryMeta({ id: storyId, patch: { features } }, NO_ORIGIN))
          .ok
      ).toBe(true)
      if (stop) {
        const manifest = manifestFixture({
          tools: [
            {
              name: "roll",
              description: "Roll the closing die.",
              stages: ["output"],
              parameters: { type: "object", additionalProperties: false },
              handler: { kind: "builtin", name: "dice.roll" },
            },
          ],
          hooks: [
            {
              id: "close",
              event: "turn.finish",
              target: { kind: "tool", tool: "roll" },
              required: true,
            },
          ],
        })
        expect((await installModule({ storyId, manifest }, NO_ORIGIN)).ok).toBe(
          true
        )
      }
      const request = {
        storyId,
        kind: "do" as const,
        userText: "Cast off.",
        turnId: crypto.randomUUID(),
        modelId: "ollama:narrator",
      }
      const started = await startGeneration(request, NO_ORIGIN)
      if (!started.ok) throw Error(started.error)
      const runId = started.data.runId
      const run = findRun(storyId, runId)!
      const ended = Promise.withResolvers<void>()
      const chunks: string[] = []
      const attachment = attachRun(run, (event) => {
        if (event.type === "text") chunks.push(event.value)
        if (event.type === "end") ended.resolve()
      })
      await entered.promise
      expect(attachment.frame.text + chunks.join("")).toBe(host.passage)
      expect(run.end).toBeNull()
      expect(host.outputPassages).toEqual([host.passage])
      expect(host.narratorPrompts[0]).toContain("Ring the bell.")
      if (stop) await stopGeneration({ storyId, runId }, NO_ORIGIN)
      release.resolve()
      await ended.promise
      expect(run.end).toMatchObject({
        status: stop ? "aborted" : "ok",
        entryId: runId,
      })
      expect(host.models).toEqual(["director", "narrator", "director"])
      const calls = await (
        await getDb()
      )
        .select()
        .from(generationCalls)
        .where(eq(generationCalls.storyId, storyId))
      expect(
        calls
          .filter((c) => c.modelId === "ollama:director")
          .map((c) => [c.subjectGroupId, c.role, c.runId])
      ).toEqual([
        [runId, "agent", runId],
        [runId, "agent", runId],
      ])
      expect(
        calls
          .filter((c) => c.modelId === "ollama:narrator")
          .map((c) => [c.role, c.runId])
      ).toEqual([[null, null]])
      expect(await startGeneration(request, NO_ORIGIN)).toMatchObject({
        ok: false,
        code: "conflict",
      })
      expect((await getStory(storyId))?.entries.map((e) => e.source)).toEqual([
        "user",
        "generated",
      ])
      host.fault.interruptNarration = !stop
      const retry = {
        storyId,
        turnId: crypto.randomUUID(),
        modelId: "ollama:narrator",
        requestKind: "retry",
        variantGroupId: runId,
      }
      const next = await startGeneration(retry, NO_ORIGIN)
      if (!next.ok) throw Error(next.error)
      const nextRun = findRun(storyId, next.data.runId)!
      await new Promise<void>((resolve) => {
        if (nextRun.end) resolve()
        else
          attachRun(nextRun, (event) => {
            if (event.type === "end") resolve()
          })
      })
      expect(nextRun.end).toMatchObject({
        status: stop ? "ok" : "error",
        entryId: next.data.runId,
      })
      expect(host.models).toHaveLength(stop ? 6 : 5)
      expect((await getStoryCostProfile(storyId)).perTurn[0].rerolls).toBe(1)
      expect(await startGeneration(retry, NO_ORIGIN)).toMatchObject({
        ok: false,
        code: "conflict",
      })
      expect((await getStory(storyId))?.entries.at(-1)).toMatchObject({
        id: next.data.runId,
        variantGroupId: runId,
        variantCount: 2,
        text: stop ? host.passage : "The skiff turned.",
      })
    } finally {
      release.resolve()
      await host.server.stop(true)
      if (original === undefined) delete process.env.OLLAMA_BASE_URL
      else process.env.OLLAMA_BASE_URL = original
    }
  })
}
