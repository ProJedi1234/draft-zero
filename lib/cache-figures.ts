// lib/cache-figures.ts — How provider prompt-cache use reads on cost surfaces.
//
// Tokens only. cost_usd is the provider's billed figure, so the cache discount
// and write premium are already inside every dollar shown beside these.

import { formatTokenCount } from "@/lib/format"

export interface CacheTotals {
  /** NULL when no call reported cache reads. */
  cachedPromptTokens: number | null
  /** NULL when no call reported cache writes. */
  cacheWriteTokens: number | null
  /** Prompt tokens of the calls that reported cache reads. */
  cacheReportedPromptTokens: number
}

/** Whole-number percent, with "<1%" so a real hit never reads as 0%. */
function percent(fraction: number): string {
  if (fraction <= 0) return "0%"
  const value = fraction * 100
  return value < 1 ? "<1%" : `${Math.round(value)}%`
}

/** Cache reads as a share of the prompt tokens that could report them, or null. */
export function cacheReadShare(totals: CacheTotals): string | null {
  if (totals.cachedPromptTokens === null) return null
  if (!(totals.cacheReportedPromptTokens > 0)) return null
  // A reconciled abort can report cached tokens without its prompt count.
  const share = totals.cachedPromptTokens / totals.cacheReportedPromptTokens
  return percent(Math.min(share, 1))
}

/** "1.1M cached (75%) · 96.4k written", or null when nothing was reported. */
export function formatCacheLine(totals: CacheTotals): string | null {
  const parts: string[] = []
  if (totals.cachedPromptTokens !== null) {
    const share = cacheReadShare(totals)
    parts.push(
      `${formatTokenCount(totals.cachedPromptTokens)} cached${share ? ` (${share})` : ""}`
    )
  }
  if (totals.cacheWriteTokens) {
    parts.push(`${formatTokenCount(totals.cacheWriteTokens)} written`)
  }
  return parts.length > 0 ? parts.join(" · ") : null
}

/** "71% cached · 640k w" for a narrow cell; "—" when the provider never said. */
export function formatCacheCell(totals: CacheTotals): string {
  const read = cacheReadShare(totals)
  const share = read ? `${read} cached` : null
  const written = totals.cacheWriteTokens
    ? `${formatTokenCount(totals.cacheWriteTokens)} w`
    : null
  return [share, written].filter(Boolean).join(" · ") || "—"
}
