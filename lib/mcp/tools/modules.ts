// lib/mcp/tools/modules.ts — Story module authoring: inspect, dry-run, write.
//
// Writes go through the validated module service, which locks the story,
// refuses during a run, checks dependencies, and publishes sync. Reads and
// dry runs never write and never call a model. Reads bind scripts as a live
// turn would without running them; a dry run runs them only on request.
import { z } from "zod"

import {
  boundCell,
  checkManifest,
  clipText,
} from "@/lib/generation/engine/modules/diagnose"
import {
  dryRunModuleTurn,
  inspectStoryModules,
  openInspectionScripts,
  passagesForRuns,
  readPassageTurn,
  readStoryEngineState,
  type ModuleOverview,
} from "@/lib/generation/engine/modules/inspect"
import type { ModuleManifest } from "@/lib/generation/engine/modules/manifest"
import {
  disableModule,
  enableModule,
  installModule,
  uninstallModule,
  updateModule,
} from "@/lib/generation/engine/modules/service"
import type { RuntimeIssue } from "@/lib/generation/engine/runtime"
import { recentTurnTraces } from "@/lib/generation/engine/trace"
import {
  line,
  paginate,
  plural,
  runTool,
  structured,
  ToolInputError,
  type RegisterTool,
} from "@/lib/mcp/helpers"
import { NO_ORIGIN } from "@/lib/services/context"
import type { ServiceResult } from "@/lib/services/result"

const MAX_CELLS = 100
const MAX_MODULES = 100
const MAX_ISSUES = 50
const MAX_CALLS = 8
const MAX_PASSAGE = 4_000

const storyId = z.string().min(1).describe("The story, from list_stories.")
const moduleIdArg = z
  .string()
  .min(1)
  .max(24)
  .describe("An installed module id, from modules.")
const manifestArg = z
  .record(z.string(), z.unknown())
  .describe(
    "A whole schemaVersion 1 module manifest. See lib/generation/engine/modules/README.md for the shape."
  )

const issue = z.object({
  moduleId: z.string(),
  kind: z.string(),
  message: z.string(),
  part: z.record(z.string(), z.string()).optional(),
})
const cell = z.object({
  owner: z.string(),
  address: z.record(z.string(), z.string()),
  value: z.unknown().optional(),
  preview: z.string().optional(),
})
const loose = z.record(z.string(), z.unknown())
const scriptsField = z
  .enum(["quickjs", "off", "unavailable"])
  .describe(
    "Whether this server runs module scripts. off: STORY_MODULE_SCRIPTS is not quickjs. unavailable: the sandbox failed to start. Script tools and hooks bind only under quickjs."
  )

function unwrap<T>(result: ServiceResult<T>, hint = ""): T {
  if (!result.ok)
    throw new ToolInputError(hint ? `${result.error} ${hint}` : result.error)
  return result.data
}

function validManifest(raw: unknown): ModuleManifest {
  const checked = checkManifest(raw)
  if (checked.ok) return checked.manifest
  throw new ToolInputError(
    `The manifest does not validate:\n- ${checked.problems.join("\n- ")}`
  )
}

function issuesFor(overview: ModuleOverview, moduleId: string) {
  return shown(overview.issues.filter((i) => i.moduleId === moduleId))
}

/** Issue messages can echo manifest text, so each is clipped and the list capped. */
function shown(issues: readonly RuntimeIssue[]): RuntimeIssue[] {
  return issues
    .slice(0, MAX_ISSUES)
    .map((i) => ({ ...i, message: clipText(i.message) }))
}

/** A manifest without resource and skill bodies, which can run to 256 KiB. */
function outline(manifest: ModuleManifest) {
  return {
    ...manifest,
    resources: manifest.resources.map(({ content, ...rest }) => ({
      ...rest,
      chars: content.length,
    })),
    skills: manifest.skills.map(({ markdown, ...rest }) => ({
      ...rest,
      chars: markdown.length,
    })),
  }
}

/* -------------------------------------------------------------------------- */
/* modules                                                                    */
/* -------------------------------------------------------------------------- */

const modulesInput = z.object({
  storyId,
  cursor: z.string().optional().describe("From a previous list's nextCursor."),
  moduleId: moduleIdArg.optional().describe("Show one module in detail."),
  full: z
    .boolean()
    .optional()
    .describe(
      "With moduleId, return the whole manifest, with resource and skill bodies replaced by their lengths."
    ),
  file: z
    .string()
    .max(128)
    .optional()
    .describe("With moduleId, return one resource's text by path."),
  skill: z
    .string()
    .max(24)
    .optional()
    .describe("With moduleId, return one skill's markdown by id."),
})

const modulesOutput = z.object({
  storyId: z.string(),
  engineEnabled: z.boolean(),
  scripts: scriptsField,
  bound: z
    .array(z.string())
    .describe(
      "Modules a live turn binds, dependencies first. They run only when engineEnabled is true and turnBlocked is null."
    ),
  turnBlocked: z
    .string()
    .nullable()
    .describe("Why every engine turn would fail before narration."),
  modules: z.array(loose).optional().describe("At most 100 per page."),
  totalModules: z.number().int().optional(),
  nextCursor: z
    .string()
    .optional()
    .describe("Pass as cursor for the next page of modules."),
  module: loose.optional(),
  issues: z.array(issue).describe("At most 50."),
  totalIssues: z.number().int().optional(),
  text: z.string().optional(),
})

export const registerModules: RegisterTool = (server) => {
  server.registerTool(
    "modules",
    {
      title: "Story modules",
      description:
        "List a story's installed modules with what a live turn binds, and every resolution or binding issue. Pass moduleId for one module's tools, hooks, state and files; add full, file, or skill to read its manifest or one body.",
      inputSchema: modulesInput,
      outputSchema: modulesOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) =>
      runTool("modules", async () => {
        const scripts = await openInspectionScripts({
          run: false,
          signal: ctx.mcpReq.signal,
        })
        const overview = unwrap(
          await inspectStoryModules(args.storyId, scripts.host)
        )
        const { engineEnabled, bound, records, turnBlocked } = overview
        const base = {
          storyId: args.storyId,
          engineEnabled,
          scripts: scripts.availability,
          bound: bound.slice(0, MAX_MODULES),
          turnBlocked: turnBlocked && clipText(turnBlocked),
        }
        if (!args.moduleId) {
          const page = paginate(records, args.cursor, MAX_MODULES)
          return structured(
            line(
              plural(records.length, "module"),
              `${bound.length} bound`,
              overview.issues.length > 0 &&
                plural(overview.issues.length, "issue"),
              !engineEnabled && "engine off",
              turnBlocked && "turns blocked"
            ),
            {
              ...base,
              totalModules: page.total,
              ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
              modules: page.items.map((r) => ({
                moduleId: r.moduleId,
                name: r.manifest.name,
                version: r.version,
                enabled: r.enabled,
                active: overview.active.includes(r.moduleId),
                bound: bound.includes(r.moduleId),
                tools: r.manifest.tools.length,
                hooks: r.manifest.hooks.length,
                state: r.manifest.state.length,
                updatedAt: r.updatedAt,
              })),
              issues: shown(overview.issues),
              totalIssues: overview.issues.length,
            }
          )
        }

        const record = records.find((r) => r.moduleId === args.moduleId)
        const issues = issuesFor(overview, args.moduleId)
        if (!record) {
          if (issues.length > 0)
            return structured(`${args.moduleId} · stored row invalid`, {
              ...base,
              issues,
            })
          throw new ToolInputError(
            `${args.moduleId} is not installed. Call modules for the list.`
          )
        }
        const { manifest } = record
        if (args.file !== undefined) {
          const file = manifest.resources.find((r) => r.path === args.file)
          if (!file)
            throw new ToolInputError(
              `${args.moduleId} has no resource ${args.file}. Its files: ${manifest.resources.map((r) => r.path).join(", ") || "none"}.`
            )
          return structured(`${args.moduleId} · ${file.path}`, {
            ...base,
            issues,
            text: file.content,
          })
        }
        if (args.skill !== undefined) {
          const skill = manifest.skills.find((s) => s.id === args.skill)
          if (!skill)
            throw new ToolInputError(
              `${args.moduleId} has no skill ${args.skill}. Its skills: ${manifest.skills.map((s) => s.id).join(", ") || "none"}.`
            )
          return structured(`${args.moduleId} · skill ${skill.id}`, {
            ...base,
            issues,
            text: skill.markdown,
          })
        }
        const plan = overview.prepared.plan.modules.find(
          (m) => m.manifest.id === args.moduleId
        )
        const boundTools = new Set(plan?.tools.map((t) => t.tool.name))
        const boundHooks = new Set(plan?.hooks.map((h) => h.hook.id))
        const detail = args.full
          ? outline(manifest)
          : {
              id: manifest.id,
              name: manifest.name,
              version: manifest.version,
              description: manifest.description,
              permissions: manifest.permissions,
              dependencies: manifest.dependencies,
              tools: manifest.tools.map((t) => ({
                name: t.name,
                wireName: `${manifest.id}__${t.name}`,
                stages: t.stages,
                handler: t.handler,
                permissions: t.permissions,
                ...(t.when ? { when: t.when } : {}),
                bound: boundTools.has(t.name),
              })),
              hooks: manifest.hooks.map((h) => ({
                id: h.id,
                event: h.event,
                ...(h.topic ? { topic: h.topic } : {}),
                target: h.target,
                required: h.required,
                bound: boundHooks.has(h.id),
              })),
              state: manifest.state.map((f) => ({
                key: f.key,
                scope: f.scope,
                description: f.description,
              })),
              resources: outline(manifest).resources,
              skills: outline(manifest).skills,
              scripts: manifest.scripts.map((s) => ({
                id: s.id,
                entry: s.entry,
              })),
            }
        return structured(
          line(
            `${manifest.id} ${manifest.version}`,
            record.enabled ? "enabled" : "disabled",
            bound.includes(manifest.id) ? "bound" : "not bound",
            issues.length > 0 && plural(issues.length, "issue")
          ),
          {
            ...base,
            module: {
              ...detail,
              enabled: record.enabled,
              installedAt: record.installedAt,
              updatedAt: record.updatedAt,
            },
            issues,
          }
        )
      })
  )
}

/* -------------------------------------------------------------------------- */
/* engine_state                                                               */
/* -------------------------------------------------------------------------- */

const engineStateInput = z.object({
  storyId,
  position: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "A live passage. Adds the state effects its turn committed and its agent and narrator ledger rounds."
    ),
})

const engineStateOutput = z.object({
  storyId: z.string(),
  scripts: scriptsField,
  bound: z.array(z.string()),
  cells: z
    .array(cell)
    .describe(
      "Live state every bound module sees, after undo and take selection. Large values come as a preview."
    ),
  totalCells: z.number().int(),
  turns: z
    .array(loose)
    .describe(
      "Recent engine turns on this server, newest first. Lost on restart. Never holds prompts, prose, arguments or results."
    ),
  passage: loose.optional(),
})

export const registerEngineState: RegisterTool = (server) => {
  server.registerTool(
    "engine_state",
    {
      title: "Engine state and turns",
      description:
        "Read a story's live module state and recent engine turn traces: modules bound, issues, tool calls with their outcome and timing, hook diagnostics, and whether the passage published. Pass position for one passage's committed effects and ledger rounds.",
      inputSchema: engineStateInput,
      outputSchema: engineStateOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) =>
      runTool("engine_state", async () => {
        const scripts = await openInspectionScripts({
          run: false,
          signal: ctx.mcpReq.signal,
        })
        const state = unwrap(
          await readStoryEngineState(args.storyId, scripts.host)
        )
        const traces = recentTurnTraces(args.storyId)
        const passages = await passagesForRuns(
          args.storyId,
          traces.map((t) => t.runId)
        )
        const passage =
          args.position === undefined
            ? undefined
            : unwrap(
                await readPassageTurn(
                  args.storyId,
                  args.position,
                  // Read after the passage, and only a finished trace has its ledger.
                  (entryId) =>
                    recentTurnTraces(args.storyId).find(
                      (t) => t.runId === entryId && t.finishedAt
                    )?.ledger
                ),
                "Call story_map for live positions."
              )
        const cells = state.cells.slice(0, MAX_CELLS).map(boundCell)
        return structured(
          line(
            plural(state.cells.length, "cell"),
            plural(traces.length, "recent turn"),
            passage &&
              `position ${args.position}: ${plural(passage.effectCount, "effect")}, ${plural(passage.rounds.length, "round")}`
          ),
          {
            storyId: args.storyId,
            scripts: scripts.availability,
            bound: state.modules.slice(0, MAX_MODULES),
            cells,
            totalCells: state.cells.length,
            turns: traces.map((trace) => ({
              ...trace,
              passage: passages.get(trace.runId) ?? null,
            })),
            ...(passage ? { passage } : {}),
          }
        )
      })
  )
}

/* -------------------------------------------------------------------------- */
/* test_module                                                                */
/* -------------------------------------------------------------------------- */

const testInput = z.object({
  storyId,
  manifest: manifestArg
    .optional()
    .describe(
      "A candidate to validate and run in place of, or beside, the installed modules. Omit to test what is installed."
    ),
  calls: z
    .array(
      z.object({
        tool: z
          .string()
          .max(64)
          .describe("Wire name, <moduleId>__<tool>. Its module loads first."),
        stage: z.enum(["input", "output"]),
        args: z.record(z.string(), z.unknown()).optional(),
      })
    )
    .max(MAX_CALLS)
    .optional()
    .describe(
      "Tool calls to make. Input calls run before narration and output calls after it."
    ),
  passage: z
    .string()
    .max(MAX_PASSAGE)
    .optional()
    .describe(
      "Narration to simulate. Runs turn.beforeWrite and turn.afterWrite hooks around it. No model is called."
    ),
  runScripts: z
    .boolean()
    .optional()
    .describe(
      "Run script tools and hooks in the sandbox. Refused unless the server runs scripts. Without it, they bind but answer that scripts did not run."
    ),
})

const testOutput = z.object({
  storyId: z.string(),
  valid: z.boolean(),
  scripts: scriptsField.optional(),
  problems: z.array(z.string()).optional(),
  report: loose.optional(),
})

export const registerTestModule: RegisterTool = (server) => {
  server.registerTool(
    "test_module",
    {
      title: "Dry-run modules",
      description:
        "Validate a candidate manifest with every problem listed, then run one simulated turn: bindings, hooks, the given tool calls, and a narration you supply. Reports results, hook diagnostics, readiness and state changes. Calls no model and writes nothing. Runs module scripts only with runScripts.",
      inputSchema: testInput,
      outputSchema: testOutput,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, ctx) =>
      runTool("test_module", async () => {
        let candidate: ModuleManifest | undefined
        if (args.manifest !== undefined) {
          const checked = checkManifest(args.manifest)
          if (!checked.ok)
            return structured(
              `invalid · ${plural(checked.problems.length, "problem")}`,
              {
                storyId: args.storyId,
                valid: false,
                problems: checked.problems,
              }
            )
          candidate = checked.manifest
        }
        const signal = ctx.mcpReq.signal
        const scripts = await openInspectionScripts({
          run: args.runScripts === true,
          signal,
        })
        if (args.runScripts && scripts.availability !== "quickjs")
          throw new ToolInputError(
            scripts.availability === "off"
              ? "runScripts is refused: this server runs no module scripts. Its operator enables them with STORY_MODULE_SCRIPTS=quickjs."
              : "runScripts is refused: the script sandbox failed to start on this server. Check the server log."
          )
        const report = unwrap(
          await dryRunModuleTurn({
            storyId: args.storyId,
            candidate,
            calls: args.calls ?? [],
            passage: args.passage,
            scripts: scripts.host,
            signal,
          })
        )
        const failedSteps = report.steps.filter((s) => !s.ok).length
        return structured(
          line(
            report.wouldRefuse ? "write would be refused" : "valid",
            `${report.bound.length} bound`,
            report.issues.length > 0 && plural(report.issues.length, "issue"),
            failedSteps > 0 && `${failedSteps} failed steps`,
            report.ready ? "ready" : "blocked",
            plural(report.changes.length, "state change")
          ),
          {
            storyId: args.storyId,
            valid: true,
            scripts: scripts.availability,
            report: {
              ...report,
              bound: report.bound.slice(0, MAX_MODULES),
              blocked: report.blocked && clipText(report.blocked),
              issues: shown(report.issues),
            },
          }
        )
      })
  )
}

/* -------------------------------------------------------------------------- */
/* module_write                                                               */
/* -------------------------------------------------------------------------- */

const writeInput = z.object({
  storyId,
  action: z.enum(["install", "update", "enable", "disable"]),
  manifest: manifestArg
    .optional()
    .describe(
      "For install and update. update replaces the module with the same id."
    ),
  moduleId: moduleIdArg.optional().describe("For enable and disable."),
  enabled: z.boolean().optional().describe("For install. Default true."),
})

const writeOutput = z.object({
  storyId: z.string(),
  scripts: scriptsField.nullable(),
  moduleId: z.string(),
  version: z.string(),
  enabled: z.boolean(),
  bound: z
    .boolean()
    .nullable()
    .describe(
      "Whether a live turn binds it. Null when the diagnostics read failed after the write committed."
    ),
  turnBlocked: z
    .string()
    .nullable()
    .optional()
    .describe("Why every engine turn would fail before narration."),
  issues: z
    .array(issue)
    .describe("This module's binding issues after the write."),
})

export const registerModuleWrite: RegisterTool = (server) => {
  server.registerTool(
    "module_write",
    {
      title: "Install or change a module",
      description:
        "Install, update, enable, or disable a story module. Refused while a turn runs, or when it would break a dependency. Validate with test_module first. Returns the module's state and binding issues.",
      inputSchema: writeInput,
      outputSchema: writeOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, ctx) =>
      runTool("module_write", async () => {
        const { storyId: id, action } = args
        let result
        if (action === "install" || action === "update") {
          if (args.manifest === undefined)
            throw new ToolInputError(`${action} needs a manifest.`)
          const manifest = validManifest(args.manifest)
          result =
            action === "install"
              ? await installModule(
                  { storyId: id, manifest, enabled: args.enabled ?? true },
                  NO_ORIGIN
                )
              : await updateModule({ storyId: id, manifest }, NO_ORIGIN)
        } else {
          if (!args.moduleId)
            throw new ToolInputError(`${action} needs a moduleId.`)
          const ref = { storyId: id, moduleId: args.moduleId }
          result =
            action === "enable"
              ? await enableModule(ref, NO_ORIGIN)
              : await disableModule(ref, NO_ORIGIN)
        }
        const record = unwrap(result)
        // The write has committed, so a failed diagnostics read must not
        // turn into an error that says nothing was written.
        const diagnostics = await openInspectionScripts({
          run: false,
          signal: ctx.mcpReq.signal,
        })
          .then(async (scripts) => ({
            scripts: scripts.availability,
            overview: await inspectStoryModules(id, scripts.host),
          }))
          .catch((error) => {
            console.error("[mcp:module_write] diagnostics", error)
            return null
          })
        const overview = diagnostics?.overview
        const known = overview?.ok ? overview.data : null
        const bound = known ? known.bound.includes(record.moduleId) : null
        const issues = known ? issuesFor(known, record.moduleId) : []
        return structured(
          line(
            `${action} ${record.moduleId} ${record.version}`,
            record.enabled ? "enabled" : "disabled",
            bound === null ? "bindings unknown" : bound ? "bound" : "not bound",
            issues.length > 0 && plural(issues.length, "issue"),
            known?.turnBlocked && "turns blocked"
          ),
          {
            storyId: id,
            scripts: diagnostics?.scripts ?? null,
            moduleId: record.moduleId,
            version: record.version,
            enabled: record.enabled,
            bound,
            turnBlocked: known?.turnBlocked
              ? clipText(known.turnBlocked)
              : null,
            issues,
          }
        )
      })
  )
}

/* -------------------------------------------------------------------------- */
/* uninstall_module                                                           */
/* -------------------------------------------------------------------------- */

const uninstallOutput = z.object({
  storyId: z.string(),
  moduleId: z.string(),
  removed: z.boolean(),
})

export const registerUninstallModule: RegisterTool = (server) => {
  server.registerTool(
    "uninstall_module",
    {
      title: "Uninstall a module",
      description:
        "Remove a module from a story. Refused while a turn runs or an enabled module depends on it. Its committed state stays in passage history but no turn reads it. Disable instead to keep it.",
      inputSchema: z.object({ storyId, moduleId: moduleIdArg }),
      outputSchema: uninstallOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) =>
      runTool("uninstall_module", async () => {
        unwrap(await uninstallModule(args, NO_ORIGIN))
        return structured(`uninstalled ${args.moduleId}`, {
          storyId: args.storyId,
          moduleId: args.moduleId,
          removed: true,
        })
      })
  )
}
