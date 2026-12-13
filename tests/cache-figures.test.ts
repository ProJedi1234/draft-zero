import { describe, expect, test } from "bun:test"

import {
  cacheReadShare,
  formatCacheCell,
  formatCacheLine,
} from "@/lib/cache-figures"

const silent = {
  cachedPromptTokens: null,
  cacheWriteTokens: null,
  cacheReportedPromptTokens: 0,
}

describe("cache figures", () => {
  test("a provider that never reported cache use says nothing, not 0%", () => {
    expect(cacheReadShare(silent)).toBeNull()
    expect(formatCacheLine(silent)).toBeNull()
    expect(formatCacheCell(silent)).toBe("—")
  })

  test("reads are a share of the prompt tokens that reported them", () => {
    const totals = {
      cachedPromptTokens: 1_070_000,
      cacheWriteTokens: 96_400,
      cacheReportedPromptTokens: 1_420_000,
    }
    expect(cacheReadShare(totals)).toBe("75%")
    expect(formatCacheLine(totals)).toBe("1.1M cached (75%) · 96.4k written")
    expect(formatCacheCell(totals)).toBe("75% cached · 96.4k w")
  })

  test("a reported zero is a real 0%, and zero writes are left out", () => {
    const totals = {
      cachedPromptTokens: 0,
      cacheWriteTokens: 0,
      cacheReportedPromptTokens: 5_000,
    }
    expect(formatCacheLine(totals)).toBe("0 cached (0%)")
    expect(formatCacheCell(totals)).toBe("0% cached")
  })

  test("a tiny hit rounds to <1%, never to 0%", () => {
    expect(
      cacheReadShare({
        cachedPromptTokens: 3,
        cacheWriteTokens: null,
        cacheReportedPromptTokens: 10_000,
      })
    ).toBe("<1%")
  })

  test("reads from a row with no prompt count never push the share past 100%", () => {
    expect(
      cacheReadShare({
        cachedPromptTokens: 1500,
        cacheWriteTokens: null,
        cacheReportedPromptTokens: 1000,
      })
    ).toBe("100%")
  })

  test("writes alone still show", () => {
    expect(
      formatCacheLine({
        cachedPromptTokens: null,
        cacheWriteTokens: 1_980,
        cacheReportedPromptTokens: 0,
      })
    ).toBe("2.0k written")
  })
})
