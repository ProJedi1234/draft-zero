import { expect, test } from "bun:test"

import {
  manuscriptWritePending,
  subscribeManuscriptWrites,
  trackManuscriptWrite,
} from "@/lib/story/manuscript-writes"

test("a story stays busy until its last passage edit settles, even on failure", async () => {
  const rewind = Promise.withResolvers<void>()
  const observed: boolean[] = []
  const unsubscribe = subscribeManuscriptWrites(() => {
    observed.push(manuscriptWritePending("story"))
  })
  try {
    const pending = trackManuscriptWrite("story", rewind.promise)
    expect(manuscriptWritePending("story")).toBe(true)
    expect(manuscriptWritePending("other")).toBe(false)
    await trackManuscriptWrite("story", Promise.resolve())
    expect(manuscriptWritePending("story")).toBe(true)
    rewind.reject(new Error("offline"))
    await expect(pending).rejects.toThrow("offline")
    expect(manuscriptWritePending("story")).toBe(false)
    expect(observed.at(0)).toBe(true)
    expect(observed.at(-1)).toBe(false)
  } finally {
    unsubscribe()
  }
})
