import type {
  buildCardsRequest,
  CardDismissal,
} from "@/lib/generation/cards-prompt"
import { isNewCardKeyAllowed, normalizeCardName } from "@/lib/lore/keys"
import {
  CARD_CONTENT_MAX_CHARS,
  CARD_KEYS_MAX,
  CARD_NAME_MAX_CHARS,
  CARD_OPS_MAX,
  cardOp,
  type CardOp,
} from "@/lib/services/cards.schema"
import type { LorebookEntry } from "@/lib/types"

type CardsRequest = NonNullable<ReturnType<typeof buildCardsRequest>>

export interface CardChange {
  op: CardOp
  entryId: string
  name: string
  keys: string[]
  content: string
}

const sentences = new Intl.Segmenter("en", { granularity: "sentence" })

function fitContent(content: string): string {
  if (content.length <= CARD_CONTENT_MAX_CHARS) return content
  let end = 0
  for (const { index, segment } of sentences.segment(content)) {
    if (index + segment.trimEnd().length > CARD_CONTENT_MAX_CHARS) break
    end = index + segment.length
  }
  return content
    .slice(0, Math.min(end || CARD_CONTENT_MAX_CHARS, CARD_CONTENT_MAX_CHARS))
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd()
}

function sanitize(text: string): string {
  return text.replace(/[[［【〔〖⟦]/g, "(").replace(/[\]］】〕〗⟧]/g, ")")
}

export function validateCardOps(
  ops: readonly unknown[],
  plan: CardsRequest,
  cards: readonly LorebookEntry[],
  dismissals: readonly CardDismissal[],
  newestRevisionPosition: ReadonlyMap<string, number>
): CardChange[] {
  const owners = new Map<string, Set<string | number>>()
  const claim = (term: string, owner: string | number) => {
    const normalized = normalizeCardName(term)
    if (!normalized) return
    const claimed = owners.get(normalized) ?? new Set<string | number>()
    claimed.add(owner)
    owners.set(normalized, claimed)
  }
  const conflicts = (term: string, owner: string | number) => {
    const claimed = owners.get(normalizeCardName(term))
    return claimed !== undefined && (claimed.size > 1 || !claimed.has(owner))
  }
  for (const card of cards) {
    for (const term of [card.name, ...card.keys]) claim(term, card.id)
  }
  const dismissed = new Set(
    dismissals.flatMap(({ names, keys }) =>
      [...names, ...keys].map(normalizeCardName)
    )
  )
  const updatable = new Set(plan.request.updatable.map(({ id }) => id))
  const cardsById = new Map(cards.map((card) => [card.id, card]))
  const updated = new Map<string, Set<string>>()
  const accepted: CardChange[] = []

  for (const raw of ops) {
    if (accepted.length >= CARD_OPS_MAX) break
    const result = cardOp.safeParse(raw)
    if (!result.success) continue
    const op = result.data
    if (op.name?.includes("\0") || op.content.includes("\0")) continue
    const anchor = plan.passages[(op.passage ?? 0) - 1] ?? plan.passages.at(-1)!
    const prior =
      op.type === "update" ? cardsById.get(op.loreEntryId) : undefined
    const owner = op.type === "update" ? op.loreEntryId : accepted.length
    const content = sanitize(op.content)
    if (op.type === "update") {
      if (
        !prior ||
        !updatable.has(op.loreEntryId) ||
        (prior.anchorPosition != null &&
          anchor.position < prior.anchorPosition) ||
        anchor.position <=
          (newestRevisionPosition.get(op.loreEntryId) ?? -Infinity) ||
        updated.get(op.loreEntryId)?.has(anchor.id) ||
        content.length >
          Math.max(CARD_CONTENT_MAX_CHARS, prior.content.length + 400)
      )
        continue
    } else if (!plan.request.categories.includes(op.category)) {
      continue
    }
    const proposedName = op.name === undefined ? undefined : sanitize(op.name)
    const name = proposedName ?? prior!.name
    const renamed =
      !prior || normalizeCardName(name) !== normalizeCardName(prior.name)
    if (
      (proposedName !== undefined && name.length > CARD_NAME_MAX_CHARS) ||
      (renamed &&
        (dismissed.has(normalizeCardName(name)) || conflicts(name, owner)))
    )
      continue

    accepted.push({
      op,
      entryId: anchor.id,
      name,
      content: op.type === "create" ? fitContent(content) : content,
      keys: [],
    })
    claim(name, owner)
    if (op.type === "update") {
      const anchors = updated.get(op.loreEntryId) ?? new Set<string>()
      anchors.add(anchor.id)
      updated.set(op.loreEntryId, anchors)
    }
  }

  // Reserve every accepted name before assigning optional aliases.
  for (const [index, change] of accepted.entries()) {
    const { op, name } = change
    const owner = op.type === "update" ? op.loreEntryId : index
    const prior =
      op.type === "update" ? cardsById.get(op.loreEntryId) : undefined
    const retained = new Set(prior?.keys.map(normalizeCardName))
    const keys = op.type === "create" ? [name] : []
    const seen = new Set(keys.map(normalizeCardName))
    for (const key of op.keys ?? []) {
      const normalized = normalizeCardName(key)
      if (seen.has(normalized) || normalized === "") continue
      if (
        !retained.has(normalized) &&
        (keys.length >= CARD_KEYS_MAX ||
          dismissed.has(normalized) ||
          conflicts(key, owner) ||
          !isNewCardKeyAllowed(key, prior?.wholeWord ?? op.type === "create"))
      )
        continue
      keys.push(key)
      seen.add(normalized)
    }
    change.keys = keys.length ? keys : (prior?.keys ?? [])
    for (const key of change.keys) claim(key, owner)
  }
  return accepted
}
