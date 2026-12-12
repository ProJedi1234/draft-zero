// Warms a character who received a gift bought through the economy module.
// The bump grows with the price but never past gift.max per purchase.
const TABLE = /* @resource interactions.json */ null

function run(input) {
  const payload = (input.event && input.event.payload) || {}
  const character = payload.recipient
  if (typeof character !== "string" || !character) return { result: "" }
  let before
  for (const cell of input.state)
    if (
      cell.address.scope === "entity" &&
      cell.address.key === "bond" &&
      cell.address.entityId === character
    )
      before = cell.value
  before = { ...TABLE.start, ...(before || {}) }
  const total =
    typeof payload.total === "number" && payload.total > 0 ? payload.total : 0
  const bump = Math.min(
    TABLE.gift.max,
    TABLE.gift.base + Math.floor(total / TABLE.gift.perCoins)
  )
  const after = {
    ...before,
    affection: Math.max(-100, Math.min(100, before.affection + bump)),
    gifts: Math.min(1000, (before.gifts || 0) + 1),
    last: `Received ${String(payload.name || payload.item || "a gift").slice(0, 140)}`,
  }
  return {
    result: JSON.stringify({ character, affection: after.affection }),
    ops: [
      {
        type: "set",
        address: { scope: "entity", entityId: character, key: "bond" },
        value: after,
      },
    ],
  }
}
