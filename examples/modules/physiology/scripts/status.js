// Reports the body with defaults filled in, plus the words the narrator should use.
const RATES = /* @resource rates.json */ null

function read(input, scope, key) {
  for (const cell of input.state)
    if (cell.address.scope === scope && cell.address.key === key)
      return cell.value
  return undefined
}

function bands(body) {
  const words = []
  const rising = (need, value) => {
    let word
    for (const [at, name] of RATES.bands[need]) if (value >= at) word = name
    if (word) words.push(word)
  }
  rising("hunger", body.hunger)
  rising("thirst", body.thirst)
  rising("fatigue", body.fatigue)
  rising("hot", body.warmth)
  let cold
  for (const [at, name] of RATES.bands.cold) if (body.warmth <= at) cold = name
  if (cold) words.push(cold)
  return words
}

function run(input) {
  const body = { ...RATES.start, ...(read(input, "story", "body") || {}) }
  const environment = {
    climate: "mild",
    sheltered: false,
    exertion: "light",
    ...(read(input, "story", "environment") || {}),
  }
  const feeling = bands(body)
  if (input.event && input.event.name === "turn.beforeWrite")
    return {
      result: feeling.length
        ? `The player character is ${feeling.join(", ")}. Let it show in their body and choices; never quote numbers.`
        : "",
    }
  return {
    result: JSON.stringify({
      body: Object.fromEntries(
        Object.entries(body).map(([need, value]) => [need, Math.round(value)])
      ),
      environment,
      feeling,
    }),
  }
}
