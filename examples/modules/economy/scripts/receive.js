// Adds income once per ref, such as wages, a reward, or a sale.
const CATALOG = /* @resource catalog.json */ null
const LEDGER_LIMIT = 24

function read(input, scope, key) {
  for (const cell of input.state)
    if (cell.address.scope === scope && cell.address.key === key)
      return cell.value
  return undefined
}

function run(input) {
  const { amount, source } = input.args
  const ref = String(input.args.ref || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  if (!ref) return { result: JSON.stringify({ declined: "missing_ref" }) }
  const ledger = read(input, "module", "ledger") || []
  const prior = ledger.find((e) => e.ref === ref)
  if (prior) {
    const same =
      prior.kind === "income" &&
      prior.total === amount &&
      prior.item === String(source || "").slice(0, 48)
    return {
      result: JSON.stringify(
        same
          ? {
              duplicate: true,
              message: "Already received under this ref.",
              transaction: prior,
            }
          : {
              declined: "ref_reused",
              message: "That ref already names a different transaction.",
              transaction: prior,
            }
      ),
    }
  }
  const purse = read(input, "story", "purse")
  const balance = typeof purse === "number" ? purse : CATALOG.startingPurse
  const entry = {
    ref,
    kind: "income",
    item: String(source || "").slice(0, 48),
    qty: 1,
    total: amount,
    status: "settled",
  }
  return {
    result: JSON.stringify({
      settled: entry,
      purse: balance + amount,
      currency: CATALOG.currency,
    }),
    ops: [
      {
        type: "set",
        address: { scope: "story", key: "purse" },
        value: balance + amount,
      },
      {
        type: "set",
        address: { scope: "module", key: "ledger" },
        value: [...ledger, entry].slice(-LEDGER_LIMIT),
      },
    ],
  }
}
