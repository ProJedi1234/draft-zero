import { expect, test } from "bun:test"
import { z } from "zod"

import { createStateOverlay } from "./overlay"

const fields = [
  {
    scope: "story" as const,
    key: "gold",
    moduleId: "bank",
    schema: z.number(),
  },
]
const set = (value: number) => [
  { type: "set", address: { scope: "story", key: "gold" }, value },
]

test("a transaction's writes are visible to itself and apply only on commit", () => {
  const run = createStateOverlay({ fields, base: [], entities: new Map() })
  const tx = run.begin()
  expect(tx.forModule("bank").stage(set(1)).ok).toBe(true)
  expect(tx.forModule("bank").read()).toHaveLength(1)
  expect(run.forModule("bank").read()).toEqual([])
  expect(tx.commit().ok).toBe(true)
  expect(run.forModule("bank").read()[0].value).toBe(1)
  expect(tx.commit()).toMatchObject({ ok: false, code: "conflict" })
})

test("a child commits into its parent, and a dropped child leaves nothing", () => {
  const run = createStateOverlay({ fields, base: [], entities: new Map() })
  const tx = run.begin()
  const kept = tx.begin()
  kept.forModule("bank").stage(set(2))
  kept.commit()
  const dropped = tx.begin()
  dropped.forModule("bank").stage(set(3))
  expect(tx.forModule("bank").read()[0].value).toBe(2)
  tx.commit()
  expect(run.pending()).toHaveLength(1)
  expect(run.forModule("bank").read()[0].value).toBe(2)
})

test("validation and sealing apply inside transactions", () => {
  const run = createStateOverlay({ fields, base: [], entities: new Map() })
  const tx = run.begin()
  expect(tx.forModule("shop").stage(set(1))).toMatchObject({ ok: false })
  tx.forModule("bank").stage(set(1))
  run.seal()
  expect(tx.commit()).toMatchObject({
    ok: false,
    error: "This state run is sealed.",
  })
  expect(run.pending()).toEqual([])
})
