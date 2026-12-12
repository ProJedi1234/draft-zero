// turn.start clears last turn's receipts; turn.beforeWrite tells the narrator
// what actually settled, so prose never contradicts the ledger.
function read(input, scope, key) {
  for (const cell of input.state)
    if (cell.address.scope === scope && cell.address.key === key)
      return cell.value
  return undefined
}

function run(input) {
  const receipts = read(input, "module", "receipts") || []
  if (input.event && input.event.name === "turn.start")
    return receipts.length
      ? {
          result: "",
          ops: [
            { type: "delete", address: { scope: "module", key: "receipts" } },
          ],
        }
      : { result: "" }
  if (!receipts.length) return { result: "" }
  return {
    result:
      "Purchases this turn (narrate exactly these; no other purchase happened): " +
      receipts.map((r) => r.text).join("; ") +
      ".",
  }
}
