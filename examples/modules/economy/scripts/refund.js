// Reverses a settled purchase when the goods are still in the pack.
const CATALOG = /* @resource catalog.json */ null

function read(input, scope, key) {
  for (const cell of input.state)
    if (cell.address.scope === scope && cell.address.key === key)
      return cell.value
  return undefined
}

function reply(value) {
  return { result: JSON.stringify(value) }
}

function run(input) {
  const ref = String(input.args.ref || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  const ledger = (read(input, "module", "ledger") || []).map((e) => ({ ...e }))
  const entry = ledger.find((e) => e.ref === ref)
  if (!entry || entry.kind !== "purchase")
    return reply({ declined: "unknown_ref", ref })
  if (entry.status === "refunded")
    return reply({
      duplicate: true,
      message: "Already refunded. Nothing was paid back again.",
      transaction: entry,
    })
  const receipts = read(input, "module", "receipts") || []
  const receipt = receipts.find((r) => r.ref === ref)
  if (!receipt) return reply({ declined: "not_this_turn", transaction: entry })
  if (!receipt.refundable)
    return reply({ declined: "goods_gone", transaction: entry })

  const holdings = (read(input, "story", "holdings") || []).map((h) => ({
    ...h,
  }))
  const held = holdings.find((h) => h.item === entry.item)
  if (!held || held.qty < entry.qty)
    return reply({ declined: "goods_gone", transaction: entry })
  held.qty -= entry.qty

  const purse = read(input, "story", "purse")
  const balance = typeof purse === "number" ? purse : CATALOG.startingPurse
  entry.status = "refunded"
  return {
    result: JSON.stringify({
      refunded: entry,
      purse: balance + entry.total,
      currency: CATALOG.currency,
    }),
    ops: [
      {
        type: "set",
        address: { scope: "story", key: "purse" },
        value: balance + entry.total,
      },
      {
        type: "set",
        address: { scope: "story", key: "holdings" },
        value: holdings.filter((h) => h.qty > 0),
      },
      {
        type: "set",
        address: { scope: "module", key: "ledger" },
        value: ledger,
      },
      {
        type: "set",
        address: { scope: "module", key: "receipts" },
        value: receipts.map((r) =>
          r.ref === ref
            ? {
                ...r,
                refundable: false,
                text: `Returned ${r.text.replace(/^Bought /, "")}; the money was paid back`.slice(
                  0,
                  200
                ),
              }
            : r
        ),
      },
    ],
  }
}
