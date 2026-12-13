import type { TurnStep } from "@/lib/story/turn-progress"

const paths = {
  receipt:
    "M2 0h10v1h-10ZM2 1h1v1h-1ZM11 1h1v1h-1ZM2 2h1v1h-1ZM4 2h6v1h-6ZM11 2h1v1h-1ZM2 3h1v1h-1ZM11 3h1v1h-1ZM2 4h1v1h-1ZM4 4h4v1h-4ZM11 4h1v1h-1ZM2 5h1v1h-1ZM11 5h1v1h-1ZM2 6h1v1h-1ZM4 6h6v1h-6ZM11 6h1v1h-1ZM2 7h1v1h-1ZM11 7h1v1h-1ZM2 8h1v1h-1ZM4 8h3v1h-3ZM11 8h1v1h-1ZM2 9h1v1h-1ZM11 9h1v1h-1ZM2 10h1v1h-1ZM5 10h2v1h-2ZM9 10h1v1h-1ZM11 10h1v1h-1ZM2 11h1v1h-1ZM4 11h1v1h-1ZM7 11h2v1h-2ZM10 11h2v1h-2ZM2 12h2v1h-2Z",
  lookup:
    "M4 0h4v1h-4ZM2 1h2v1h-2ZM8 1h2v1h-2ZM1 2h1v1h-1ZM10 2h1v1h-1ZM1 3h1v1h-1ZM4 3h2v1h-2ZM10 3h1v1h-1ZM0 4h1v1h-1ZM3 4h1v1h-1ZM11 4h1v1h-1ZM0 5h1v1h-1ZM11 5h1v1h-1ZM0 6h1v1h-1ZM11 6h1v1h-1ZM0 7h1v1h-1ZM11 7h1v1h-1ZM1 8h1v1h-1ZM10 8h1v1h-1ZM2 9h2v1h-2ZM8 9h4v1h-4ZM4 10h4v1h-4ZM10 10h3v1h-3ZM11 11h3v1h-3ZM12 12h2v1h-2Z",
  book: "M1 1h4v1h-4ZM9 1h4v1h-4ZM0 2h1v1h-1ZM5 2h1v1h-1ZM8 2h1v1h-1ZM13 2h1v1h-1ZM0 3h1v1h-1ZM6 3h2v1h-2ZM13 3h1v1h-1ZM0 4h1v1h-1ZM6 4h2v1h-2ZM13 4h1v1h-1ZM0 5h1v1h-1ZM6 5h2v1h-2ZM13 5h1v1h-1ZM0 6h1v1h-1ZM6 6h2v1h-2ZM13 6h1v1h-1ZM0 7h1v1h-1ZM6 7h2v1h-2ZM13 7h1v1h-1ZM0 8h1v1h-1ZM6 8h2v1h-2ZM13 8h1v1h-1ZM0 9h1v1h-1ZM6 9h2v1h-2ZM13 9h1v1h-1ZM0 10h6v1h-6ZM8 10h6v1h-6ZM6 11h2v1h-2Z",
  coin: "M4 0h6v1h-6ZM2 1h2v1h-2ZM8 1h1v1h-1ZM10 1h2v1h-2ZM1 2h1v1h-1ZM8 2h1v1h-1ZM12 2h1v1h-1ZM1 3h1v1h-1ZM4 3h2v1h-2ZM9 3h1v1h-1ZM12 3h1v1h-1ZM0 4h1v1h-1ZM3 4h1v1h-1ZM6 4h1v1h-1ZM9 4h1v1h-1ZM13 4h1v1h-1ZM0 5h1v1h-1ZM3 5h1v1h-1ZM6 5h1v1h-1ZM9 5h1v1h-1ZM13 5h1v1h-1ZM0 6h1v1h-1ZM3 6h1v1h-1ZM6 6h1v1h-1ZM9 6h1v1h-1ZM13 6h1v1h-1ZM0 7h1v1h-1ZM3 7h1v1h-1ZM6 7h1v1h-1ZM9 7h1v1h-1ZM13 7h1v1h-1ZM0 8h1v1h-1ZM3 8h1v1h-1ZM6 8h1v1h-1ZM9 8h1v1h-1ZM13 8h1v1h-1ZM1 9h1v1h-1ZM4 9h2v1h-2ZM9 9h1v1h-1ZM12 9h1v1h-1ZM1 10h1v1h-1ZM8 10h1v1h-1ZM12 10h1v1h-1ZM2 11h2v1h-2ZM8 11h1v1h-1ZM10 11h2v1h-2ZM4 12h6v1h-6Z",
  gift: "M3 0h3v1h-3ZM8 0h3v1h-3ZM2 1h1v1h-1ZM6 1h2v1h-2ZM11 1h1v1h-1ZM2 2h1v1h-1ZM6 2h2v1h-2ZM11 2h1v1h-1ZM3 3h1v1h-1ZM6 3h2v1h-2ZM10 3h1v1h-1ZM0 4h14v1h-14ZM0 5h1v1h-1ZM6 5h2v1h-2ZM13 5h1v1h-1ZM0 6h1v1h-1ZM6 6h2v1h-2ZM13 6h1v1h-1ZM0 7h14v1h-14ZM1 8h1v1h-1ZM6 8h2v1h-2ZM12 8h1v1h-1ZM1 9h1v1h-1ZM6 9h2v1h-2ZM12 9h1v1h-1ZM1 10h1v1h-1ZM6 10h2v1h-2ZM12 10h1v1h-1ZM1 11h1v1h-1ZM6 11h2v1h-2ZM12 11h1v1h-1ZM1 12h12v1h-12Z",
  letter:
    "M0 2h14v1h-14ZM0 3h2v1h-2ZM12 3h2v1h-2ZM0 4h1v1h-1ZM2 4h2v1h-2ZM10 4h2v1h-2ZM13 4h1v1h-1ZM0 5h1v1h-1ZM4 5h2v1h-2ZM8 5h2v1h-2ZM13 5h1v1h-1ZM0 6h1v1h-1ZM6 6h2v1h-2ZM13 6h1v1h-1ZM0 7h1v1h-1ZM13 7h1v1h-1ZM0 8h1v1h-1ZM13 8h1v1h-1ZM0 9h1v1h-1ZM13 9h1v1h-1ZM0 10h14v1h-14Z",
  quill:
    "M9 0h5v1h-5ZM7 1h2v1h-2ZM12 1h2v1h-2ZM6 2h1v1h-1ZM11 2h1v1h-1ZM13 2h1v1h-1ZM5 3h1v1h-1ZM10 3h1v1h-1ZM13 3h1v1h-1ZM4 4h1v1h-1ZM9 4h1v1h-1ZM12 4h2v1h-2ZM4 5h1v1h-1ZM8 5h1v1h-1ZM10 5h2v1h-2ZM3 6h1v1h-1ZM7 6h1v1h-1ZM11 6h1v1h-1ZM3 7h1v1h-1ZM6 7h1v1h-1ZM8 7h3v1h-3ZM3 8h1v1h-1ZM5 8h1v1h-1ZM8 8h1v1h-1ZM3 9h2v1h-2ZM6 9h2v1h-2ZM2 10h4v1h-4ZM1 11h2v1h-2ZM0 12h1v1h-1ZM6 12h8v1h-8Z",
  warning:
    "M6 0h2v1h-2ZM5 1h1v1h-1ZM8 1h1v1h-1ZM5 2h1v1h-1ZM8 2h1v1h-1ZM4 3h1v1h-1ZM9 3h1v1h-1ZM4 4h1v1h-1ZM6 4h2v1h-2ZM9 4h1v1h-1ZM3 5h1v1h-1ZM6 5h2v1h-2ZM10 5h1v1h-1ZM3 6h1v1h-1ZM6 6h2v1h-2ZM10 6h1v1h-1ZM2 7h1v1h-1ZM6 7h2v1h-2ZM11 7h1v1h-1ZM2 8h1v1h-1ZM11 8h1v1h-1ZM1 9h1v1h-1ZM6 9h2v1h-2ZM12 9h1v1h-1ZM1 10h1v1h-1ZM6 10h2v1h-2ZM12 10h1v1h-1ZM0 11h1v1h-1ZM13 11h1v1h-1ZM0 12h14v1h-14Z",
}

function glyph(step: TurnStep) {
  if (step.failed) return paths.warning
  if (step.kind === "narration") return paths.quill
  if (
    step.kind === "agent" ||
    step.kind === "context" ||
    step.name.startsWith("skill_") ||
    step.name === "story_observation_context"
  )
    return paths.book
  if (step.name === "character_lookup") return paths.lookup
  if (step.name === "economy__purchase") return paths.coin
  if (step.name.startsWith("relationships · received_gift ·")) return paths.gift
  if (step.name.endsWith("turn.beforeWrite") || step.name === "story_observe")
    return paths.letter
  return paths.receipt
}

export function TurnIcon({ step }: { step: TurnStep }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 14 14"
      width="14"
      height="14"
      className={step.failed ? "mt-1 shrink-0 text-warning" : "mt-1 shrink-0"}
      fill="currentColor"
      shapeRendering="crispEdges"
    >
      <path d={glyph(step)} />
    </svg>
  )
}
