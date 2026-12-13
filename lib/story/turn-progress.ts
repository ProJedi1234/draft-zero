import { z } from "zod"

export const turnStep = z.object({
  kind: z.enum(["context", "agent", "tool", "hook", "narration", "issue"]),
  name: z.string(),
  label: z.string(),
  atMs: z.number(),
  ms: z.number().optional(),
  firstTextMs: z.number().optional(),
  result: z.string().optional(),
  failed: z.boolean().optional(),
})

export const turnProgress = z.object({
  runId: z.string(),
  userEntryId: z.string().nullable(),
  steps: z.array(turnStep),
  status: z.enum(["ok", "aborted", "error"]).optional(),
  entryId: z.string().nullable().optional(),
})

export type TurnStep = z.infer<typeof turnStep>
export type TurnProgress = z.infer<typeof turnProgress>

export function turnSummary(turn: TurnProgress, effects?: string) {
  const failure = turn.steps.findLast((step) => step.failed)
  const running = turn.steps.findLast((step) => step.ms === undefined)
  if (!turn.status) {
    const current =
      (running?.kind === "context"
        ? "Reading story context"
        : running?.label) ??
      (turn.steps.length ? "Finishing the turn" : "Preparing the turn")
    return current + "…" + (failure ? " · " + failure.result : "")
  }
  const ending =
    turn.status === "aborted"
      ? "Turn stopped."
      : turn.status === "error"
        ? turn.entryId
          ? "Turn interrupted."
          : "No passage was saved."
        : ""
  return (
    [effects, [failure?.result, ending].filter(Boolean).join(" ")]
      .filter(Boolean)
      .join(" · ") || "Turn details"
  )
}
