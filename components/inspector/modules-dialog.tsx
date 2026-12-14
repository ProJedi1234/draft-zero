"use client"

import * as React from "react"
import { ChevronLeft } from "lucide-react"
import { toast } from "sonner"

import { AddModule } from "@/components/inspector/modules/add-module"
import {
  applyManifest,
  parseManifestText,
  uninstall,
} from "@/components/inspector/modules/api"
import { ModuleList } from "@/components/inspector/modules/module-list"
import {
  ModuleReviewBody,
  reviewAllows,
  reviewSubtitle,
  reviewTitle,
  useModuleReview,
  type ReviewedChange,
} from "@/components/inspector/modules/module-review"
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
import { Textarea } from "@/components/ui/textarea"
import { useStoryEngine } from "@/hooks/use-story-engine"
import { storyChanges } from "@/lib/sync/story-changes"

const SCRIPTS_NOTE = {
  quickjs: null,
  off: "This server runs no module scripts, so script tools and hooks are skipped. Set STORY_MODULE_SCRIPTS=quickjs to run them.",
  unavailable:
    "The script sandbox failed to start, so script tools and hooks are skipped.",
} as const

const INTRO =
  "Modules give the story agent tools and state, such as a purse or a bond with each character."

const BACK_LABEL = {
  list: "Modules",
  add: "Add module",
  review: "Review",
  edit: "Edit JSON",
} as const

type View =
  | { kind: "list" }
  | { kind: "add" }
  | { kind: "review"; change: ReviewedChange; back: View }
  | { kind: "edit"; moduleId: string | null; text: string; back: View }

/**
 * The story's modules: the installed list, adding one, editing its JSON, and
 * the review every install, update and uninstall passes through.
 */
export function ModulesDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { engine } = useStoryEngine()
  const empty =
    engine !== null && engine.modules.length === 0 && engine.issues.length === 0
  const home: View = empty ? { kind: "add" } : { kind: "list" }
  const [view, setView] = React.useState<View | null>(null)
  // Each opening starts from the list, or from Add when nothing is installed.
  const current = view ?? home

  function changeOpen(next: boolean) {
    if (!next) setView(null)
    onOpenChange(next)
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent sheet className="sm:max-w-lg">
        <ModulesView
          view={current}
          empty={empty}
          go={setView}
          home={() => setView(null)}
        />
      </DialogContent>
    </Dialog>
  )
}

function ModulesView({
  view,
  empty,
  go,
  home,
}: {
  view: View
  empty: boolean
  go: (view: View) => void
  home: () => void
}) {
  switch (view.kind) {
    case "list":
      return <ListView go={go} />
    case "add":
      return <AddView first={empty} go={go} home={home} />
    case "review":
      return <ReviewView view={view} go={go} home={home} />
    case "edit":
      return <EditView view={view} go={go} />
  }
}

function BackLink({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="-mt-1 flex w-fit items-center gap-0.5 text-xs text-muted-foreground hover:text-foreground"
    >
      <ChevronLeft className="size-3" />
      {label}
    </button>
  )
}

function ListView({ go }: { go: (view: View) => void }) {
  const { engine, error, storyId } = useStoryEngine()
  const modules = engine?.modules ?? []
  const scriptsNote = engine ? SCRIPTS_NOTE[engine.scripts] : null
  const list: View = { kind: "list" }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Modules</DialogTitle>
        <DialogDescription>{INTRO}</DialogDescription>
      </DialogHeader>
      <DialogBody className="sm:max-h-[60svh]">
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
            <p className="border-l-2 border-warning bg-warning/5 px-3 py-2.5 text-xs">
              {scriptsNote}
            </p>
          )}
          {modules.length === 0 ? (
            <p className="border border-dashed p-4 text-sm text-muted-foreground">
              No modules installed.
            </p>
          ) : (
            <ModuleList
              modules={modules}
              values={engine?.values ?? []}
              actions={{
                edit: (moduleId, text) =>
                  go({ kind: "edit", moduleId, text, back: list }),
                review: (manifest, source, replaces) =>
                  go({
                    kind: "review",
                    change: { manifest, source, replaces },
                    back: list,
                  }),
                uninstall: (moduleId) =>
                  go({
                    kind: "review",
                    change: { uninstall: moduleId },
                    back: list,
                  }),
              }}
            />
          )}
          {engine?.issues.map((issue) => (
            <p key={issue} className="text-xs text-warning">
              {issue}
            </p>
          ))}
        </div>
      </DialogBody>
      <DialogFooter className="sm:justify-between">
        <Button variant="outline" onClick={() => go({ kind: "add" })}>
          Add module
        </Button>
        <DialogClose render={<Button variant="outline">Close</Button>} />
      </DialogFooter>
    </>
  )
}

function AddView({
  first,
  go,
  home,
}: {
  first: boolean
  go: (view: View) => void
  home: () => void
}) {
  const { engine } = useStoryEngine()
  const installed = new Map(
    (engine?.modules ?? []).map((m) => [m.moduleId, m.version])
  )
  const add: View = { kind: "add" }
  return (
    <>
      <DialogHeader>
        {!first && <BackLink label="Modules" onClick={home} />}
        <DialogTitle>{first ? "Modules" : "Add module"}</DialogTitle>
        {first && (
          <DialogDescription>
            {INTRO} Start from an example or bring your own.
          </DialogDescription>
        )}
      </DialogHeader>
      <DialogBody className="sm:max-h-[60svh]">
        <AddModule
          installed={installed}
          review={(manifest, source) =>
            go({ kind: "review", change: { manifest, source }, back: add })
          }
        />
      </DialogBody>
      <DialogFooter>
        <DialogClose render={<Button variant="outline">Close</Button>} />
      </DialogFooter>
    </>
  )
}

function ReviewView({
  view,
  go,
  home,
}: {
  view: Extract<View, { kind: "review" }>
  go: (view: View) => void
  home: () => void
}) {
  const { engine, storyId, setModuleEnabled } = useStoryEngine()
  const { change } = view
  const { review, error, retry } = useModuleReview(storyId, change)
  const [pending, startTransition] = React.useTransition()
  const allowed = reviewAllows(review, change)
  const installed = engine?.modules.find((m) => m.moduleId === review?.moduleId)
  const subtitle = reviewSubtitle(review, change)

  function apply() {
    if (!review) return
    startTransition(async () => {
      const result =
        "uninstall" in change
          ? await uninstall(storyId, change.uninstall)
          : await applyManifest(
              storyId,
              change.manifest,
              review.action === "update" ? review.moduleId : null
            )
      if (!result.ok) {
        toast.error(result.error)
        retry()
        return
      }
      toast.success(`${PAST_TOAST[review.action]} ${review.name}.`)
      home()
    })
  }

  function disableInstead() {
    if (!review?.moduleId) return
    const moduleId = review.moduleId
    startTransition(async () => {
      const result = await setModuleEnabled(moduleId, false)
      if (!result.ok) toast.error(result.error)
      else {
        toast.success(`Turned off ${review.name}.`)
        home()
      }
    })
  }

  const manifestText =
    "manifest" in change ? JSON.stringify(change.manifest, null, 2) : null
  const verb = review
    ? { install: "Install", update: "Update", uninstall: "Uninstall" }[
        review.action
      ]
    : "Apply"

  return (
    <>
      <DialogHeader>
        <BackLink
          label={BACK_LABEL[view.back.kind]}
          onClick={() => go(view.back)}
        />
        <DialogTitle>{reviewTitle(review, change)}</DialogTitle>
        {subtitle && <DialogDescription>{subtitle}</DialogDescription>}
      </DialogHeader>
      <DialogBody className="sm:max-h-[60svh]">
        <ModuleReviewBody
          storyId={storyId}
          change={change}
          review={review}
          error={error}
          retry={retry}
        />
      </DialogBody>
      <DialogFooter>
        {manifestText !== null && review && (
          <Button
            variant={allowed ? "ghost" : "outline"}
            className="sm:mr-auto"
            onClick={() =>
              go({
                kind: "edit",
                moduleId:
                  ("replaces" in change ? change.replaces : undefined) ??
                  (review.action === "update" ? review.moduleId : null),
                text: manifestText,
                back: view,
              })
            }
          >
            {allowed ? "View JSON" : "Edit JSON"}
          </Button>
        )}
        <Button variant="outline" onClick={() => go(view.back)}>
          Cancel
        </Button>
        {review?.action === "uninstall" && installed?.enabled && (
          <Button variant="outline" disabled={pending} onClick={disableInstead}>
            Disable instead
          </Button>
        )}
        <Button
          variant={review?.action === "uninstall" ? "destructive" : "default"}
          disabled={!allowed || pending}
          onClick={apply}
        >
          {pending ? "Saving…" : verb}
        </Button>
      </DialogFooter>
    </>
  )
}

const PAST_TOAST = {
  install: "Installed",
  update: "Updated",
  uninstall: "Uninstalled",
}

function EditView({
  view,
  go,
}: {
  view: Extract<View, { kind: "edit" }>
  go: (view: View) => void
}) {
  const [text, setText] = React.useState(view.text)
  const [error, setError] = React.useState<string | null>(null)

  function review() {
    const parsed = parseManifestText(text)
    if (!parsed.ok) {
      setError(parsed.error)
      return
    }
    go({
      kind: "review",
      change: {
        manifest: parsed.data,
        source: "edited",
        replaces: view.moduleId ?? undefined,
      },
      back: { ...view, text },
    })
  }

  return (
    <>
      <DialogHeader>
        <BackLink
          label={BACK_LABEL[view.back.kind]}
          onClick={() => go(view.back)}
        />
        <DialogTitle>
          {view.moduleId ? `Edit ${view.moduleId}` : "Edit manifest"}
        </DialogTitle>
        <DialogDescription>
          The whole manifest as JSON. Nothing changes until you review and apply
          it.
        </DialogDescription>
      </DialogHeader>
      <Textarea
        aria-label="Module manifest"
        value={text}
        onChange={(event) => {
          setText(event.target.value)
          setError(null)
        }}
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        wrap="off"
        className="[field-sizing:fixed] h-[50svh] min-h-0 border px-3 py-2 font-mono text-xs md:text-xs"
      />
      {error && (
        <p role="alert" className="-mt-3 text-xs text-destructive">
          {error}
        </p>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={() => go(view.back)}>
          Cancel
        </Button>
        <Button onClick={review}>Review</Button>
      </DialogFooter>
    </>
  )
}
