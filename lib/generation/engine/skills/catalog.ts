import type { EngineStage, ToolFailure } from "../turn"
import { schemaProblem, type ArgumentSchema } from "./schema"

/**
 * Plain in-memory skill descriptors. Integration adapts resolved modules into
 * these; nothing here reads storage. Documents load lazily and only on request.
 */
export interface SkillDescriptor {
  /** Lowercase letters, digits and single hyphens; at most 24 characters. */
  id: string
  name: string
  /** One line shown in discovery before the skill is loaded. */
  summary: string
  tags?: readonly string[]
  /** Every permission must be granted for the skill to be found or loaded. */
  permissions?: readonly string[]
  /** Markdown returned when the agent loads the skill. */
  instructions: DocumentLoader
  references?: readonly SkillReference[]
  tools?: readonly SkillToolDescriptor[]
}

export type DocumentLoader = (context: {
  signal: AbortSignal
}) => string | Promise<string>

export interface SkillReference {
  name: string
  title: string
  load: DocumentLoader
}

export interface SkillToolContext {
  stage: EngineStage
  signal: AbortSignal
  passage?: string
  callId: string
  skillId: string
  failed?: (kind: ToolFailure) => void
}

export interface SkillToolDescriptor {
  /** Lowercase snake case without a double underscore; at most 32 characters. */
  name: string
  description: string
  stages: readonly EngineStage[]
  parameters: ArgumentSchema
  /** The tool binds only when every permission is granted. */
  permissions?: readonly string[]
  /** Tighter per-turn bounds than the session's. */
  limits?: { maxCalls?: number; timeoutMs?: number }
  /** Receives arguments that already match `parameters`. */
  execute(
    args: Record<string, unknown>,
    context: SkillToolContext
  ): string | Promise<string>
}

export interface SkillCatalog {
  readonly skills: readonly SkillDescriptor[]
  get(id: string): SkillDescriptor | undefined
}

export class SkillCatalogError extends Error {}

const SKILL_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const TOOL_NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/
const REFERENCE_NAME = SKILL_ID
const STAGES = new Set<EngineStage>(["input", "output"])

/** Validates descriptors up front so a bad module fails at resolve time, not mid-turn. */
export function createSkillCatalog(
  descriptors: readonly SkillDescriptor[]
): SkillCatalog {
  const byId = new Map<string, SkillDescriptor>()
  for (const skill of descriptors.map(snapshot)) {
    const fail = (reason: string) => {
      throw new SkillCatalogError(
        `Skill ${JSON.stringify(skill.id)}: ${reason}`
      )
    }
    if (!SKILL_ID.test(skill.id) || skill.id.length > 24) fail("id is invalid")
    if (byId.has(skill.id)) fail("id is duplicated")
    if (!skill.name.trim() || skill.name.length > 60)
      fail("name must be 1–60 characters")
    if (!skill.summary.trim() || skill.summary.length > 200)
      fail("summary must be 1–200 characters")
    if (typeof skill.instructions !== "function")
      fail("instructions must be a loader")

    const references = new Set<string>()
    for (const reference of skill.references ?? []) {
      if (!REFERENCE_NAME.test(reference.name) || reference.name.length > 32)
        fail(`reference ${JSON.stringify(reference.name)} has an invalid name`)
      if (references.has(reference.name))
        fail(`reference ${reference.name} is duplicated`)
      references.add(reference.name)
    }

    const tools = new Set<string>()
    for (const tool of skill.tools ?? []) {
      if (!TOOL_NAME.test(tool.name) || tool.name.length > 32)
        fail(`tool ${JSON.stringify(tool.name)} has an invalid name`)
      if (tools.has(tool.name)) fail(`tool ${tool.name} is duplicated`)
      tools.add(tool.name)
      if (!tool.description.trim() || tool.description.length > 1_024)
        fail(`tool ${tool.name} needs a description of at most 1024 characters`)
      if (
        tool.stages.length === 0 ||
        tool.stages.some((stage) => !STAGES.has(stage))
      )
        fail(`tool ${tool.name} must declare input or output stages`)
      const problem = schemaProblem(tool.parameters)
      if (problem) fail(`tool ${tool.name}: ${problem}`)
      for (const key of ["maxCalls", "timeoutMs"] as const) {
        const value = tool.limits?.[key]
        if (value !== undefined && (!Number.isInteger(value) || value < 1))
          fail(`tool ${tool.name}: ${key} must be a positive integer`)
      }
    }
    byId.set(skill.id, skill)
  }

  const skills = Object.freeze(
    [...byId.values()].sort((a, b) => compare(a.id, b.id))
  )
  return Object.freeze({ skills, get: (id: string) => byId.get(id) })
}

/** Copies declared fields into frozen objects the catalog owns, so later edits cannot change grants or schemas. */
function snapshot(skill: SkillDescriptor): SkillDescriptor {
  return deepFreeze({
    id: skill.id,
    name: skill.name,
    summary: skill.summary,
    tags: skill.tags && [...skill.tags],
    permissions: skill.permissions && [...skill.permissions],
    instructions: skill.instructions,
    references: skill.references?.map(({ name, title, load }) => ({
      name,
      title,
      load,
    })),
    tools: skill.tools?.map((tool) => ({
      name: tool.name,
      description: tool.description,
      stages: [...tool.stages],
      parameters: cloneSchema(skill.id, tool),
      permissions: tool.permissions && [...tool.permissions],
      limits: tool.limits && {
        maxCalls: tool.limits.maxCalls,
        timeoutMs: tool.limits.timeoutMs,
      },
      execute: tool.execute,
    })),
  })
}

function cloneSchema(skillId: string, tool: SkillToolDescriptor) {
  try {
    return structuredClone(tool.parameters)
  } catch {
    throw new SkillCatalogError(
      `Skill ${JSON.stringify(skillId)}: tool ${tool.name}: parameters must be plain JSON`
    )
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

export function skillToolName(skillId: string, toolName: string): string {
  return `${skillId}__${toolName}`
}

/** Ranks by whole-word hits in id and name, then tags, then summary; ties sort by id. */
export function searchSkills(
  skills: readonly SkillDescriptor[],
  query: string,
  limit: number
): SkillDescriptor[] {
  const words = tokens(query)
  if (words.length === 0) return skills.slice(0, limit)
  return skills
    .map((skill) => {
      const head = new Set(tokens(`${skill.id} ${skill.name}`))
      const tags = new Set((skill.tags ?? []).flatMap(tokens))
      const summary = new Set(tokens(skill.summary))
      const score = words.reduce(
        (total, word) =>
          total +
          (head.has(word) ? 3 : 0) +
          (tags.has(word) ? 2 : 0) +
          (summary.has(word) ? 1 : 0),
        0
      )
      return { skill, score }
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || compare(a.skill.id, b.skill.id))
    .slice(0, limit)
    .map(({ skill }) => skill)
}

function tokens(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? []
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0
}
