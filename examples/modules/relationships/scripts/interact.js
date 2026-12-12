// Moves one character's trust and affection by a fixed amount per kind of
// interaction, so the agent judges what happened and never picks the numbers.
const TABLE = /* @resource interactions.json */ null

function bondOf(input, character) {
  for (const cell of input.state)
    if (
      cell.address.scope === "entity" &&
      cell.address.key === "bond" &&
      cell.address.entityId === character
    )
      return cell.value
  return undefined
}

function clamp(value) {
  return Math.max(-100, Math.min(100, Math.round(value)))
}

function band(score) {
  for (const [below, name] of TABLE.bands) if (score < below) return name
  return TABLE.bands[TABLE.bands.length - 1][1]
}

function run(input) {
  const { character, kind, note } = input.args
  const intensity =
    input.args.intensity === undefined ? 1 : input.args.intensity
  const shift = TABLE.kinds[kind]
  if (!shift)
    return { result: JSON.stringify({ declined: "unknown_kind", kind }) }
  const before = { ...TABLE.start, ...(bondOf(input, character) || {}) }
  const step = (delta) =>
    Math.max(
      -TABLE.maxStepPerCall,
      Math.min(TABLE.maxStepPerCall, delta * intensity)
    )
  const after = {
    ...before,
    trust: clamp(before.trust + step(shift.trust)),
    affection: clamp(before.affection + step(shift.affection)),
    last: String(note || kind).slice(0, 160),
  }
  return {
    result: JSON.stringify({
      character,
      before: { trust: before.trust, affection: before.affection },
      after: { trust: after.trust, affection: after.affection },
      feels: band(Math.round((after.trust + after.affection) / 2)),
    }),
    ops: [
      {
        type: "set",
        address: { scope: "entity", entityId: character, key: "bond" },
        value: after,
      },
    ],
  }
}
