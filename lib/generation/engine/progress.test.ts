import { expect, test } from "bun:test"
import {
  manuscriptTurns,
  turnProgress,
  turnSummary,
  type TurnProgress,
  type TurnStep,
} from "@/lib/story/turn-progress"
import { manifestFixture } from "./modules/fixtures"
import { moduleManifest } from "./modules/manifest"
import { resolveModules } from "./modules/resolve"
import { prepareModuleRuntime } from "./runtime"
import { createStateOverlay } from "./state/overlay"
import type { PlannedHook } from "./runtime/prepare"
import { trackTurn } from "./progress"
import { recentTurnProgress, recentTurnTraces, startTurnTrace } from "./trace"

function observe() {
  const turn: TurnProgress = { runId: "r", userEntryId: null, steps: [] }
  const events: TurnStep[] = []
  const observer = trackTurn(turn, [], (_, step) => events.push(step))
  return { turn, events, observer }
}

test("snapshot steps keep start order across nested calls and never include raw results", () => {
  const { turn, events, observer } = observe()
  const outer = observer.tool("bell__ring", { text: "secret argument" })
  const inner = observer.tool("character_lookup", {})
  inner("ok", JSON.stringify({ matches: [{ id: "secret id", name: "Nora" }] }))
  expect(turnSummary(turn)).toContain("Running")
  outer("ok", '{"error":"secret result"}')
  const narrator = observer.narration()
  expect(turnSummary(turn)).toBe("Writing…")
  observer.firstText()
  narrator("Narration started.")
  expect(turn.steps.map((s) => s.name)).toEqual([
    "bell__ring",
    "character_lookup",
    "story_write",
  ])
  expect(events[0]!.ms).toBeUndefined()
  expect(turn.steps[0]!.failed).toBeUndefined()
  expect(turn.steps[1]!.result).toContain("Nora")
  expect(turn.steps[2]!.firstTextMs).toBeNumber()
  expect(turn.steps.every((s) => typeof s.ms === "number")).toBe(true)
  expect(turnProgress.parse(turn)).toEqual(turn)
  expect(JSON.stringify(events)).not.toContain("secret")
  expect(turnSummary({ ...turn, status: "ok" }, "Purse −8")).toBe("Purse −8")
})

test("failures remain visible through narration and a blocked publication", () => {
  const { turn, observer } = observe()
  observer.tool("bell__ring", {})("timeout", "private payload")
  observer.narration()
  expect(turnSummary(turn)).toContain("timed out")
  expect(turnSummary({ ...turn, status: "error", entryId: null })).toContain(
    "No passage was saved."
  )
  expect(JSON.stringify(turn)).not.toContain("private")
})

test("a required hook refusal is recorded beside a successful hook without guest text", async () => {
  const manifest = moduleManifest.parse(
    manifestFixture({
      scripts: [
        {
          id: "check",
          runtime: "javascript",
          entry: "check.js",
          permissions: [],
        },
      ],
      resources: [
        { path: "check.js", mediaType: "text/plain", content: "secret code" },
      ],
      hooks: ["character_lookup", "second"].map((id) => ({
        id,
        event: "turn.start" as const,
        required: true,
        permissions: [],
        target: { kind: "script" as const, script: "check" },
      })),
    })
  )
  let calls = 0
  const prepared = prepareModuleRuntime({
    resolution: resolveModules([{ manifest, enabled: true }]),
    scripts: {
      async run() {
        if (calls++) throw new Error("secret reason")
        // A hook can share a first-party tool name. Its text is still untrusted.
        return { result: '{"matches":[{"name":"secret passage"}]}' }
      },
    },
  })
  const { turn, events, observer } = observe()
  const runtime = prepared.open({
    storyId: "s",
    runId: "r",
    observer,
    signal: new AbortController().signal,
    state: createStateOverlay({ fields: [], base: [], entities: new Map() }),
  })
  await expect(runtime.start()).rejects.toThrow()
  expect(turn.steps.map((s) => s.failed ?? false)).toEqual([false, true])
  expect(turn.steps[1]?.name).toContain("second")
  expect(JSON.stringify(events)).not.toContain("secret")
})

test("web history keeps eight settled turns in the same story cache, separate from MCP", () => {
  const storyId = "web-trace-isolation"
  for (let i = 0; i < 10; i++) {
    const { turn, observer } = observe()
    turn.runId = "run-" + i
    startTurnTrace({
      storyId,
      runId: turn.runId,
      requestKind: "continue",
      progress: turn,
      observer,
    })
    observer.tool("character_lookup", {})("ok", '{"matches":[{"name":"Nora"}]}')
    expect(
      recentTurnProgress(storyId).some((t) => t.runId === turn.runId)
    ).toBeFalse()
    turn.status = "ok"
  }
  const history = recentTurnProgress(storyId)
  expect(history).toHaveLength(8)
  expect(history[0]?.runId).toBe("run-9")
  history[0]!.steps.length = 0
  expect(recentTurnProgress(storyId)[0]?.steps).toHaveLength(1)
  expect(JSON.stringify(recentTurnTraces(storyId))).not.toContain("Nora")
  expect(recentTurnProgress("another-story")).toEqual([])
})

const chime: PlannedHook = {
  moduleId: "bell",
  hook: {
    id: "chime",
    event: "turn.start",
    required: false,
    permissions: [],
    target: { kind: "script", script: "ring" },
  },
  target: { kind: "script", script: "ring" },
  permissions: [],
  directs: false,
}

test("stopping a tool or hook does not flag a module failure", () => {
  const { observer, turn } = observe()
  observer.tool("bell__ring", {})("stopped")
  observer.hook(chime)("stopped")
  expect(
    turn.steps.every((step) => step.result?.includes("stopped"))
  ).toBeTrue()
  expect(turnSummary({ ...turn, status: "aborted" })).toBe("Turn stopped.")
})

test("skipped hooks leave room for narration and later failures", () => {
  const { observer, turn } = observe()
  for (let i = 0; i < 150; i++) observer.skipped(chime)
  observer.narration()("Narration started.")
  observer.hook(chime)("timeout")
  expect(turn.steps.at(-2)?.kind).toBe("narration")
  expect(turn.steps.at(-1)?.result).toContain("timed out")
})

test("a new passage keeps previous failed attempts in the same eight-turn window", () => {
  const failed: TurnProgress = {
    runId: "blocked",
    status: "error",
    steps: [],
    userEntryId: null,
  }
  const recent = Array.from({ length: 8 }, (_, i) => ({
    ...failed,
    runId: String(i),
  }))
  const saved: TurnProgress = {
    ...failed,
    runId: "saved",
    status: "ok",
    entryId: "passage",
  }
  const turns = manuscriptTurns(recent, saved)
  expect(turns).toEqual([saved, ...recent.slice(0, 7)])
  expect(manuscriptTurns(turns, saved)).toEqual(turns)
  expect(manuscriptTurns(turns, turns[3]!)).toEqual(turns)
})
