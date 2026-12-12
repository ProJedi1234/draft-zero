import { RequiredOperationError } from "../types"
import type { EngineStage, EngineTool, ToolFailure } from "../turn"
import {
  searchSkills,
  skillToolName,
  type DocumentLoader,
  type SkillCatalog,
  type SkillDescriptor,
  type SkillToolDescriptor,
} from "./catalog"
import { argumentProblem } from "./schema"

export const SKILL_SEARCH_TOOL = "skill_search"
export const SKILL_LOAD_TOOL = "skill_load"
export const SKILL_REFERENCE_TOOL = "skill_reference"

export interface SkillSessionLimits {
  maxActiveSkills: number
  /** Executions across every bound skill tool in the turn. */
  maxToolCalls: number
  /** Default per-tool cap; a tool's own `limits.maxCalls` can only lower it. */
  maxCallsPerTool: number
  /** Default per-call deadline for tools and documents; a tool can only lower it. */
  timeoutMs: number
  maxDocumentChars: number
  maxSearchResults: number
}

export const DEFAULT_SKILL_LIMITS: SkillSessionLimits = Object.freeze({
  maxActiveSkills: 3,
  maxToolCalls: 8,
  maxCallsPerTool: 4,
  timeoutMs: 10_000,
  maxDocumentChars: 12_000,
  maxSearchResults: 6,
})

export interface SkillSessionInput {
  catalog: SkillCatalog
  /** Permissions this turn may exercise. Anything absent is denied. */
  grants?: readonly string[]
  limits?: Partial<SkillSessionLimits>
}

export interface SkillSession {
  /** Pass to `runEngineTurn({ tools })`; it is re-read before every round. */
  tools(): readonly EngineTool[]
  /** A compact listing of loadable skills for the agent's opening context. */
  index(): string
  /** Skill ids in activation order. */
  active(): readonly string[]
}

interface Bound {
  skillId: string
  descriptor: SkillToolDescriptor
  tool: EngineTool
  maxCalls: number
  timeoutMs: number
  calls: number
}

class Timeout extends Error {}

/**
 * Holds one turn's activations. Create a new session per run: nothing here is
 * shared across sessions, so activations and call counts never leak between turns.
 */
export function createSkillSession({
  catalog,
  grants = [],
  limits: overrides,
}: SkillSessionInput): SkillSession {
  const limits = { ...DEFAULT_SKILL_LIMITS }
  for (const [key, value] of Object.entries(overrides ?? {}))
    if (value !== undefined) limits[key as keyof SkillSessionLimits] = value
  const granted = new Set(grants)
  const allows = (permissions: readonly string[] = []) =>
    permissions.every((permission) => granted.has(permission))
  const visible = catalog.skills.filter((skill) => allows(skill.permissions))
  const findVisible = (id: unknown) =>
    typeof id === "string"
      ? visible.find((skill) => skill.id === id)
      : undefined

  const activeIds: string[] = []
  const bound = new Map<string, Bound>()
  let totalCalls = 0

  async function loadDocument(load: DocumentLoader, signal: AbortSignal) {
    const text = await withDeadline(
      (inner) => load({ signal: inner }),
      signal,
      limits.timeoutMs
    )
    if (typeof text !== "string")
      throw new TypeError("A skill document must be text.")
    return limitText(text, limits.maxDocumentChars)
  }

  function bind(skill: SkillDescriptor): {
    tools: Bound[]
    withheld: string[]
  } {
    const tools: Bound[] = []
    const withheld: string[] = []
    for (const descriptor of skill.tools ?? []) {
      if (!allows(descriptor.permissions)) {
        withheld.push(descriptor.name)
        continue
      }
      const name = skillToolName(skill.id, descriptor.name)
      const entry: Bound = {
        skillId: skill.id,
        descriptor,
        maxCalls: Math.min(
          limits.maxCallsPerTool,
          descriptor.limits?.maxCalls ?? Infinity
        ),
        timeoutMs: Math.min(
          limits.timeoutMs,
          descriptor.limits?.timeoutMs ?? Infinity
        ),
        calls: 0,
        tool: {
          definition: {
            type: "function",
            function: {
              name,
              description: descriptor.description,
              parameters: descriptor.parameters,
            },
          },
          stages: descriptor.stages,
          execute: (args, context) => runBound(entry, args, context),
        },
      }
      tools.push(entry)
    }
    return { tools, withheld }
  }

  async function runBound(
    entry: Bound,
    args: Record<string, unknown>,
    context: Parameters<EngineTool["execute"]>[1]
  ): Promise<string> {
    const problem = argumentProblem(entry.descriptor.parameters, args)
    if (problem) return refusal(context, "invalid", problem)
    if (entry.calls >= entry.maxCalls)
      return refusal(
        context,
        "refused",
        "This tool has reached its call limit for the turn."
      )
    if (totalCalls >= limits.maxToolCalls)
      return refusal(
        context,
        "refused",
        "Skill tools have reached their call limit for the turn."
      )
    entry.calls++
    totalCalls++
    try {
      const result = await withDeadline(
        (signal) =>
          entry.descriptor.execute(args, {
            ...context,
            signal,
            skillId: entry.skillId,
          }),
        context.signal,
        entry.timeoutMs
      )
      if (typeof result !== "string")
        throw new TypeError("A skill tool must return text.")
      return result
    } catch (error) {
      if (error instanceof Timeout)
        return refusal(context, "timeout", "The tool timed out.")
      throw error
    }
  }

  const searchTool: EngineTool = {
    definition: {
      type: "function",
      function: {
        name: SKILL_SEARCH_TOOL,
        description:
          "Find skills by topic. Returns ids and one-line summaries. Load a skill to read its instructions and use its tools.",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              maxLength: 200,
              description: "Words describing the need.",
            },
          },
          additionalProperties: false,
        },
      },
    },
    stages: ["input", "output"],
    execute(args) {
      const query =
        typeof args.query === "string" ? args.query.slice(0, 200) : ""
      const found = searchSkills(visible, query, limits.maxSearchResults)
      if (found.length === 0) return "No skills match."
      return found
        .map((skill) => describe(skill, activeIds.includes(skill.id)))
        .join("\n")
    },
  }

  const loadTool: EngineTool = {
    definition: {
      type: "function",
      function: {
        name: SKILL_LOAD_TOOL,
        description:
          "Load a skill by id. Returns its instructions. Its tools become callable from your next round.",
        parameters: {
          type: "object",
          properties: { skill: { type: "string", maxLength: 24 } },
          required: ["skill"],
          additionalProperties: false,
        },
      },
    },
    stages: ["input", "output"],
    async execute(args, context) {
      const { signal, stage } = context
      const skill = findVisible(args.skill)
      if (!skill)
        return refusal(
          context,
          typeof args.skill === "string" ? "refused" : "invalid",
          "No skill has that id."
        )
      if (activeIds.includes(skill.id))
        return refusal(context, "refused", "That skill is already loaded.")
      if (activeIds.length >= limits.maxActiveSkills)
        return refusal(
          context,
          "refused",
          `At most ${limits.maxActiveSkills} skills can be loaded in one turn.`
        )
      let instructions: string
      try {
        instructions = await loadDocument(skill.instructions, signal)
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof RequiredOperationError) throw error
        return refusal(
          context,
          error instanceof Timeout ? "timeout" : "refused",
          "The skill could not be loaded."
        )
      }
      // Activate only after the instructions arrive, so a failed load binds nothing.
      const { tools, withheld } = bind(skill)
      activeIds.push(skill.id)
      for (const entry of tools)
        bound.set(entry.tool.definition.function.name, entry)
      return activationText(skill, instructions, tools, withheld, stage)
    },
  }

  const referenceTool: EngineTool = {
    definition: {
      type: "function",
      function: {
        name: SKILL_REFERENCE_TOOL,
        description: "Read one reference document from a loaded skill.",
        parameters: {
          type: "object",
          properties: {
            skill: { type: "string", maxLength: 24 },
            reference: { type: "string", maxLength: 32 },
          },
          required: ["skill", "reference"],
          additionalProperties: false,
        },
      },
    },
    stages: ["input", "output"],
    async execute(args, context) {
      const { signal } = context
      const kind =
        typeof args.skill === "string" && typeof args.reference === "string"
          ? "refused"
          : "invalid"
      const skill = findVisible(args.skill)
      if (!skill || !activeIds.includes(skill.id))
        return refusal(
          context,
          kind,
          "Load the skill before reading its references."
        )
      const reference = skill.references?.find(
        (item) => item.name === args.reference
      )
      if (!reference)
        return refusal(
          context,
          kind,
          "That skill has no reference with that name."
        )
      try {
        return await loadDocument(reference.load, signal)
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof RequiredOperationError) throw error
        return refusal(
          context,
          error instanceof Timeout ? "timeout" : "refused",
          "The reference could not be loaded."
        )
      }
    },
  }

  return {
    tools() {
      if (visible.length === 0) return []
      const available = [...bound.values()]
        .filter(
          (entry) =>
            entry.calls < entry.maxCalls && totalCalls < limits.maxToolCalls
        )
        .map((entry) => entry.tool)
      const hasReferences = activeIds.some(
        (id) => (catalog.get(id)?.references?.length ?? 0) > 0
      )
      return [
        searchTool,
        loadTool,
        ...(hasReferences ? [referenceTool] : []),
        ...available,
      ]
    },
    index() {
      if (visible.length === 0) return ""
      const shown = visible.slice(0, limits.maxSearchResults * 2)
      const more = visible.length - shown.length
      return [
        `Skills (load with ${SKILL_LOAD_TOOL}, find more with ${SKILL_SEARCH_TOOL}):`,
        ...shown.map((skill) => describe(skill, false)),
        ...(more > 0 ? [`…and ${more} more.`] : []),
      ].join("\n")
    },
    active: () => [...activeIds],
  }
}

function describe(skill: SkillDescriptor, loaded: boolean) {
  return `- ${skill.id}: ${skill.summary}${loaded ? " (loaded)" : ""}`
}

function activationText(
  skill: SkillDescriptor,
  instructions: string,
  tools: Bound[],
  withheld: string[],
  stage: EngineStage
) {
  const lines = [`Loaded skill ${skill.id} (${skill.name}).`]
  if (tools.length > 0) {
    lines.push("Tools callable from your next round:")
    for (const { tool, descriptor } of tools) {
      const note = descriptor.stages.includes(stage)
        ? ""
        : " — not in this stage"
      lines.push(
        `- ${tool.definition.function.name} [${descriptor.stages.join(", ")}]${note}`
      )
    }
  }
  if (withheld.length > 0)
    lines.push(`Not permitted this turn: ${withheld.join(", ")}.`)
  if (skill.references?.length) {
    lines.push(`References (read with ${SKILL_REFERENCE_TOOL}):`)
    for (const reference of skill.references)
      lines.push(`- ${reference.name}: ${reference.title}`)
  }
  return `${lines.join("\n")}\n\n${instructions}`
}

/** Races the work against the turn's signal and a deadline, aborting the inner signal on either. */
async function withDeadline<T>(
  work: (signal: AbortSignal) => T | Promise<T>,
  outer: AbortSignal,
  timeoutMs: number
): Promise<T> {
  outer.throwIfAborted()
  const controller = new AbortController()
  const forward = () => controller.abort(outer.reason)
  outer.addEventListener("abort", forward, { once: true })
  const timer = setTimeout(() => controller.abort(new Timeout()), timeoutMs)
  const stopped = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => reject(controller.signal.reason),
      { once: true }
    )
  })
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        controller.signal.throwIfAborted()
        return work(controller.signal)
      }),
      stopped,
    ])
  } finally {
    clearTimeout(timer)
    outer.removeEventListener("abort", forward)
  }
}

/** The refusal text the agent reads, reported out of band as well. */
function refusal(
  context: { failed?: (kind: ToolFailure) => void },
  kind: ToolFailure,
  error: string
): string {
  context.failed?.(kind)
  return JSON.stringify({ error })
}

function limitText(text: string, max: number): string {
  const marker = "\n[truncated]"
  return text.length <= max ? text : text.slice(0, max - marker.length) + marker
}
