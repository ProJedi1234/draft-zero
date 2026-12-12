// The production QuickJS sandbox, wrapped so a scenario can see which scripts ran.
import type { ScriptHost } from "@/lib/generation/engine/runtime"
import { createScriptSandbox } from "@/lib/generation/engine/sandbox"

const sandbox = await createScriptSandbox({ seed: "pilot-run", clock: 0 })

export function recordingScriptHost(): ScriptHost & { runs: string[] } {
  const runs: string[] = []
  return {
    runs,
    run(input) {
      runs.push(`${input.moduleId}/${input.script}`)
      return sandbox.run(input)
    },
  }
}
