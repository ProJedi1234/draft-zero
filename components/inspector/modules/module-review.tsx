"use client"

import * as React from "react"
import { ChevronRight } from "lucide-react"

import { reviewChange, type TryCall } from "@/components/inspector/modules/api"
import { heldRows } from "@/components/inspector/modules/module-list"
import { Button } from "@/components/ui/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import type {
  ManifestChangeRow,
  ModuleReview as Review,
  ModuleTest,
} from "@/lib/services/modules.schema"
import { formatValue } from "@/lib/story/turn-effects"
import { cn } from "@/lib/utils"

/** `replaces` names the module the user chose to edit or replace. */
export type ReviewedChange =
  | { manifest: unknown; source: string; replaces?: string }
  | { uninstall: string }

/** Loads the server's review of a change, and re-runs it with tried calls. */
export function useModuleReview(storyId: string, change: ReviewedChange) {
  const [review, setReview] = React.useState<Review | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    let live = true
    void reviewChange(
      storyId,
      "uninstall" in change
        ? { uninstall: change.uninstall }
        : { manifest: change.manifest }
    ).then((result) => {
      if (!live) return
      if (result.ok) {
        setReview(result.data.review)
        setError(null)
      } else setError(result.error)
    })
    return () => {
      live = false
    }
  }, [storyId, change, attempt])

  return { review, error, retry: () => setAttempt((n) => n + 1) }
}

const VERB = { install: "Install", update: "Update", uninstall: "Uninstall" }

export function reviewTitle(review: Review | null, change: ReviewedChange) {
  if (!review)
    return "uninstall" in change ? "Uninstall module" : "Review module"
  return `${VERB[review.action]} ${review.name}`
}

export function reviewSubtitle(review: Review | null, change: ReviewedChange) {
  if (!review) return null
  const version =
    review.fromVersion && review.version
      ? `${review.fromVersion} → ${review.version}`
      : (review.version ?? review.fromVersion)
  const source = "source" in change ? change.source : null
  return [version, source].filter(Boolean).join(" · ")
}

/** Whether the review lets the change through. */
export function reviewAllows(
  review: Review | null,
  change: ReviewedChange
): boolean {
  if (!review || review.problems.length > 0 || review.refused) return false
  if (wrongTarget(review, change)) return false
  return (
    review.action !== "update" ||
    review.changes.length > 0 ||
    review.version !== review.fromVersion
  )
}

function wrongTarget(review: Review, change: ReviewedChange): string | null {
  if (!("replaces" in change) || !change.replaces) return null
  return review.moduleId === change.replaces
    ? null
    : `This manifest is for ${review.moduleId ?? "another module"}, not ${change.replaces}.`
}

/** The body of the review: what changes, what blocks it, and a test turn. */
export function ModuleReviewBody({
  storyId,
  change,
  review,
  error,
  retry,
}: {
  storyId: string
  change: ReviewedChange
  review: Review | null
  error: string | null
  retry: () => void
}) {
  if (error)
    return (
      <div className="flex items-center justify-between gap-4">
        <p role="alert" className="text-xs text-muted-foreground">
          {error}
        </p>
        <Button variant="outline" size="xs" onClick={retry}>
          Retry
        </Button>
      </div>
    )
  if (!review) return <p className="text-sm text-muted-foreground">Checking…</p>

  const target = wrongTarget(review, change)
  const blocked = [
    ...(target ? [{ text: target, path: null }] : []),
    ...(review.refused ? [{ text: review.refused, path: null }] : []),
    ...review.problems.map(splitProblem),
  ]
  return (
    <div className="flex flex-col gap-5">
      {blocked.length > 0 && (
        <div
          role="alert"
          className="flex flex-col gap-1.5 border-l-2 border-destructive bg-destructive/5 px-3 py-2.5 text-xs"
        >
          <p className="text-sm font-medium">
            This can&apos;t be {PAST[review.action]}.
          </p>
          {blocked.map((problem, i) => (
            <p key={i}>
              {problem.path && (
                <span className="mr-1.5 font-mono">{problem.path}</span>
              )}
              <span className={cn(problem.path && "text-muted-foreground")}>
                {problem.text}
              </span>
            </p>
          ))}
        </div>
      )}

      {review.action === "uninstall" ? (
        <UninstallChanges review={review} />
      ) : review.problems.length > 0 ? null : (
        <ManifestChanges review={review} />
      )}

      {review.test && "manifest" in change && (
        <TestTurn
          storyId={storyId}
          manifest={change.manifest}
          test={review.test}
          scripts={review.scripts}
        />
      )}
    </div>
  )
}

const PAST = {
  install: "installed",
  update: "updated",
  uninstall: "uninstalled",
}

function splitProblem(problem: string): { path: string | null; text: string } {
  const match = /^([\w.[\]-]+): (.+)$/.exec(problem)
  return match
    ? { path: match[1]!, text: match[2]! }
    : { path: null, text: problem }
}

const PART: Record<ManifestChangeRow["part"], string> = {
  details: "",
  permission: "Permissions",
  dependency: "Needs",
  state: "State",
  tool: "Tool",
  hook: "Hook",
  skill: "Skill",
  file: "File",
  script: "Script",
}
const SIGN = { add: "+", remove: "−", change: "~" }

function ManifestChanges({ review }: { review: Review }) {
  const install = review.action === "install"
  if (!install && review.changes.length === 0)
    return (
      <p className="text-sm text-muted-foreground">
        Nothing changes. This is the manifest already installed.
      </p>
    )
  const rows = install
    ? groupedRows(review.changes, review.scripts)
    : changeRows(review.changes)
  const touched = new Set(review.changes.map((c) => c.part))
  const untouched = (["permission", "state", "tool", "hook", "skill"] as const)
    .filter((part) => !touched.has(part))
    .map((part) => PART[part].toLowerCase())

  return (
    <section className="flex flex-col gap-2">
      <Label>{install ? "What it adds" : "What changes"}</Label>
      <ul className="divide-y border text-xs">
        {rows.map((row, i) => (
          <ChangeRow key={i} row={row} scripts={review.scripts} />
        ))}
      </ul>
      {!install && untouched.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {sentence(untouched)} unchanged.
        </p>
      )}
    </section>
  )
}

type Row = ManifestChangeRow & { label?: string }

/** One row per change, with permissions joined per direction. */
function changeRows(changes: readonly ManifestChangeRow[]): Row[] {
  const rows: Row[] = []
  for (const op of ["remove", "add"] as const) {
    const names = changes
      .filter((c) => c.part === "permission" && c.op === op)
      .map((c) => c.name)
    if (names.length > 0)
      rows.push({ op, part: "permission", name: names.join(", ") })
  }
  rows.push(...changes.filter((c) => c.part !== "permission"))
  return rows
}

const PLURAL: Record<ManifestChangeRow["part"], string> = {
  details: "",
  permission: "Permissions",
  dependency: "Needs",
  state: "State",
  tool: "Tools",
  hook: "Hooks",
  skill: "Skills",
  file: "Files",
  script: "Scripts",
}

/** An install adds everything, so it reads as one row per kind of part. */
function groupedRows(
  changes: readonly ManifestChangeRow[],
  scripts: Review["scripts"]
): Row[] {
  const parts = [...new Set(changes.map((c) => c.part))]
  return parts.map((part) => {
    const items = changes.filter((c) => c.part === part)
    const skipped =
      scripts === "quickjs" ? 0 : items.filter((c) => c.script).length
    return {
      op: "add",
      part,
      label: PLURAL[part],
      name: items.map((c) => c.name).join(part === "skill" ? ", " : " "),
      ...(skipped > 0
        ? {
            note:
              skipped === items.length
                ? "skipped here"
                : `${skipped} skipped here`,
            warn: true,
          }
        : {}),
    }
  })
}

function ChangeRow({ row, scripts }: { row: Row; scripts: Review["scripts"] }) {
  const skipped = row.script && row.op !== "remove" && scripts !== "quickjs"
  const mono = row.part !== "details" && row.part !== "skill"
  return (
    <li className="flex flex-col gap-0.5 px-3 py-2">
      <div className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 wrap-break-word">
          <span
            className={cn(
              "mr-1.5",
              row.op === "add" && "text-foreground",
              row.op === "remove" && "text-destructive",
              row.op === "change" && "text-muted-foreground"
            )}
          >
            {SIGN[row.op]}
          </span>
          {(row.label ?? PART[row.part]) && (
            <span className="mr-1.5">{row.label ?? PART[row.part]}</span>
          )}
          <span className={cn(mono && "font-mono")}>{row.name}</span>
        </span>
        {skipped ? (
          <span className="shrink-0 text-warning">script · skipped here</span>
        ) : (
          row.note &&
          row.part !== "state" && (
            <span
              className={cn(
                "shrink-0",
                row.warn ? "text-warning" : "text-muted-foreground"
              )}
            >
              {row.note}
            </span>
          )
        )}
      </div>
      {row.part === "state" && row.note && (
        <span className={row.warn ? "text-warning" : "text-muted-foreground"}>
          {row.note}
        </span>
      )}
    </li>
  )
}

function UninstallChanges({ review }: { review: Review }) {
  const { tools, hooks } = review.counts
  const parts = [
    tools > 0 && (tools === 1 ? "1 tool" : `${tools} tools`),
    hooks > 0 && (hooks === 1 ? "1 hook" : `${hooks} hooks`),
  ].filter((part): part is string => Boolean(part))
  const held = heldRows(review.values)
  return (
    <section className="flex flex-col gap-2">
      <Label>What changes</Label>
      <ul className="divide-y border text-xs">
        {parts.length > 0 && (
          <li className="px-3 py-2">
            <span className="mr-1.5 text-destructive">−</span>
            {sentence(parts)} leave the next turn
          </li>
        )}
        {held.length > 0 && (
          <li className="flex flex-col gap-1 px-3 py-2">
            <span>
              <span className="mr-1.5 text-destructive">−</span>Stops being read
            </span>
            <dl className="flex flex-col gap-0.5">
              {held.map((row) => (
                <div
                  key={row.label}
                  className="flex items-baseline justify-between gap-4"
                >
                  <dt className="text-muted-foreground">{row.label}</dt>
                  <dd className="text-right tabular-nums">{row.text}</dd>
                </div>
              ))}
            </dl>
          </li>
        )}
        {review.listeners.map((listener) => (
          <li key={listener.moduleId} className="px-3 py-2">
            <span className="mr-1.5 text-warning">!</span>
            {listener.name} listens for{" "}
            {listener.topics.map((topic, i) => (
              <React.Fragment key={topic}>
                {i > 0 && (i === listener.topics.length - 1 ? " and " : ", ")}
                <span className="font-mono">{topic}</span>
              </React.Fragment>
            ))}
            . Those hooks stop firing.
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">
        Values stay with the passages that wrote them, so undo and takes still
        show them. Reinstall {review.moduleId} and turns read them again.
      </p>
    </section>
  )
}

function TestTurn({
  storyId,
  manifest,
  test,
  scripts,
}: {
  storyId: string
  manifest: unknown
  test: ModuleTest
  scripts: Review["scripts"]
}) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-4">
        <Label>Test turn</Label>
        <span
          className={cn(
            "border px-1.5 py-0.5 text-[0.625rem] font-semibold tracking-widest uppercase",
            test.ready
              ? "text-foreground"
              : "border-destructive/40 text-destructive"
          )}
        >
          {test.ready ? "Ready" : "Blocked"}
        </span>
      </div>
      <p className="text-xs">
        {test.bound.length > 0
          ? `Binds ${sentence(test.bound)}.`
          : "Binds no modules."}{" "}
        {test.skipped > 0 && (
          <span className="text-warning">
            {test.skipped === 1
              ? "1 script tool or hook skipped"
              : `${test.skipped} script tools and hooks skipped`}
            ; scripts are off on this server.
          </span>
        )}
      </p>
      {test.blocked && (
        <p className="text-xs text-destructive">{test.blocked}</p>
      )}
      {test.issues.map((issue) => (
        <p key={issue} className="text-xs text-warning">
          {issue}
        </p>
      ))}
      <p className="text-xs text-muted-foreground">
        No model called, nothing written.
      </p>
      {test.tools.length > 0 && (
        <TryCalls
          storyId={storyId}
          manifest={manifest}
          tools={test.tools}
          scripts={scripts}
        />
      )}
    </section>
  )
}

/** One tool call and an optional passage, run through the review's dry run. */
function TryCalls({
  storyId,
  manifest,
  tools,
  scripts,
}: {
  storyId: string
  manifest: unknown
  tools: ModuleTest["tools"]
  scripts: Review["scripts"]
}) {
  const uid = React.useId()
  const [tool, setTool] = React.useState(tools[0]!.name)
  const stages = tools.find((t) => t.name === tool)?.stages ?? ["input"]
  const [stage, setStage] = React.useState<TryCall["stage"]>(stages[0]!)
  const [args, setArgs] = React.useState("{}")
  const [passage, setPassage] = React.useState("")
  const [runScripts, setRunScripts] = React.useState(false)
  const [result, setResult] = React.useState<ModuleTest | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [pending, startTransition] = React.useTransition()

  function run() {
    let parsed: unknown
    try {
      parsed = JSON.parse(args.trim() === "" ? "{}" : args)
    } catch {
      setError("The arguments aren't valid JSON.")
      return
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      setError("The arguments are one JSON object.")
      return
    }
    setError(null)
    startTransition(async () => {
      const response = await reviewChange(storyId, {
        manifest,
        calls: [
          {
            tool,
            stage: stages.includes(stage) ? stage : stages[0]!,
            args: parsed as Record<string, unknown>,
          },
        ],
        ...(passage.trim() ? { passage } : {}),
        runScripts,
      })
      if (!response.ok) setError(response.error)
      else if (response.data.review.test) setResult(response.data.review.test)
      else setError("The manifest no longer validates.")
    })
  }

  return (
    <Collapsible>
      <CollapsibleTrigger
        render={
          <Button
            variant="ghost"
            size="xs"
            className="group/try -ml-3 self-start text-muted-foreground"
          />
        }
      >
        <ChevronRight className="transition-transform group-aria-expanded/try:rotate-90" />
        Try a call
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 flex flex-col gap-3">
        <div className="flex gap-2">
          <select
            aria-label="Tool"
            value={tool}
            onChange={(event) => {
              setTool(event.target.value)
              setResult(null)
            }}
            className="h-8 min-w-0 flex-1 border bg-transparent px-2 font-mono text-xs"
          >
            {tools.map((t) => (
              <option key={t.name} value={t.name}>
                {t.name}
              </option>
            ))}
          </select>
          <select
            aria-label="Stage"
            value={stages.includes(stage) ? stage : stages[0]}
            onChange={(event) =>
              setStage(event.target.value as TryCall["stage"])
            }
            className="h-8 w-24 border bg-transparent px-2 text-xs"
          >
            {stages.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>
        <Textarea
          aria-label="Arguments"
          value={args}
          onChange={(event) => setArgs(event.target.value)}
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          className="min-h-0 border px-2 py-1.5 font-mono text-xs md:text-xs"
        />
        <Textarea
          aria-label="Passage"
          value={passage}
          onChange={(event) => setPassage(event.target.value)}
          placeholder="A passage to narrate, optional"
          className="min-h-0 border px-2 py-1.5 text-xs md:text-xs"
        />
        <div className="flex items-center justify-between gap-3">
          <label
            htmlFor={`${uid}-scripts`}
            className={cn(
              "flex items-center gap-2 text-xs",
              scripts !== "quickjs" && "text-muted-foreground"
            )}
          >
            <input
              id={`${uid}-scripts`}
              type="checkbox"
              checked={runScripts}
              disabled={scripts !== "quickjs"}
              onChange={(event) => setRunScripts(event.target.checked)}
            />
            {scripts === "quickjs"
              ? "Run scripts"
              : "Run scripts. This server runs no module scripts."}
          </label>
          <Button variant="outline" size="xs" disabled={pending} onClick={run}>
            {pending ? "Running…" : "Run"}
          </Button>
        </div>
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        {result && <TryResult test={result} />}
      </CollapsibleContent>
    </Collapsible>
  )
}

function TryResult({ test }: { test: ModuleTest }) {
  return (
    <div className="flex flex-col gap-2">
      <ul className="divide-y border text-xs">
        {test.steps.map((step, i) => (
          <li key={i} className="flex flex-col gap-0.5 px-3 py-1.5">
            <div className="flex items-baseline justify-between gap-3">
              <span>
                <span
                  className={cn(
                    "mr-1.5",
                    step.ok ? "text-foreground" : "text-warning"
                  )}
                >
                  {step.ok ? "✓" : "–"}
                </span>
                <span className="font-mono">{step.step}</span>
              </span>
              {step.stage && (
                <span className="text-muted-foreground">{step.stage}</span>
              )}
            </div>
            {(step.error ?? step.result) && (
              <span
                className={cn(
                  "line-clamp-3 font-mono wrap-break-word",
                  step.error ? "text-warning" : "text-muted-foreground"
                )}
              >
                {step.error ?? step.result}
              </span>
            )}
          </li>
        ))}
      </ul>
      <Label className="text-muted-foreground">
        State changes · {test.stateChanges.length}
      </Label>
      {test.stateChanges.length === 0 ? (
        <p className="text-xs text-muted-foreground">Nothing would change.</p>
      ) : (
        <dl className="flex flex-col gap-0.5 text-xs">
          {test.stateChanges.map((change, i) => (
            <div key={i} className="flex items-baseline justify-between gap-4">
              <dt className="font-mono text-muted-foreground">
                {change.moduleId}.{change.key}
              </dt>
              <dd className="text-right">
                {change.before !== undefined && (
                  <span className="text-muted-foreground line-through">
                    {formatValue(change.before)}
                  </span>
                )}{" "}
                {change.after === undefined
                  ? "cleared"
                  : formatValue(change.after)}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}

/** Joins with commas and a final "and", capitalized to open a sentence. */
function sentence(items: readonly string[]): string {
  const text =
    items.length <= 1
      ? items.join("")
      : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
  return text.charAt(0).toUpperCase() + text.slice(1)
}
