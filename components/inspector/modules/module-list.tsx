"use client"

import * as React from "react"
import { ChevronRight, MoreHorizontal } from "lucide-react"
import { toast } from "sonner"

import {
  downloadManifest,
  fetchManifest,
  parseManifestText,
} from "@/components/inspector/modules/api"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Switch } from "@/components/ui/switch"
import { useStoryEngine } from "@/hooks/use-story-engine"
import type { EngineModule, EngineValue } from "@/lib/services/engine.schema"
import { formatValue, humanizeKey } from "@/lib/story/turn-effects"
import { cn } from "@/lib/utils"

export interface ModuleListActions {
  edit: (moduleId: string, text: string) => void
  review: (manifest: unknown, source: string, replaces?: string) => void
  uninstall: (moduleId: string) => void
}

/** The installed modules, each expandable to what it owns and holds. */
export function ModuleList({
  modules,
  values,
  actions,
}: {
  modules: EngineModule[]
  values: EngineValue[]
  actions: ModuleListActions
}) {
  return (
    <ul className="divide-y border">
      {modules.map((module) => (
        <ModuleRow
          key={module.moduleId}
          module={module}
          values={values.filter((v) => v.moduleId === module.moduleId)}
          actions={actions}
        />
      ))}
    </ul>
  )
}

function ModuleRow({
  module,
  values,
  actions,
}: {
  module: EngineModule
  values: EngineValue[]
  actions: ModuleListActions
}) {
  const uid = React.useId()
  const { storyId, setModuleEnabled } = useStoryEngine()
  const [open, setOpen] = React.useState(false)
  const [pending, startTransition] = React.useTransition()
  // Shown while the write is in flight, so the switch moves on the click.
  const [wanted, setWanted] = React.useState<boolean | null>(null)
  const fileRef = React.useRef<HTMLInputElement>(null)

  function toggle(next: boolean) {
    setWanted(next)
    startTransition(async () => {
      const result = await setModuleEnabled(module.moduleId, next)
      if (!result.ok) toast.error(result.error)
      setWanted(null)
    })
  }

  async function withManifest(then: (manifest: unknown) => void) {
    const result = await fetchManifest(storyId, module.moduleId)
    if (result.ok) then(result.data.manifest)
    else toast.error(result.error)
  }

  async function replaceFrom(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (!file) return
    const parsed = parseManifestText(await file.text())
    if (parsed.ok) actions.review(parsed.data, file.name, module.moduleId)
    else toast.error(parsed.error)
  }

  const runs = module.tools.filter((t) => t.status === "runs")
  const skippedTools = module.tools.filter((t) => t.status === "skipped")
  const skippedHooks = module.hooks.filter((h) => h.status === "skipped")

  return (
    <li className="flex flex-col gap-1.5 p-3">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 items-center gap-1.5 text-left text-sm font-medium"
        >
          <ChevronRight
            aria-hidden
            className={cn(
              "size-3 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-90"
            )}
          />
          <span className="truncate">{module.name}</span>
          <span className="font-normal text-muted-foreground">
            {module.version}
          </span>
        </button>
        <div className="flex shrink-0 items-center gap-1">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`${module.name} actions`}
                />
              }
            >
              <MoreHorizontal />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuItem
                onClick={() =>
                  withManifest((manifest) =>
                    actions.edit(
                      module.moduleId,
                      JSON.stringify(manifest, null, 2)
                    )
                  )
                }
              >
                Edit JSON
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => fileRef.current?.click()}>
                Replace from file
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() =>
                  withManifest((manifest) =>
                    downloadManifest(module.moduleId, manifest)
                  )
                }
              >
                Download
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onClick={() => actions.uninstall(module.moduleId)}
              >
                Uninstall
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Switch
            id={uid}
            aria-label={`Run ${module.name}`}
            checked={wanted ?? module.enabled}
            onCheckedChange={toggle}
            disabled={pending}
          />
        </div>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={replaceFrom}
        />
      </div>
      {module.enabled && !module.bound && (
        <p className="text-xs text-warning">Not running in turns.</p>
      )}
      {!open && module.skipped > 0 && (
        <p className="text-xs text-muted-foreground">
          {module.skipped === 1
            ? "1 script tool or hook skipped."
            : `${module.skipped} script tools and hooks skipped.`}
        </p>
      )}
      {module.issues.map((issue) => (
        <p key={issue} className="text-xs text-warning">
          {issue}
        </p>
      ))}
      {open && (
        <div className="mt-1.5 flex flex-col gap-3">
          {module.description && (
            <p className="text-xs whitespace-pre-line text-muted-foreground">
              {module.description}
            </p>
          )}
          <HeldValues values={values} />
          <div className="flex flex-col gap-1 text-xs">
            <PartLine label="Runs here">
              {runs.length > 0 ? (
                <span className="font-mono">
                  {runs.map((t) => t.name).join(" ")}
                </span>
              ) : (
                <span className="text-muted-foreground">No tools</span>
              )}
            </PartLine>
            {(skippedTools.length > 0 || skippedHooks.length > 0) && (
              <PartLine label="Skipped" warn>
                {skippedTools.length > 0 && (
                  <span className="font-mono">
                    {skippedTools.map((t) => t.name).join(" ")}
                  </span>
                )}
                {skippedHooks.length > 0 &&
                  `${skippedTools.length > 0 ? " and " : ""}${
                    skippedHooks.length === 1
                      ? "1 hook"
                      : `${skippedHooks.length} hooks`
                  }`}
                . Scripts don&apos;t run on this server.
              </PartLine>
            )}
          </div>
          {module.permissions.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {module.permissions.map((permission) => (
                <span
                  key={permission}
                  className="border px-1.5 py-0.5 text-[0.625rem] font-semibold tracking-widest text-muted-foreground uppercase"
                >
                  {permission}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </li>
  )
}

function PartLine({
  label,
  warn = false,
  children,
}: {
  label: string
  warn?: boolean
  children: React.ReactNode
}) {
  return (
    <p className={cn(warn && "text-warning")}>
      <span
        className={cn(
          "mr-2 text-[0.6875rem] font-semibold tracking-wide uppercase",
          !warn && "text-muted-foreground"
        )}
      >
        {label}
      </span>
      {children}
    </p>
  )
}

/** Story values by key, and entity values as how many characters hold one. */
function HeldValues({ values }: { values: EngineValue[] }) {
  const rows = heldRows(values)
  if (rows.length === 0) return null
  return (
    <dl className="flex flex-col gap-1 text-sm">
      {rows.map((row) => (
        <div
          key={row.label}
          className="flex items-baseline justify-between gap-4"
        >
          <dt className="shrink-0 text-muted-foreground">{row.label}</dt>
          <dd className="min-w-0 text-right wrap-break-word tabular-nums">
            {row.text}
          </dd>
        </div>
      ))}
    </dl>
  )
}

export function heldRows(
  values: readonly {
    scope: string
    key: string
    value?: unknown
    preview?: string
  }[]
): { label: string; text: string }[] {
  const rows: { label: string; text: string }[] = []
  const entities = new Map<string, number>()
  for (const value of values) {
    if (value.scope === "entity") {
      entities.set(value.key, (entities.get(value.key) ?? 0) + 1)
      continue
    }
    rows.push({
      label: humanizeKey(value.key),
      text:
        value.preview !== undefined
          ? "Too large to show"
          : summarize(value.value),
    })
  }
  for (const [key, count] of entities)
    rows.push({
      label: humanizeKey(key),
      text: count === 1 ? "1 character" : `${count} characters`,
    })
  return rows
}

function summarize(value: unknown): string {
  if (Array.isArray(value) && value.length > 3) return `${value.length} entries`
  return formatValue(value)
}
