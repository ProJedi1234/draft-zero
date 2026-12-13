// lib/story/turn-effects.ts — Plain-language text for module values and for
// what a passage changed. Modules declare no display format, so everything
// here is read off the value's shape.
import type { EngineChange, TurnEffects } from "@/lib/services/engine.schema"

/** Parts a passage's line shows before the rest fold into a count. */
const MAX_PARTS = 6

type Plain = Record<string, unknown>

const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value)
const isPlain = (value: unknown): value is Plain =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** `last_moment` and `lastMoment` both read "Last moment". */
export function humanizeKey(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .trim()
    .toLowerCase()
  return words ? words[0]!.toUpperCase() + words.slice(1) : key
}

function formatNumber(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 2 })
}

const ITEM_NAME = ["item", "name"]
const ITEM_COUNT = ["qty", "quantity", "count"]

/** A list item such as `{ item: "ration", qty: 3 }` reads "ration ×3". */
function formatItem(value: unknown): string {
  if (!isPlain(value)) return formatValue(value)
  const keys = Object.keys(value)
  const nameKey = keys.find((key) => ITEM_NAME.includes(key))
  const countKey = keys.find((key) => ITEM_COUNT.includes(key))
  const name = nameKey && value[nameKey]
  const count = countKey && value[countKey]
  // Any other shape keeps every field, so nothing it carries is hidden.
  if (keys.length !== 2 || typeof name !== "string" || !isNumber(count))
    return formatValue(value)
  return count === 1 ? name : `${name} ×${formatNumber(count)}`
}

export function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "None"
  if (isNumber(value)) return formatNumber(value)
  if (typeof value === "boolean") return value ? "Yes" : "No"
  if (typeof value === "string") return value
  if (Array.isArray(value))
    return value.length === 0 ? "None" : value.map(formatItem).join(", ")
  if (isPlain(value)) {
    const entries = Object.entries(value)
    return entries.length === 0
      ? "None"
      : entries
          .map(([key, field]) => `${humanizeKey(key)} ${formatValue(field)}`)
          .join(", ")
  }
  return String(value)
}

/** One row per field for an object value, otherwise one row for the value. */
export function valueRows(
  key: string,
  value: unknown
): { label: string; text: string }[] {
  if (isPlain(value) && Object.keys(value).length > 0)
    return Object.entries(value).map(([field, inner]) => ({
      label: humanizeKey(field),
      text: formatValue(inner),
    }))
  return [{ label: humanizeKey(key), text: formatValue(value) }]
}

function signed(delta: number): string {
  // U+2212, so a loss lines up with a gain in proportional type.
  return `${delta < 0 ? "−" : "+"}${formatNumber(Math.abs(delta))}`
}

function changeParts(change: EngineChange, name: string | undefined): string[] {
  const label = (key: string) =>
    name === undefined
      ? humanizeKey(key)
      : `${name} ${humanizeKey(key).toLowerCase()}`
  const { before, after } = change
  if (isNumber(before) && isNumber(after))
    return [`${label(change.key)} ${signed(after - before)}`]
  if (isPlain(before) && isPlain(after)) {
    const moved = Object.keys(after).flatMap((field) => {
      const from = before[field]
      const to = after[field]
      return isNumber(from) && isNumber(to) && from !== to
        ? [`${label(field)} ${signed(to - from)}`]
        : []
    })
    if (moved.length > 0) return moved
  }
  if (before === undefined && isNumber(after))
    return [`${label(change.key)} ${formatNumber(after)}`]
  const verb =
    after === undefined ? "cleared" : before === undefined ? "set" : "changed"
  return [`${label(change.key)} ${verb}`]
}

export function formatMinutes(minutes: number): string {
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const rest = minutes % 60
  return (
    "+" +
    [days && `${days} d`, hours && `${hours} h`, rest && `${rest} min`]
      .filter(Boolean)
      .join(" ")
  )
}

/**
 * The line under a passage, or "" when its turn changed nothing. `nameOf`
 * resolves a lorebook id; an entity it cannot name is skipped, because a
 * change to a card that no longer exists means nothing to the reader.
 */
export function describeTurn(
  effects: TurnEffects | undefined,
  newCards: readonly string[],
  nameOf: (loreEntryId: string) => string | undefined
): string {
  const changes: string[] = []
  for (const change of effects?.changes ?? []) {
    const name =
      change.entityId === undefined ? undefined : nameOf(change.entityId)
    if (change.scope === "entity" && name === undefined) continue
    changes.push(...changeParts(change, name))
  }
  const rest: string[] = []
  if (effects?.minutes) rest.push(formatMinutes(effects.minutes))
  if (newCards.length > 0)
    rest.push(
      `New ${newCards.length === 1 ? "card" : "cards"}: ${newCards.join(", ")}`
    )
  const remembered = [
    ...new Set((effects?.memories ?? []).flatMap((id) => nameOf(id) ?? [])),
  ]
  if (remembered.length > 0) rest.push(`New memory: ${remembered.join(", ")}`)
  // Module values are the long tail, so they give way to time, cards and memories.
  const shown = changes.slice(0, MAX_PARTS - rest.length)
  const hidden = changes.length - shown.length
  return [...shown, ...rest, ...(hidden > 0 ? [`+${hidden} more`] : [])].join(
    " · "
  )
}
