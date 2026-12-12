// Reports the purse, the pack, and recent transactions, with the starting purse filled in.
const CATALOG = /* @resource catalog.json */ null

function read(input, scope, key) {
  for (const cell of input.state)
    if (cell.address.scope === scope && cell.address.key === key)
      return cell.value
  return undefined
}

function run(input) {
  const purse = read(input, "story", "purse")
  const names = {}
  for (const item of CATALOG.items) names[item.id] = item.name
  return {
    result: JSON.stringify({
      purse: typeof purse === "number" ? purse : CATALOG.startingPurse,
      currency: CATALOG.currency,
      holdings: (read(input, "story", "holdings") || []).map((h) => ({
        item: h.item,
        name: names[h.item] || h.item,
        qty: h.qty,
      })),
      recent: (read(input, "module", "ledger") || []).slice(-8),
    }),
  }
}
