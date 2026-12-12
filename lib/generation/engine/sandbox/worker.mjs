// lib/generation/engine/sandbox/worker.mjs — The sandbox worker.
//
// Plain JavaScript that Node loads from the source tree, because the bundler
// cannot emit a Node worker. It runs one guest call at a time for the host in
// ./quickjs.ts, which kills this thread when a call outlives its deadline or
// the run stops. Each call gets a fresh QuickJS runtime and context, so nothing
// survives between calls, and the guest sees only the language: no require,
// import, fetch, timers, process, or host objects.
import { parentPort } from "node:worker_threads"

import variant from "@jitl/quickjs-singlefile-cjs-release-sync"
import {
  DefaultIntrinsics,
  newQuickJSWASMModuleFromVariant,
} from "quickjs-emscripten-core"

class GuestFailure extends Error {}

// Runs before the author's source. It removes code generation from strings and
// pins the clock and random source, so a call depends only on its input. Its
// value is the bridge, which keeps the native JSON so the source cannot shadow it.
const PRELUDE = `
"use strict";
(() => {
  let state = __seed >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  Object.defineProperty(Math, "random", { value: random });
  const RealDate = Date;
  const clock = __clock;
  function FixedDate(...args) {
    if (!new.target) return new RealDate(clock).toString();
    return args.length ? new RealDate(...args) : new RealDate(clock);
  }
  FixedDate.prototype = RealDate.prototype;
  FixedDate.now = () => clock;
  FixedDate.parse = RealDate.parse;
  FixedDate.UTC = RealDate.UTC;
  Object.defineProperty(RealDate.prototype, "constructor", { value: FixedDate });
  globalThis.Date = FixedDate;
  const refuse = () => { throw new EvalError("Code generation is disabled."); };
  for (const make of [
    function () {},
    function* () {},
    async function () {},
    async function* () {},
  ]) {
    const proto = Object.getPrototypeOf(make);
    const ctor = proto.constructor;
    Object.defineProperty(proto, "constructor", { value: refuse });
    if (ctor === Function) globalThis.Function = refuse;
  }
  delete globalThis.eval;
  delete globalThis.__seed;
  delete globalThis.__clock;
  const { parse, stringify } = JSON;
  const apply = Reflect.apply;
  return (text) => {
    const run = globalThis.run;
    if (typeof run !== "function")
      throw new TypeError("The script must define a function named run.");
    const out = apply(run, globalThis, [parse(text)]);
    if (out !== null && typeof out === "object" && typeof out.then === "function")
      throw new TypeError("run must return its outcome, not a promise.");
    const json = stringify(out);
    if (typeof json !== "string")
      throw new TypeError("run must return a string or an outcome object.");
    return json;
  };
})();
`

function execute(quickjs, call) {
  try {
    return { ok: true, json: evaluateCall(quickjs, call) }
  } catch (error) {
    if (error instanceof GuestFailure)
      return { ok: false, message: error.message, timeout: error.timeout }
    throw error
  }
}

function evaluateCall(quickjs, call) {
  const deadline = performance.now() + call.timeoutMs
  let stopped
  const runtime = quickjs.newRuntime({
    memoryLimitBytes: call.memoryBytes,
    maxStackSizeBytes: call.stackBytes,
  })
  runtime.setInterruptHandler(() => {
    if (performance.now() > deadline) stopped = "timeout"
    return stopped !== undefined
  })
  // The host never runs the job queue, so a promise the guest makes never settles.
  const vm = runtime.newContext({ intrinsics: DefaultIntrinsics })
  try {
    setGlobal(vm, "__seed", vm.newNumber(call.seed))
    setGlobal(vm, "__clock", vm.newNumber(call.clock))
    const bridge = evaluate(vm, PRELUDE, "prelude.js", () => stopped)
    let out
    try {
      evaluate(vm, call.source, call.filename, () => stopped).dispose()
      const input = vm.newString(call.input)
      const result = vm.callFunction(bridge, vm.undefined, input)
      input.dispose()
      out = unwrap(vm, result, () => stopped)
    } finally {
      bridge.dispose()
    }
    try {
      // An interrupt poll may not fall after the guest's last instruction.
      if (performance.now() > deadline) throw outOfTime()
      if (vm.typeof(out) !== "string")
        throw new GuestFailure("The script returned no JSON.")
      const length = vm.getProp(out, "length")
      const size = vm.getNumber(length)
      length.dispose()
      if (size > call.outputChars)
        throw new GuestFailure("The script returned too much.")
      return vm.getString(out)
    } finally {
      out.dispose()
    }
  } finally {
    vm.dispose()
    runtime.dispose()
  }
}

function setGlobal(vm, name, value) {
  vm.setProp(vm.global, name, value)
  value.dispose()
}

function evaluate(vm, code, filename, stopped) {
  return unwrap(
    vm,
    vm.evalCode(code, filename, { type: "global", strict: true }),
    stopped
  )
}

function unwrap(vm, result, stopped) {
  if (!result.error) return result.value
  const reason = stopped()
  let message
  try {
    message = describeGuestError(vm.dump(result.error))
  } catch {
    message = "The script failed."
  } finally {
    result.error.dispose()
  }
  if (reason === "timeout") throw outOfTime()
  throw new GuestFailure(message)
}

function outOfTime() {
  const failure = new GuestFailure("The script ran out of time.")
  failure.timeout = true
  return failure
}

function describeGuestError(error) {
  const text =
    error !== null && typeof error === "object"
      ? `${String(error.name ?? "Error")}: ${String(error.message ?? "")}`
      : String(error)
  if (/out of memory/i.test(text)) return "The script ran out of memory."
  if (/stack overflow|call stack/i.test(text))
    return "The script recursed too deeply."
  // quickjs.ts exports this prefix as GUEST_ERROR_PREFIX; traces cut what follows.
  return `The script failed: ${text.slice(0, 300)}`
}

const engine = newQuickJSWASMModuleFromVariant(variant)

engine.then(
  () => parentPort.postMessage({ ready: true }),
  (error) => {
    throw error
  }
)

parentPort.on("message", async ({ call }) => {
  let reply
  try {
    reply = execute(await engine, call)
  } catch {
    reply = { ok: false, message: "The script sandbox failed." }
  }
  parentPort.postMessage(reply)
})
