"use client"

import * as React from "react"
import { ChevronDown, ChevronRight } from "lucide-react"

import { TurnIcon } from "@/components/story/turn-icon"
import type { TurnDisplay } from "@/hooks/use-turn-display"
import {
  TURNS_PER_STORY,
  turnFailed,
  turnSummary,
  type TurnProgress,
} from "@/lib/story/turn-progress"
import { cn } from "@/lib/utils"

type View = { open: boolean; technical: boolean }

// Keep a disclosure open across the live block's handoff to the saved passage.
const Views = React.createContext<{
  display: TurnDisplay
  views: Map<string, View>
  update: (id: string, view: View) => void
} | null>(null)

export function TurnViews({
  children,
  display,
}: {
  children: React.ReactNode
  display: TurnDisplay
}) {
  const [views, setViews] = React.useState(new Map<string, View>())
  const [previousDisplay, setPreviousDisplay] = React.useState(display)
  if (previousDisplay !== display) {
    setPreviousDisplay(display)
    setViews(new Map())
  }
  const value = React.useMemo(
    () => ({
      display,
      views,
      update: (id: string, view: View) =>
        setViews((previous) => {
          const next = new Map(previous)
          next.delete(id)
          next.set(id, view)
          if (next.size > TURNS_PER_STORY)
            next.delete(next.keys().next().value!)
          return next
        }),
    }),
    [views, display]
  )
  return (
    <Views.Provider value={value}>
      <div className="space-y-1">{children}</div>
    </Views.Provider>
  )
}

function duration(ms: number) {
  return ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(1) + " s"
}

export function TurnDetails({
  turn,
  effects,
}: {
  turn: TurnProgress
  effects?: string
}) {
  const { views, update, display } = React.useContext(Views)!

  const { open, technical } = views.get(turn.runId) ?? {
    open: display === "Expanded",
    technical: false,
  }
  const failed = turnFailed(turn)
  if (display === "Failures only" && !failed)
    return effects ? (
      <p className="mt-2 font-sans text-xs text-muted-foreground">{effects}</p>
    ) : null
  const steps = technical
    ? turn.steps
    : turn.steps.filter((step) => step.kind !== "agent" || step.failed)
  const Arrow = open ? ChevronDown : ChevronRight
  return (
    <div className="mt-2 font-sans text-xs text-muted-foreground">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => update(turn.runId, { open: !open, technical })}
        className={cn(
          "inline-flex max-w-full items-center gap-1.5 py-1 text-left wrap-anywhere hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
          failed && "text-warning"
        )}
      >
        <span>{turnSummary(turn, effects)}</span>
        <Arrow className="size-3 shrink-0" />
      </button>
      {open && (
        <div className="mt-1">
          <ol className="border-l pl-3.5 text-[0.8125rem] leading-5">
            {steps.map((step, i) => (
              <li key={i} className="flex gap-2.5 py-0.5">
                <TurnIcon step={step} />
                <div className="min-w-0 wrap-anywhere">
                  {step.result ?? step.label + "…"}
                  {technical && (
                    <div className="mt-0.5 mb-1 font-mono text-[0.6875rem] leading-4">
                      {step.name} · started at {duration(step.atMs)}
                      {step.ms !== undefined && " · took " + duration(step.ms)}
                      {step.firstTextMs !== undefined &&
                        " · first words after " + duration(step.firstTextMs)}
                    </div>
                  )}
                </div>
              </li>
            ))}
            {!steps.length && (
              <li>
                {turn.status
                  ? "The turn ended before the agent started."
                  : "Preparing the turn…"}
              </li>
            )}
          </ol>
          {turn.status &&
            !turn.entryId &&
            turn.steps.some(
              (step) => step.kind === "tool" || step.kind === "hook"
            ) && <p className="mt-2 ml-10">No module changes were saved.</p>}
          <button
            type="button"
            aria-pressed={technical}
            className="mt-1 ml-10 py-1 underline decoration-border underline-offset-4 hover:text-foreground"
            onClick={() => update(turn.runId, { open, technical: !technical })}
          >
            {technical ? "Hide" : "Show"} names and timing
          </button>
        </div>
      )}
    </div>
  )
}
