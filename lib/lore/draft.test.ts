import { expect, test } from "bun:test"
import {
  canRetryEdits,
  discardEdits,
  readEdits,
  subscribeEdits,
  updateEdits,
} from "./draft"

test("reopening a card after undo restores its unacknowledged fields", () => {
  const first = { name: "Mara", content: "A sailor." }
  const retry = { content: first.content }
  const close = subscribeEdits(() => {})
  updateEdits("mara", first, "pending")
  close()
  expect(readEdits("other")).toEqual({})
  expect(readEdits("mara").content?.content).toBe("A sailor.")
  updateEdits("mara", retry, "pending")
  updateEdits("mara", first, "saved")
  expect(readEdits("mara")).toEqual({ content: retry })
  updateEdits("mara", retry, "saved")
  expect(readEdits("mara")).toEqual({})
})

test("saving other fields leaves a blank name until the writer deletes the card", () => {
  const patch = { name: "", content: "A sailor." }
  updateEdits("blank", patch, "pending")
  expect(canRetryEdits(readEdits("blank"))).toBe(true)
  updateEdits("blank", patch, "saved", { content: patch.content })
  expect(readEdits("blank")).toEqual({ name: patch })
  expect(canRetryEdits(readEdits("blank"))).toBe(false)
  discardEdits("blank")
  expect(readEdits("blank")).toEqual({})
})
