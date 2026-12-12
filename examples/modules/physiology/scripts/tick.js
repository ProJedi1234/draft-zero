// Advances the body by the minutes the Living World recorded for this turn.
// turn.finish runs once per turn and its writes commit with the passage, so a
// retry recomputes from the state before its slot and never counts time twice.
const RATES = /* @resource rates.json */ null

function read(input, scope, key) {
  for (const cell of input.state)
    if (cell.address.scope === scope && cell.address.key === key)
      return cell.value
  return undefined
}

function clamp(value) {
  return Math.max(0, Math.min(100, Math.round(value)))
}

function run(input) {
  const payload = (input.event && input.event.payload) || {}
  const minutes = payload.minutesElapsed
  if (
    payload.status !== "completed" ||
    typeof minutes !== "number" ||
    !(minutes > 0)
  )
    return { result: "" }
  const hours = Math.min(minutes, RATES.maxMinutesPerTurn) / 60
  const body = { ...RATES.start, ...(read(input, "story", "body") || {}) }
  const env = {
    climate: "mild",
    sheltered: false,
    exertion: "light",
    ...(read(input, "story", "environment") || {}),
  }
  const climate = RATES.climate[env.climate] || RATES.climate.mild
  const target = env.sheltered ? RATES.shelterWarmth : climate.warmth
  const drift = Math.min(
    Math.abs(target - body.warmth),
    RATES.perHour.warmthDrift * hours
  )
  const next = {
    hunger: clamp(body.hunger + RATES.perHour.hunger * hours),
    thirst: clamp(body.thirst + RATES.perHour.thirst * climate.thirst * hours),
    fatigue: clamp(
      body.fatigue + (RATES.perHour.fatigue[env.exertion] || 0) * hours
    ),
    warmth: clamp(body.warmth + Math.sign(target - body.warmth) * drift),
  }
  const clock = read(input, "module", "clock") || 0
  return {
    result: JSON.stringify({ minutes, body: next }),
    ops: [
      { type: "set", address: { scope: "story", key: "body" }, value: next },
      {
        type: "set",
        address: { scope: "module", key: "clock" },
        value: clock + Math.round(minutes),
      },
    ],
  }
}
