"use client"

import * as React from "react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { useStoryEngine } from "@/hooks/use-story-engine"
import { storyChanges } from "@/lib/sync/story-changes"
import type { EngineModule } from "@/lib/services/engine.schema"

const SCRIPTS_NOTE = {
  quickjs: null,
  off: "This server runs no module scripts. Set STORY_MODULE_SCRIPTS=quickjs to run them.",
  unavailable:
    "The script sandbox failed to start, so script tools and hooks are skipped.",
} as const

/**
 * The story's installed modules, each with its switch and what stops it
 * running. Installing and editing a module happens over MCP.
 */
export function ModulesDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { engine, error, storyId } = useStoryEngine()
  const modules = engine?.modules ?? []
  const scriptsNote = engine ? SCRIPTS_NOTE[engine.scripts] : null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent sheet className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Modules</DialogTitle>
          <DialogDescription>
            Modules give the story agent tools and state, such as a purse or a
            bond with each character. Install and edit them with the MCP module
            tools.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="sm:max-h-[55svh]">
          <div className="flex flex-col gap-3">
            {error && (
              <div className="flex items-center justify-between gap-4">
                <p role="alert" className="text-xs text-muted-foreground">
                  {error} Module status may be out of date.
                </p>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => storyChanges.publish(storyId)}
                >
                  Retry
                </Button>
              </div>
            )}
            {engine?.turnBlocked && (
              <p role="alert" className="text-sm text-destructive">
                Engine turns can&apos;t run. {engine.turnBlocked}
              </p>
            )}
            {scriptsNote && modules.length > 0 && (
              <p className="text-xs text-warning">{scriptsNote}</p>
            )}
            {modules.length === 0 ? (
              <p className="border border-dashed p-4 text-sm text-muted-foreground">
                No modules installed.
              </p>
            ) : (
              <ul className="divide-y border">
                {modules.map((module) => (
                  <ModuleRow key={module.moduleId} module={module} />
                ))}
              </ul>
            )}
            {engine?.issues.map((issue) => (
              <p key={issue} className="text-xs text-warning">
                {issue}
              </p>
            ))}
          </div>
        </DialogBody>
        <DialogFooter>
          <DialogClose render={<Button variant="outline">Close</Button>} />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ModuleRow({ module }: { module: EngineModule }) {
  const uid = React.useId()
  const { setModuleEnabled } = useStoryEngine()
  const [pending, startTransition] = React.useTransition()
  // Shown while the write is in flight, so the switch moves on the click.
  const [wanted, setWanted] = React.useState<boolean | null>(null)

  function toggle(next: boolean) {
    setWanted(next)
    startTransition(async () => {
      const result = await setModuleEnabled(module.moduleId, next)
      if (!result.ok) toast.error(result.error)
      setWanted(null)
    })
  }

  return (
    <li className="flex flex-col gap-1.5 p-3">
      <div className="flex items-center justify-between gap-4">
        <Label
          htmlFor={uid}
          className="min-w-0 text-sm font-medium tracking-normal normal-case"
        >
          <span className="truncate">{module.name}</span>
          <span className="font-normal text-muted-foreground">
            {module.version}
          </span>
        </Label>
        <Switch
          id={uid}
          checked={wanted ?? module.enabled}
          onCheckedChange={toggle}
          disabled={pending}
        />
      </div>
      {module.enabled && !module.bound && (
        <p className="text-xs text-warning">Not running in turns.</p>
      )}
      {module.skipped > 0 && (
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
    </li>
  )
}
