// lib/generation/engine/sandbox/quickjs.ts — The module script host.
//
// Guest code runs in QuickJS compiled to WebAssembly, inside worker threads the
// host owns, so the server's event loop never runs guest code. The host times
// each call with a monotonic clock and terminates the worker when the call
// outlives its deadline or its signal aborts. Input and output cross as JSON
// strings, which the host bounds and validates before the runtime stages them.
import { join } from "node:path"
import { Worker } from "node:worker_threads"

import { z } from "zod"

import { BuiltinRefusal, ToolTimeout } from "../runtime/builtins"
import type { ScriptHost, ScriptOutcome } from "../runtime/types"
import { stateOps } from "../state/ops"

/**
 * Lead-ins of refusals whose remainder can echo guest data: a thrown error
 * from ./worker.mjs, or a validation message naming the guest's keys.
 */
export const GUEST_TEXT_LEADS = [
  "The script failed:",
  "The script returned an invalid outcome:",
  "The script returned an invalid state op:",
] as const

/** One call as ./worker.mjs receives it. */
interface GuestCall {
  source: string
  filename: string
  /** The JSON handed to run(input). */
  input: string
  seed: number
  clock: number
  timeoutMs: number
  memoryBytes: number
  stackBytes: number
  outputChars: number
}

type WorkerReply =
  | { ok: true; json: string }
  | { ok: false; message: string; timeout?: boolean }
  | { ready: true }

// Resolved from the project root at run time, as `next start` and `bun test` both run there.
const WORKER_PATH = join(
  /* turbopackIgnore: true */ process.cwd(),
  "lib/generation/engine/sandbox/worker.mjs"
)

export interface ScriptSandboxLimits {
  /** Guest time for one call, compile included. */
  timeoutMs: number
  /** How long past `timeoutMs` the host waits before it kills the worker. */
  killGraceMs: number
  memoryBytes: number
  stackBytes: number
  /** The JSON handed to the guest. */
  inputBytes: number
  /** The JSON the guest returns, in UTF-16 code units, checked before it is copied out. */
  outputChars: number
  resultChars: number
  maxOps: number
  maxEvents: number
}

export const DEFAULT_SCRIPT_SANDBOX_LIMITS: ScriptSandboxLimits = Object.freeze(
  {
    timeoutMs: 100,
    killGraceMs: 150,
    memoryBytes: 16 * 1024 * 1024,
    stackBytes: 256 * 1024,
    inputBytes: 256 * 1024,
    outputChars: 64 * 1024,
    resultChars: 8_000,
    maxOps: 64,
    maxEvents: 16,
  }
)

export interface ScriptSandboxOptions {
  /** Seeds `Math.random`. Pass the run id so a run's rolls repeat on replay. */
  seed: string
  /** Epoch milliseconds that `Date.now()` and `new Date()` report. */
  clock: number
  limits?: Partial<ScriptSandboxLimits>
  /** Stops waiting for the engine to start. */
  signal?: AbortSignal
}

const topic = z
  .string()
  .max(48)
  .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/)

const outcomeSchema = (limits: ScriptSandboxLimits) =>
  z.strictObject({
    result: z.string().max(limits.resultChars),
    ops: z.array(z.unknown()).max(limits.maxOps).optional(),
    events: z
      .array(z.strictObject({ topic, payload: z.unknown().optional() }))
      .max(limits.maxEvents)
      .optional(),
  })

/** Opens a sandbox for one run. Rejects when the engine cannot start. */
export async function createScriptSandbox(
  options: ScriptSandboxOptions
): Promise<ScriptHost> {
  await pool.warm(options.signal)
  const limits = { ...DEFAULT_SCRIPT_SANDBOX_LIMITS, ...options.limits }
  const schema = outcomeSchema(limits)
  const calls = new Map<string, number>()

  return {
    async run(input) {
      input.signal.throwIfAborted()
      const key = `${input.moduleId}\0${input.script}`
      const count = (calls.get(key) ?? 0) + 1
      calls.set(key, count)
      const payload = JSON.stringify({
        moduleId: input.moduleId,
        script: input.script,
        args: input.args,
        state: input.state,
        event: input.event,
        passage: input.passage,
      })
      if (Buffer.byteLength(payload) > limits.inputBytes)
        throw new BuiltinRefusal("The script input is too large.")

      const json = await pool.run(
        {
          source: input.source,
          filename: `${input.moduleId}/${input.script}.js`,
          input: payload,
          seed: hash(`${options.seed}\0${key}\0${count}`),
          clock: options.clock,
          timeoutMs: limits.timeoutMs,
          memoryBytes: limits.memoryBytes,
          stackBytes: limits.stackBytes,
          outputChars: limits.outputChars,
        },
        limits.timeoutMs + limits.killGraceMs,
        input.signal
      )
      input.signal.throwIfAborted()
      return validate(schema, json)
    },
  }
}

function validate(
  schema: ReturnType<typeof outcomeSchema>,
  json: string
): ScriptOutcome {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    throw new BuiltinRefusal("The script returned no JSON.")
  }
  if (typeof value === "string") value = { result: value }
  const parsed = schema.safeParse(value)
  if (!parsed.success)
    throw new BuiltinRefusal(
      `The script returned an invalid outcome: ${parsed.error.issues[0].message} at ${parsed.error.issues[0].path.join(".") || "the top level"}.`
    )
  const { result, ops, events } = parsed.data
  const outcome: ScriptOutcome = { result }
  if (ops?.length) {
    const staged = stateOps.safeParse(ops)
    if (!staged.success)
      throw new BuiltinRefusal(
        `The script returned an invalid state op: ${staged.error.issues[0].message}`
      )
    outcome.ops = staged.data
  }
  if (events?.length)
    outcome.events = events.map((e) => ({
      topic: e.topic,
      payload: e.payload ?? null,
    }))
  return outcome
}

const POOL_SIZE = 2
const MAX_WAITING_JOBS = 16
const WORKER_START_MS = 10_000

interface Job {
  call: GuestCall
  deadlineMs: number
  signal: AbortSignal
  settle(outcome: { json: string } | { error: unknown }): void
}

interface Slot {
  worker: Worker
  ready: Promise<void>
  /** Rejects `ready` if the worker dies first. */
  abandon(error: unknown): void
  dead: boolean
  job?: Job
}

/** Worker threads shared by every run in the process, started on demand. */
const pool = createPool()

function createPool() {
  const slots: Slot[] = []
  const queue: Job[] = []

  function spawn(): Slot {
    const worker = new Worker(/* turbopackIgnore: true */ WORKER_PATH, {
      env: {},
      resourceLimits: {
        maxOldGenerationSizeMb: 64,
        maxYoungGenerationSizeMb: 16,
      },
    })
    const started = Promise.withResolvers<void>()
    started.promise.catch(() => {})
    const slot: Slot = {
      worker,
      ready: started.promise,
      abandon: started.reject,
      dead: false,
    }
    slots.push(slot)
    const startup = setTimeout(
      () => kill(slot, new Error("The script sandbox did not start.")),
      WORKER_START_MS
    )
    worker.on("message", (reply: WorkerReply) => {
      if ("ready" in reply) {
        started.resolve()
        return pump()
      }
      const job = slot.job
      if (!job) return
      slot.job = undefined
      job.settle(
        reply.ok
          ? { json: reply.json }
          : {
              error: reply.timeout
                ? new ToolTimeout(reply.message)
                : new BuiltinRefusal(reply.message),
            }
      )
      pump()
    })
    started.promise.then(
      () => clearTimeout(startup),
      () => clearTimeout(startup)
    )
    const crash = (error: unknown) => {
      started.reject(error)
      kill(slot, new BuiltinRefusal("The script sandbox failed."))
    }
    worker.on("error", crash)
    worker.on("exit", () => crash(new Error("The script sandbox exited.")))
    // After the listeners, since adding a message listener refs the worker again.
    worker.unref()
    return slot
  }

  /** Terminates a worker and fails the call it was running. */
  function kill(slot: Slot, error: unknown) {
    if (slot.dead) return
    slot.dead = true
    slot.abandon(error)
    slots.splice(slots.indexOf(slot), 1)
    slot.worker.removeAllListeners()
    slot.worker.on("error", () => {})
    void slot.worker.terminate()
    const job = slot.job
    slot.job = undefined
    job?.settle({ error })
    pump()
  }

  function pump() {
    while (queue.length) {
      let slot = slots.find((s) => !s.job)
      if (!slot && slots.length < POOL_SIZE) slot = spawn()
      if (!slot) return
      dispatch(slot, queue.shift()!)
    }
  }

  function dispatch(slot: Slot, job: Job) {
    slot.job = job
    let timer: ReturnType<typeof setTimeout> | undefined
    let sent = 0
    const timeout = () =>
      kill(slot, new ToolTimeout("The script ran out of time."))
    const abort = () => kill(slot, job.signal.reason)
    const settle = job.settle
    job.settle = (outcome) => {
      clearTimeout(timer)
      job.signal.removeEventListener("abort", abort)
      // A reply that raced the kill timer is still late.
      if ("json" in outcome && performance.now() - sent > job.deadlineMs)
        return settle({
          error: new ToolTimeout("The script ran out of time."),
        })
      settle(outcome)
    }
    job.signal.addEventListener("abort", abort, { once: true })
    // A worker that dies first has already failed the job through kill().
    slot.ready.then(
      () => {
        if (slot.job !== job) return
        // The deadline starts when the worker can take the call.
        sent = performance.now()
        timer = setTimeout(timeout, job.deadlineMs)
        try {
          slot.worker.postMessage({ call: job.call })
        } catch (error) {
          kill(slot, error)
        }
      },
      () => {}
    )
  }

  return {
    /** Starts a worker if none runs, then waits until one has loaded the engine. */
    async warm(signal?: AbortSignal) {
      signal?.throwIfAborted()
      if (slots.length === 0) spawn()
      const ready = Promise.any(slots.map((s) => s.ready)).catch((error) => {
        throw new Error("The script sandbox failed to start.", {
          cause: error instanceof AggregateError ? error.errors[0] : error,
        })
      })
      if (!signal) return ready
      // Stop may win the race, and a later startup failure has no one left to hear it.
      ready.catch(() => {})
      const stopped = Promise.withResolvers<never>()
      const stop = () => stopped.reject(signal.reason)
      signal.addEventListener("abort", stop, { once: true })
      try {
        await Promise.race([ready, stopped.promise])
      } finally {
        signal.removeEventListener("abort", stop)
      }
    },
    run(call: GuestCall, deadlineMs: number, signal: AbortSignal) {
      signal.throwIfAborted()
      if (queue.length >= MAX_WAITING_JOBS)
        throw new BuiltinRefusal("The script sandbox is busy.")

      const { promise, resolve, reject } = Promise.withResolvers<string>()
      const unqueue = () => {
        const index = queue.indexOf(job)
        if (index < 0) return
        queue.splice(index, 1)
        reject(signal.reason)
      }
      const job: Job = {
        call,
        deadlineMs,
        signal,
        settle(outcome) {
          signal.removeEventListener("abort", unqueue)
          if ("json" in outcome) resolve(outcome.json)
          else reject(outcome.error)
        },
      }
      signal.addEventListener("abort", unqueue, { once: true })
      queue.push(job)
      pump()
      return promise
    },
  }
}

function hash(text: string): number {
  let value = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    value ^= text.charCodeAt(i)
    value = Math.imul(value, 0x01000193)
  }
  return value >>> 0
}
