// A test-only ScriptHost for the trusted pilot scripts. It follows the agreed
// source contract (a synchronous top-level `function run(input)`) in a fresh
// node:vm context, but it is not a sandbox: production uses the QuickJS host.
import { runInNewContext } from "node:vm"

import type { ScriptHost, ScriptOutcome } from "@/lib/generation/engine/runtime"

export function trustedScriptHost(): ScriptHost & { runs: string[] } {
  const runs: string[] = []
  return {
    runs,
    async run({ source, signal, ...input }) {
      signal.throwIfAborted()
      runs.push(`${input.moduleId}/${input.script}`)
      const output = runInNewContext(
        `${source}\n;JSON.stringify(run(JSON.parse(__input)))`,
        { __input: JSON.stringify(input) },
        { timeout: 100 }
      ) as string
      const outcome = JSON.parse(output) as ScriptOutcome
      if (typeof outcome?.result !== "string")
        throw new Error(`${input.moduleId}/${input.script} returned no result.`)
      return outcome
    },
  }
}
