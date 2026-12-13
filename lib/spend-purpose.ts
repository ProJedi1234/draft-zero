// lib/spend-purpose.ts — Which ledger line each request kind's money lands on.
//
// One map, read by both sides: the cost query turns it into the CASE it groups
// by, and the ledger reads the same order and labels to draw the rows. A kind
// added to GenerationRequestKind fails to compile here until it has a line.
// A row's role outranks its kind: an agent round shares its turn's kind.

import type {
  GenerationCallRole,
  GenerationRequestKind,
  SpendPart,
  SpendPurpose,
} from "@/lib/types"

export const SPEND_PART_BY_KIND: Record<GenerationRequestKind, SpendPart> = {
  generate: "take",
  continue: "take",
  retry: "reroll",
  illustrate: "image",
  "illustrate-prompt": "image-prompt",
  world: "world",
  cards: "cards",
  summarize: "recap",
  atmosphere: "atmosphere",
}

export const SPEND_PART_BY_ROLE: Record<GenerationCallRole, SpendPart> = {
  agent: "agent",
}

export const SPEND_PURPOSE_BY_PART: Record<SpendPart, SpendPurpose> = {
  take: "story",
  reroll: "story",
  agent: "story",
  image: "pictures",
  "image-prompt": "pictures",
  world: "memory",
  cards: "memory",
  recap: "memory",
  atmosphere: "atmosphere",
}

/** Row order, fixed so a purpose keeps its place and colour from story to story. */
export const SPEND_PURPOSES: readonly SpendPurpose[] = [
  "story",
  "pictures",
  "memory",
  "atmosphere",
]

export const SPEND_PARTS: readonly SpendPart[] = [
  "take",
  "reroll",
  "agent",
  "image",
  "image-prompt",
  "world",
  "cards",
  "recap",
  "atmosphere",
]

export const SPEND_PURPOSE_LABELS: Record<SpendPurpose, string> = {
  story: "Story",
  pictures: "Pictures",
  memory: "Memory",
  atmosphere: "Atmosphere",
}

export const SPEND_PART_LABELS: Record<SpendPart, string> = {
  take: "First takes",
  reroll: "Re-rolls",
  agent: "Agent",
  image: "Images",
  "image-prompt": "Image prompts",
  world: "World",
  cards: "Auto-cards",
  recap: "Recap",
  atmosphere: "Atmosphere",
}

/** The request kinds that land on `part` when the row has no role, for SQL filters. */
export function kindsForPart(part: SpendPart): GenerationRequestKind[] {
  return (
    Object.entries(SPEND_PART_BY_KIND) as [GenerationRequestKind, SpendPart][]
  )
    .filter(([, p]) => p === part)
    .map(([kind]) => kind)
}

/** The roles that land on `part` whatever their kind, for SQL filters. */
export function rolesForPart(part: SpendPart): GenerationCallRole[] {
  return (
    Object.entries(SPEND_PART_BY_ROLE) as [GenerationCallRole, SpendPart][]
  )
    .filter(([, p]) => p === part)
    .map(([role]) => role)
}
