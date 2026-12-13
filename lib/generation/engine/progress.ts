import type { ComposedContext } from "@/lib/generation/types"
import type { TurnProgress, TurnStep } from "@/lib/story/turn-progress"
import { humanizeKey } from "@/lib/story/turn-effects"
import type { ModuleManifest } from "./modules/manifest"
import { includesGuides, moduleReferences } from "./runtime/descriptor"
import type { PlannedHook } from "./runtime/prepare"
import type { RuntimeIssue, RuntimeDiagnostic } from "./runtime/types"
import type { TracedCall } from "./trace"
import type { AgentRound } from "./types"

const failures = {
  invalid: "received invalid arguments",
  refused: "was refused",
  timeout: "timed out",
  threw: "failed",
  stopped: "was stopped",
  skipped: "could not run",
}

// Reserve space for narration and agent rounds even when many bindings or hooks are skipped.
const MAX_NOTICES = 32
const MAX_STEPS = 128
const short = (text: string) =>
  text.length <= 140 ? text : text.slice(0, 139) + "…"

// Only known structured fields cross the wire. Guest text can contain the whole passage.
function resultOf(
  name: string | null,
  text: string,
  fallback: string,
  moduleLabel?: string
) {
  if (name === "skill_search") {
    const count = text.match(/^- /gm)?.length ?? 0
    return count
      ? `Found ${count} matching ${count === 1 ? "module" : "modules"}.`
      : "No modules matched."
  }
  if (!text.startsWith("{") || text.length > 16384) return fallback
  try {
    const data = JSON.parse(text)
    if (name === "character_lookup" && Array.isArray(data.matches)) {
      const names = data.matches.map((m: { name: string }) => m.name)
      return names.length
        ? `Found ${short(names.join(", "))} in the character cards.`
        : "No character cards matched."
    }
    if (name === "story_observe") {
      const rejected = Object.values(data).some(
        (proposal) => (proposal as { ok: boolean }).ok === false
      )
      return rejected
        ? "Some observations were declined."
        : "Checked the passage for story changes."
    }
    if (moduleLabel) {
      const tool = moduleLabel
      if (Number.isFinite(data.before) && Number.isFinite(data.after))
        return `${tool} · ${data.before} → ${data.after}`
      if (Array.isArray(data.rolls) && Number.isFinite(data.total))
        return `${tool} · Rolled ${data.total}.`
      if (Array.isArray(data.cells))
        return `${tool} · Read ${data.cells.length} state values.`
      if (data.declined) return `${tool} was declined.`
      if (Number.isFinite(data.affection))
        return `${tool} · Affection ${data.affection}.`
      if (Number.isFinite(data.set?.value))
        return `${tool} · Set to ${data.set.value}.`
      if (
        data.settled?.kind === "purchase" &&
        Number.isFinite(data.settled.total) &&
        Number.isFinite(data.purse)
      )
        return `${tool} · Cost ${data.settled.total}, balance ${data.purse}.`
    }
  } catch {
    // A module is free to return plain text.
  }
  return fallback
}

function contextLabel(context: ComposedContext) {
  const sources = [
    context.memory && "memory",
    context.summary && "the recap",
    context.storyText && "recent prose",
    context.authorsNote && "the author’s note",
    context.world?.length ? "the living world" : "",
    context.lore.length
      ? "lore for " + short(context.lore.map((card) => card.name).join(", "))
      : "",
  ].filter(Boolean)
  return sources.length
    ? "Reading " + new Intl.ListFormat("en").format(sources)
    : "Reading the story context"
}

function toolAction(
  name: string,
  label: string,
  read: string,
  title: string,
  showSource: boolean
) {
  switch (name) {
    case "skill_load":
    case "skill_reference":
      return `Reading “${read}”` + (showSource ? " from " + title : "")
    case "character_lookup":
      return "Looking up a character"
    case "skill_search":
      return "Searching modules"
    case "story_observation_context":
      return "Reading cards and world state"
    case "story_observe":
      return "Checking story changes"
    default:
      return "Running " + label
  }
}

export function trackTurn(
  turn: TurnProgress,
  modules: readonly ModuleManifest[],
  emit: (index: number, step: TurnStep) => void
) {
  let notices = 0
  let skipped = 0
  const start = performance.now()
  const now = () => Math.round(performance.now() - start)
  const moduleFor = (id: unknown) => modules.find((m) => m.id === id)
  function begin(kind: TurnStep["kind"], name: string, label: string) {
    const index = turn.steps.length
    const step: TurnStep = {
      kind,
      name: short(name),
      label: short(label),
      atMs: now(),
    }
    function send(update: TurnStep) {
      if (turn.status || index >= MAX_STEPS) return
      turn.steps[index] = update
      emit(index, update)
    }
    send(step)
    return (result: string, failed = false) =>
      send({
        ...turn.steps[index]!,
        ms: now() - step.atMs,
        result: short(result),
        ...(failed && { failed }),
      })
  }
  return {
    issue(issue: RuntimeIssue | RuntimeDiagnostic) {
      if (++notices > MAX_NOTICES && issue.kind !== "required_hook_unbound") {
        if (notices === MAX_NOTICES + 1)
          begin(
            "issue",
            "module setup",
            "Other issues"
          )("More module issues are listed in Modules.", true)
        return
      }
      const part =
        "part" in issue && issue.part
          ? "hook" in issue.part
            ? issue.part.hook
            : issue.part.tool
          : "tool" in issue
            ? issue.tool
            : undefined
      const label = [
        moduleFor(issue.moduleId)?.name ?? issue.moduleId,
        part && humanizeKey(part),
      ]
        .filter(Boolean)
        .join(" · ")
      begin(
        "issue",
        issue.moduleId + " · " + issue.kind,
        label
      )(label + " · " + humanizeKey(issue.kind) + ".", true)
    },
    skipped(plan: PlannedHook) {
      if (++skipped <= 16) this.hook(plan)("skipped")
      else if (skipped === 17)
        begin(
          "issue",
          "module hooks",
          "Skipped hooks"
        )("Additional hooks could not run.", true)
    },
    hook({ moduleId, hook, directs }: PlannedHook) {
      const title = moduleFor(moduleId)?.name ?? moduleId
      const label = humanizeKey(hook.id)
      const target =
        hook.target.kind === "tool" ? hook.target.tool : hook.target.script
      const finish = begin(
        "hook",
        `${moduleId} · ${hook.id} · ${hook.target.kind} ${target} · ${hook.topic ?? hook.event}`,
        `Running ${title} · ${label}`
      )
      return (outcome: "ok" | keyof typeof failures, result?: string) => {
        if (outcome !== "ok")
          finish(
            `${title} · ${label} ${failures[outcome]}.`,
            outcome !== "stopped"
          )
        else if (hook.event === "turn.beforeWrite" && directs && result?.trim())
          finish(`${title} sent “${label}” to the narrator.`)
        else
          finish(
            resultOf(
              null,
              result ?? "",
              `${title} ran “${label}”.`,
              `${title} · ${label}`
            )
          )
      }
    },
    tool(name: string, args: Record<string, unknown>) {
      const [id, local] = name.split("__")
      const mod = moduleFor(local ? id : args.skill)
      const title = mod?.name ?? "module"
      const reference =
        name === "skill_reference" && mod
          ? moduleReferences(mod).find((r) => r.name === args.reference)?.title
          : undefined
      const label = local
        ? `${title} · ${humanizeKey(local)}`
        : humanizeKey(name)
      const guides =
        name === "skill_load" && mod && includesGuides(mod)
          ? mod.skills.map((skill) => skill.name).join(", ")
          : ""
      const read = reference ?? (guides || title)
      const action = toolAction(
        name,
        label,
        read,
        title,
        Boolean(reference || guides)
      )
      const finish = begin("tool", name, action)
      return (outcome: TracedCall["outcome"] | "stopped", result = "") => {
        if (outcome !== "ok")
          return finish(`${label} ${failures[outcome]}.`, outcome !== "stopped")
        const fallback = action.startsWith("Reading ")
          ? action.replace("Reading ", "Read ") + "."
          : label + " completed."
        finish(resultOf(name, result, fallback, local ? label : undefined))
      }
    },
    agent(round: AgentRound, context: ComposedContext): AgentRound {
      let first = true
      return async (input) => {
        const reading = first
        first = false
        const before = input.tools.some(
          (t) => t.function.name === "story_write"
        )
        const label = reading
          ? contextLabel(context)
          : before
            ? "Planning the passage"
            : "Reviewing the passage"
        const finish = begin(
          reading ? "context" : "agent",
          before ? "Agent · input" : "Agent · output",
          label
        )
        try {
          const answer = await round(input)
          finish(
            (reading
              ? label.replace("Reading ", "Read ")
              : before
                ? "Planned the passage"
                : "Reviewed the passage") + "."
          )
          return answer
        } catch (error) {
          finish(
            input.signal.aborted
              ? "Agent stopped."
              : "The agent could not finish this step.",
            !input.signal.aborted
          )
          throw error
        }
      }
    },
    narration() {
      return begin("narration", "story_write", "Writing")
    },
    firstText() {
      const index = turn.steps.findLastIndex((s) => s.kind === "narration")
      if (index < 0) return
      const step = turn.steps[index]!
      turn.steps[index] = { ...step, firstTextMs: now() - step.atMs }
      emit(index, turn.steps[index]!)
    },
  }
}
