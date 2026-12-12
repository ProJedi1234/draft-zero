// Applies a meal or drink another module reported. Each need moves at most
// maxNourishDelta per event, whatever the payload claims.
const RATES = /* @resource rates.json */ null

function read(input, scope, key) {
  for (const cell of input.state)
    if (cell.address.scope === scope && cell.address.key === key)
      return cell.value
  return undefined
}

function run(input) {
  const payload = (input.event && input.event.payload) || {}
  const nourish = payload.nourish
  if (!nourish || typeof nourish !== "object") return { result: "" }
  const qty = Number.isInteger(payload.qty) && payload.qty > 0 ? payload.qty : 1
  const body = { ...RATES.start, ...(read(input, "story", "body") || {}) }
  const next = { ...body }
  for (const need of ["hunger", "thirst", "fatigue", "warmth"]) {
    const delta = nourish[need]
    if (typeof delta !== "number" || !Number.isFinite(delta)) continue
    const bounded = Math.max(
      -RATES.maxNourishDelta,
      Math.min(RATES.maxNourishDelta, delta * qty)
    )
    next[need] = Math.max(
      0,
      Math.min(100, Math.round((body[need] + bounded) * 100) / 100)
    )
  }
  return {
    result: JSON.stringify({ body: next }),
    ops: [
      { type: "set", address: { scope: "story", key: "body" }, value: next },
    ],
  }
}
