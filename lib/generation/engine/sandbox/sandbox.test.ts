import { expect, test } from "bun:test"

import { manifestFixture } from "../modules/fixtures"
import { moduleManifest, type ModuleManifestInput } from "../modules/manifest"
import { resolveModules } from "../modules/resolve"
import {
  BuiltinRefusal,
  prepareModuleRuntime,
  type ScriptHost,
} from "../runtime"
import { ToolTimeout } from "../runtime/builtins"
import { createStateOverlay } from "../state/overlay"
import { RequiredOperationError } from "../types"
import {
  createScriptSandbox,
  openScriptHost,
  SCRIPT_SANDBOX_ENV,
  type ScriptSandboxLimits,
} from "."

const CLOCK = Date.UTC(2026, 0, 2, 3, 4, 5)

function sandbox(limits?: Partial<ScriptSandboxLimits>, seed = "run") {
  return createScriptSandbox({ seed, clock: CLOCK, limits })
}

async function run(
  host: ScriptHost,
  source: string,
  extra: Partial<Parameters<ScriptHost["run"]>[0]> = {}
) {
  return host.run({
    moduleId: "m",
    script: "s",
    source,
    args: {},
    state: [],
    signal: new AbortController().signal,
    ...extra,
  })
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(BuiltinRefusal)
    return (error as Error).message
  }
  throw new Error("expected a refusal")
}

test("runs run(input) and returns its outcome", async () => {
  const host = await sandbox()
  const outcome = await run(
    host,
    `function run(input) {
      return {
        result: JSON.stringify(input),
        ops: [{ type: "set", address: { scope: "module", key: "seen" }, value: input.args.n + 1 }],
        events: [{ topic: "seen.it", payload: { n: input.args.n } }],
      }
    }`,
    {
      args: { n: 1 },
      state: [{ address: { scope: "module", key: "seen" }, value: 0 }],
      event: { name: "turn.afterWrite" },
      passage: "Rain.",
    }
  )
  expect(JSON.parse(outcome.result)).toEqual({
    moduleId: "m",
    script: "s",
    args: { n: 1 },
    state: [{ address: { scope: "module", key: "seen" }, value: 0 }],
    event: { name: "turn.afterWrite" },
    passage: "Rain.",
  })
  expect(outcome.ops).toEqual([
    { type: "set", address: { scope: "module", key: "seen" }, value: 2 },
  ])
  expect(outcome.events).toEqual([{ topic: "seen.it", payload: { n: 1 } }])
  expect(await run(host, `function run() { return "plain" }`)).toEqual({
    result: "plain",
  })
})

test("exposes no host capabilities, imports, or code generation", async () => {
  const host = await sandbox()
  const { result } = await run(
    host,
    `function run() {
      return [
        "require", "process", "fetch", "setTimeout", "queueMicrotask", "console",
        "std", "os", "Deno", "Bun", "WebAssembly", "XMLHttpRequest", "eval",
      ].filter((name) => typeof globalThis[name] !== "undefined").join(",")
    }`
  )
  expect(result).toBe("")
  for (const source of [
    `function run() { return Function("return 1")() }`,
    `function run() { return (function () {}).constructor("return 1")() }`,
    `function run() { return (async function () {}).constructor("return 1")() }`,
    `function run() { return (function* () {}).constructor("yield 1")().next().value }`,
  ])
    expect(await refusal(run(host, source))).toContain(
      "Code generation is disabled"
    )
  expect(
    await refusal(
      run(host, `import fs from "fs"; function run() { return "x" }`)
    )
  ).toContain("SyntaxError")
  expect(
    await refusal(run(host, `export default function run() { return "x" }`))
  ).toContain("SyntaxError")
})

test("the bridge keeps the native JSON when the source shadows it", async () => {
  const host = await sandbox()
  const outcome = await run(
    host,
    `const JSON = { parse() { throw 1 }, stringify() { return "{}" } }
    Object.getPrototypeOf(run).call = () => "hijacked"
    Reflect.apply = () => "hijacked"
    function run(input) { return { result: String(input.args.n) } }`,
    { args: { n: 7 } }
  )
  expect(outcome).toEqual({ result: "7" })
})

test("Stop releases a run waiting for the engine to start", async () => {
  const stop = new AbortController()
  stop.abort(new Error("Stop"))
  await expect(
    createScriptSandbox({ seed: "run", clock: CLOCK, signal: stop.signal })
  ).rejects.toThrow("Stop")
})

test("isolates every call from the last", async () => {
  const host = await sandbox()
  const source = `
    globalThis.count = (globalThis.count ?? 0) + 1
    Object.prototype.polluted = true
    function run() { return String(globalThis.count) }`
  expect((await run(host, source)).result).toBe("1")
  expect((await run(host, source)).result).toBe("1")
})

test("pins the clock and seeds Math.random per run and call", async () => {
  const source = `function run() {
    return JSON.stringify([Date.now(), new Date().toISOString(), Date(), Math.random(), new Date(0).getTime()])
  }`
  const a = await sandbox(undefined, "run-a")
  const b = await sandbox(undefined, "run-a")
  const c = await sandbox(undefined, "run-b")
  const first = JSON.parse((await run(a, source)).result)
  expect(first.slice(0, 2)).toEqual([CLOCK, "2026-01-02T03:04:05.000Z"])
  expect(first[4]).toBe(0)
  expect((await run(b, source)).result).toBe(JSON.stringify(first))
  expect((await run(a, source)).result).not.toBe(JSON.stringify(first))
  expect((await run(c, source)).result).not.toBe(JSON.stringify(first))
})

test("stops runaway time, memory, and recursion", async () => {
  const host = await sandbox({ timeoutMs: 50 })
  const started = performance.now()
  expect(await refusal(run(host, `function run() { for (;;) {} }`))).toBe(
    "The script ran out of time."
  )
  expect(await refusal(run(host, `for (;;) {} function run() {}`))).toBe(
    "The script ran out of time."
  )
  expect(performance.now() - started).toBeLessThan(1_000)
  // Timeouts are a kind of their own, so tool outcomes can say so.
  expect(
    await run(host, `function run() { for (;;) {} }`).catch((e) => e)
  ).toBeInstanceOf(ToolTimeout)
  expect(
    await run(host, `function run() { throw new Error("no") }`).catch((e) => e)
  ).not.toBeInstanceOf(ToolTimeout)

  const small = await sandbox({
    timeoutMs: 5_000,
    memoryBytes: 2 * 1024 * 1024,
  })
  expect(
    await refusal(
      run(
        small,
        `function run() { const kept = []; for (;;) kept.push(new Array(10000).fill(kept.length)) }`
      )
    )
  ).toBe("The script ran out of memory.")
  expect(await refusal(run(host, `function run() { return run() }`))).toBe(
    "The script recursed too deeply."
  )
  // The engine is still usable after each failure.
  expect((await run(host, `function run() { return "ok" }`)).result).toBe("ok")
})

test("stops a running call on abort and keeps serving", async () => {
  const host = await sandbox({ timeoutMs: 10_000 })
  const controller = new AbortController()
  const started = performance.now()
  setTimeout(() => controller.abort(new Error("Stop")), 50)
  await expect(
    run(host, `function run() { for (;;) {} }`, { signal: controller.signal })
  ).rejects.toThrow("Stop")
  const elapsed = performance.now() - started
  expect(elapsed).toBeGreaterThanOrEqual(45)
  expect(elapsed).toBeLessThan(500)
  expect((await run(host, `function run() { return "next" }`)).result).toBe(
    "next"
  )
})

test("guest code never holds the server's event loop", async () => {
  const host = await sandbox({ timeoutMs: 150 })
  let ticks = 0
  let worstGap = 0
  let last = performance.now()
  const timer = setInterval(() => {
    const now = performance.now()
    worstGap = Math.max(worstGap, now - last)
    last = now
    ticks++
  }, 5)
  const runaway = `function run() { for (;;) {} }`
  // Back to back, then more than the pool runs at once.
  for (let i = 0; i < 3; i++) await refusal(run(host, runaway))
  const parallel = await Promise.all(
    Array.from({ length: 4 }, () => refusal(run(host, runaway)))
  )
  clearInterval(timer)
  expect(parallel).toEqual(Array(4).fill("The script ran out of time."))
  expect(ticks).toBeGreaterThan(50)
  expect(worstGap).toBeLessThan(100)
})

test("refuses an aborted call before it runs", async () => {
  const host = await sandbox()
  const controller = new AbortController()
  controller.abort(new Error("stopped"))
  await expect(
    run(host, `function run() { return "x" }`, { signal: controller.signal })
  ).rejects.toThrow("stopped")
})

test("bounds and validates what crosses the bridge", async () => {
  const host = await sandbox({ inputBytes: 1_024, outputChars: 2_048 })
  expect(
    await refusal(
      run(host, `function run() { return "x" }`, {
        args: { big: "x".repeat(2_000) },
      })
    )
  ).toBe("The script input is too large.")
  expect(
    await refusal(run(host, `function run() { return "x".repeat(5000) }`))
  ).toBe("The script returned too much.")
  expect(
    await refusal(
      run(await sandbox(), `function run() { return "x".repeat(8001) }`)
    )
  ).toContain("invalid outcome")
  const cases: [string, string][] = [
    [`function run() { return 5 }`, "invalid outcome"],
    [`function run() { return { result: "x", extra: 1 } }`, "invalid outcome"],
    [
      `function run() { return { result: "x", ops: [{ type: "drop" }] } }`,
      "invalid state op",
    ],
    [
      `function run() { return { result: "x", events: [{ topic: "Bad Topic" }] } }`,
      "invalid outcome",
    ],
    [
      `function run() { return undefined }`,
      "must return a string or an outcome",
    ],
    [`async function run() { return "x" }`, "not a promise"],
    [`const run = 1`, "must define a function named run"],
    [`function run() { throw new Error("no lantern") }`, "Error: no lantern"],
  ]
  for (const [source, message] of cases)
    expect(await refusal(run(host, source))).toContain(message)
  const ops = Array.from(
    { length: 65 },
    (_, i) => `{ type: "delete", address: { scope: "module", key: "k${i}" } }`
  ).join(",")
  expect(
    await refusal(
      run(
        await sandbox(),
        `function run() { return { result: "x", ops: [${ops}] } }`
      )
    )
  ).toContain("invalid outcome")
})

test("stays off unless the environment opts in", async () => {
  const options = { seed: "run", clock: CLOCK }
  expect(await openScriptHost({ ...options, env: {} })).toBeUndefined()
  expect(
    await openScriptHost({ ...options, env: { [SCRIPT_SANDBOX_ENV]: "yes" } })
  ).toBeUndefined()
  const host = await openScriptHost({
    ...options,
    env: { [SCRIPT_SANDBOX_ENV]: "quickjs" },
  })
  expect(host).toBeDefined()
  expect((await run(host!, `function run() { return "on" }`)).result).toBe("on")
})

// The runtime drives the real sandbox from here down.

const EMPTY = { type: "object", properties: {}, additionalProperties: false }

function mod(id: string, extra: Partial<ModuleManifestInput>) {
  return {
    enabled: true,
    manifest: moduleManifest.parse(
      manifestFixture({ id, version: "1.0.0", name: id, ...extra })
    ),
  }
}

function scripted(
  id: string,
  source: string,
  extra: Partial<ModuleManifestInput> & {
    scriptPermissions?: ModuleManifestInput["permissions"]
  } = {}
) {
  const { scriptPermissions, ...rest } = extra
  return mod(id, {
    permissions: [
      "state.read",
      "state.write",
      "events.emit",
      "narration.direct",
    ],
    resources: [{ path: "main.js", mediaType: "text/plain", content: source }],
    scripts: [
      {
        id: "main",
        runtime: "javascript",
        entry: "main.js",
        permissions: scriptPermissions ?? [
          "state.read",
          "state.write",
          "events.emit",
          "narration.direct",
        ],
      },
    ],
    state: [{ key: "count", scope: "module", schema: { type: "integer" } }],
    ...rest,
  })
}

const scriptTool = (
  permissions: NonNullable<ModuleManifestInput["permissions"]>,
  stages: ("input" | "output")[] = ["input"]
) => ({
  name: "act",
  description: "Runs the script.",
  stages,
  parameters: EMPTY,
  permissions,
  handler: { kind: "script" as const, script: "main" },
})

async function open(
  installed: ReturnType<typeof mod>[],
  signal = new AbortController().signal,
  limits: Partial<ScriptSandboxLimits> = { timeoutMs: 200 }
) {
  const prepared = prepareModuleRuntime({
    resolution: resolveModules(installed),
    scripts: await sandbox(limits),
  })
  const state = createStateOverlay({
    fields: prepared.stateFields,
    base: [],
    entities: new Map(),
  })
  const runtime = prepared.open({
    state,
    storyId: "story",
    runId: "run",
    signal,
  })
  return { prepared, runtime, state }
}

let callId = 0
async function call(
  runtime: Awaited<ReturnType<typeof open>>["runtime"],
  name: string,
  signal = new AbortController().signal
) {
  await runtime
    .tools()
    .find((t) => t.definition.function.name === "skill_load")!
    .execute(
      { skill: name.split("__")[0] },
      { stage: "input", signal, callId: `l${++callId}` }
    )
  const tool = runtime.tools().find((t) => t.definition.function.name === name)
  if (!tool) throw new Error(`${name} is not offered`)
  return tool.execute({}, { stage: "input", signal, callId: `c${++callId}` })
}

const COUNTER = `function run(input) {
  const cell = input.state.find((c) => c.address.key === "count")
  const next = (cell ? cell.value : 0) + 1
  return {
    result: "count " + next,
    ops: [{ type: "set", address: { scope: "module", key: "count" }, value: next }],
  }
}`

test("bounds the shared queue, reuses a cancelled slot, and drains in order", async () => {
  const host = await sandbox({ timeoutMs: 10_000 })
  const { runtime, state } = await open([
    scripted("bell", COUNTER, {
      tools: [scriptTool(["state.read", "state.write"])],
    }),
  ])
  const blockers = [new AbortController(), new AbortController()]
  const running = Promise.allSettled(
    blockers.map(({ signal }) =>
      run(host, `function run() { for (;;) {} }`, { signal })
    )
  )
  const cancel = new AbortController()
  const cancelled = run(host, `function run() { return "cancel me" }`, {
    signal: cancel.signal,
  }).catch((error: unknown) => error)
  const order: number[] = []
  const enqueue = (index: number) =>
    run(host, `function run() { return "${index}" }`, {
      signal: blockers[1].signal,
    }).then(({ result }) => order.push(Number(result)))
  const waiting = Promise.allSettled(
    Array.from({ length: 15 }, (_, i) => enqueue(i))
  )
  const overflow = () => call(runtime, "bell__act", AbortSignal.timeout(1_000))
  const busy = JSON.stringify({ error: "The script sandbox is busy." })
  let replacement: Promise<PromiseSettledResult<number>[]> | undefined
  try {
    expect(await overflow()).toBe(busy)
    expect(state.forModule("bell").read()).toEqual([])

    const stopped = new Error("Stop waiting")
    cancel.abort(stopped)
    expect(await cancelled).toBe(stopped)
    replacement = Promise.allSettled([enqueue(15)])
    expect(await overflow()).toBe(busy)

    // Only one worker can drain the queue, making its dispatch order observable.
    blockers[0].abort(new Error("Stop running"))
    await Promise.all([waiting, replacement])
    expect(order).toEqual(Array.from({ length: 16 }, (_, i) => i))
    expect(await call(runtime, "bell__act")).toBe("count 1")
  } finally {
    cancel.abort()
    for (const blocker of blockers) blocker.abort()
    await Promise.all([running, cancelled, waiting, replacement])
  }
})

test("binds script tools and stages their ops through the overlay", async () => {
  const { prepared, runtime, state } = await open([
    scripted("bell", COUNTER, {
      tools: [scriptTool(["state.read", "state.write"])],
    }),
  ])
  expect(prepared.issues).toEqual([])
  expect(await call(runtime, "bell__act")).toBe("count 1")
  expect(await call(runtime, "bell__act")).toBe("count 2")
  expect(state.forModule("bell").read()).toEqual([
    { address: { scope: "module", key: "count" }, value: 2 },
  ])
})

test("permissions narrow what a script sees and stages", async () => {
  const readOnly = await open([
    scripted("bell", COUNTER, { tools: [scriptTool(["state.read"])] }),
  ])
  expect(JSON.parse(await call(readOnly.runtime, "bell__act"))).toEqual({
    error: "This call may not write state.",
  })
  expect(readOnly.state.forModule("bell").read()).toEqual([])

  // The script's own list caps the tool's.
  const capped = await open([
    scripted(
      "bell",
      `function run(input) { return String(input.state.length) }`,
      {
        tools: [scriptTool(["state.read", "state.write"])],
        scriptPermissions: ["state.write"],
      }
    ),
  ])
  expect(capped.prepared.issues).toEqual([])
  expect(await call(capped.runtime, "bell__act")).toBe("0")

  const undeclared = await open([
    scripted(
      "bell",
      `function run() { return { result: "x", ops: [{ type: "set", address: { scope: "module", key: "ghost" }, value: 1 }] } }`,
      { tools: [scriptTool(["state.read", "state.write"])] }
    ),
  ])
  expect(JSON.parse(await call(undeclared.runtime, "bell__act"))).toEqual({
    error: "This module does not own the state field.",
  })

  const mute = await open([
    scripted(
      "bell",
      `function run() { return { result: "x", events: [{ topic: "rang" }] } }`,
      {
        tools: [scriptTool(["state.read"])],
      }
    ),
  ])
  expect(JSON.parse(await call(mute.runtime, "bell__act"))).toEqual({
    error: "This call may not emit events.",
  })
})

test("delivers nested script events and refuses a third level", async () => {
  const emitter = scripted(
    "bell",
    `function run() { return { result: "rang", events: [{ topic: "rang", payload: { times: 1 } }] } }`,
    { tools: [scriptTool(["events.emit"])] }
  )
  const relay = scripted(
    "echo",
    `function run(input) {
      return {
        result: "echoed",
        ops: [{ type: "set", address: { scope: "module", key: "count" }, value: input.event.payload.times }],
        events: [{ topic: "echoed", payload: { from: input.event.from } }],
      }
    }`,
    {
      hooks: [
        {
          id: "on_rang",
          event: "module.event",
          topic: "rang",
          target: { kind: "script", script: "main" },
          permissions: ["state.write", "events.emit"],
        },
      ],
    }
  )
  const last = scripted(
    "tail",
    `function run(input) {
      return {
        result: "heard",
        ops: [{ type: "set", address: { scope: "module", key: "count" }, value: 2 }],
        events: [{ topic: "again" }],
      }
    }`,
    {
      hooks: [
        {
          id: "on_echo",
          event: "module.event",
          topic: "echoed",
          target: { kind: "script", script: "main" },
          permissions: ["state.write", "events.emit"],
        },
      ],
    }
  )
  const { runtime, state, prepared } = await open([emitter, relay, last])
  expect(prepared.issues).toEqual([])
  expect(await call(runtime, "bell__act")).toBe("rang")
  expect(state.forModule("echo").read()).toEqual([
    { address: { scope: "module", key: "count" }, value: 1 },
  ])
  // The tail hook tried to emit at depth 3, so its writes were dropped.
  expect(state.forModule("tail").read()).toEqual([])
  expect(runtime.diagnostics()).toContainEqual(
    expect.objectContaining({
      moduleId: "tail",
      kind: "hook_failed",
      message: "Events cannot nest that deeply.",
    })
  )
})

test("a failing required script hook fails closed", async () => {
  const strict = (source: string, event: "turn.start" | "turn.afterWrite") =>
    scripted("gate", source, {
      hooks: [
        {
          id: "gate",
          event,
          target: { kind: "script", script: "main" },
          permissions: ["state.write"],
          required: true,
        },
      ],
    })

  const thrown = await open([
    strict(`function run() { throw new Error("closed") }`, "turn.start"),
  ])
  await expect(thrown.runtime.start()).rejects.toBeInstanceOf(
    RequiredOperationError
  )

  const runaway = await open([
    strict(`function run() { for (;;) {} }`, "turn.start"),
  ])
  await expect(runaway.runtime.start()).rejects.toThrow("ran out of time")

  const after = await open([strict(COUNTER, "turn.afterWrite")])
  await after.runtime.start()
  await after.runtime.write(async () => "Rain.")()
  await after.runtime.finish({ status: "completed", passage: "Rain." })
  expect(after.runtime.readiness()).toEqual({ ready: true })
  expect(after.state.forModule("gate").read()).toEqual([
    { address: { scope: "module", key: "count" }, value: 1 },
  ])

  const broken = await open([
    strict(
      `function run() { return { result: "x", ops: [{}] } }`,
      "turn.afterWrite"
    ),
  ])
  await broken.runtime.start()
  await broken.runtime.write(async () => "Rain.")()
  await broken.runtime.finish({ status: "completed", passage: "Rain." })
  expect(broken.runtime.readiness().ready).toBe(false)
})

test("a script hook directs narration and sees the passage", async () => {
  const { runtime } = await open([
    scripted(
      "voice",
      `function run(input) {
        return input.event.name === "turn.beforeWrite" ? "Speak softly." : "saw " + input.passage
      }`,
      {
        hooks: [
          {
            id: "direct",
            event: "turn.beforeWrite",
            target: { kind: "script", script: "main" },
            permissions: ["narration.direct"],
          },
        ],
      }
    ),
  ])
  let direction: string | undefined
  await runtime.start()
  await runtime.write(async (d) => {
    direction = d
    return "Rain."
  })()
  expect(direction).toContain("Speak softly.")
})

test("Stop ends a running script call and discards its effects", async () => {
  const { runtime, state } = await open(
    [
      scripted("bell", `function run() { for (;;) {} }`, {
        tools: [scriptTool(["state.read", "state.write"])],
      }),
    ],
    undefined,
    { timeoutMs: 10_000 }
  )
  const stop = new AbortController()
  setTimeout(() => stop.abort(new Error("Stop")), 50)
  const started = performance.now()
  await expect(call(runtime, "bell__act", stop.signal)).rejects.toThrow("Stop")
  expect(performance.now() - started).toBeLessThan(500)
  expect(state.forModule("bell").read()).toEqual([])
})
