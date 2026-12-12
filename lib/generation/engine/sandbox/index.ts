import type { ScriptHost } from "../runtime/types"
import { createScriptSandbox } from "./quickjs"

export {
  createScriptSandbox,
  DEFAULT_SCRIPT_SANDBOX_LIMITS,
  type ScriptSandboxLimits,
  type ScriptSandboxOptions,
} from "./quickjs"

/** Set to `quickjs` to run module scripts. Anything else leaves them unbound. */
export const SCRIPT_SANDBOX_ENV = "STORY_MODULE_SCRIPTS"

export function scriptSandboxEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env[SCRIPT_SANDBOX_ENV]?.trim() === "quickjs"
}

/**
 * The opt-in host for one run, or undefined when scripts are off or the engine
 * cannot load. Without a host, script tools and hooks stay unbound, and a
 * required one blocks its module.
 */
export async function openScriptHost(options: {
  seed: string
  clock: number
  env?: Record<string, string | undefined>
  /** The run's signal, so Stop does not wait for the engine to start. */
  signal?: AbortSignal
}): Promise<ScriptHost | undefined> {
  if (!scriptSandboxEnabled(options.env)) return undefined
  try {
    return await createScriptSandbox(options)
  } catch (error) {
    options.signal?.throwIfAborted()
    console.error("[engine] script sandbox failed to load", error)
    return undefined
  }
}
