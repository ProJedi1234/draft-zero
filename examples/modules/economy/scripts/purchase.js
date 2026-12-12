// Buys a catalog item once per ref. The pack step replaces the CATALOG marker
// with catalog.json, so prices live in one file the author edits.
const CATALOG = /* @resource catalog.json */ null
const LEDGER_LIMIT = 24
const RECEIPT_LIMIT = 8

function read(input, scope, key) {
  for (const cell of input.state)
    if (cell.address.scope === scope && cell.address.key === key)
      return cell.value
  return undefined
}

function normalize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
}

function findItem(query) {
  const wanted = normalize(query)
  return CATALOG.items.find(
    (item) =>
      item.id === wanted ||
      normalize(item.name) === wanted ||
      item.aliases.some((alias) => normalize(alias) === wanted)
  )
}

function suggest(query) {
  const words = normalize(query)
    .split(" ")
    .filter((word) => word.length >= 3)
  return CATALOG.items
    .filter((item) => {
      const text = normalize(
        [item.id, item.name, item.category, ...item.aliases].join(" ")
      )
      return words.some((word) => text.includes(word))
    })
    .slice(0, 5)
    .map((item) => ({ id: item.id, name: item.name, price: item.price }))
}

function reply(value) {
  return { result: JSON.stringify(value) }
}

function run(input) {
  const args = input.args
  const ref = normalize(args.ref).replace(/ /g, "-")
  const quantity = args.quantity === undefined ? 1 : args.quantity
  const recipient = args.recipient || undefined
  if (!ref) return reply({ declined: "missing_ref" })

  const ledger = read(input, "module", "ledger") || []
  const prior = ledger.find((entry) => entry.ref === ref)
  const item = findItem(args.item)
  if (prior) {
    const same =
      prior.kind === "purchase" &&
      item !== undefined &&
      prior.item === item.id &&
      prior.qty === quantity &&
      (prior.recipient || undefined) === recipient
    if (!same)
      return reply({
        declined: "ref_reused",
        message:
          "That ref already names a different transaction. Use a new ref for a new purchase.",
        transaction: prior,
      })
    return reply({
      duplicate: true,
      message: "Already settled under this ref. Nothing was charged again.",
      transaction: prior,
    })
  }

  if (!item)
    return reply({
      declined: "unknown_item",
      item: args.item,
      suggestions: suggest(args.item),
    })

  const purse = read(input, "story", "purse")
  const balance = typeof purse === "number" ? purse : CATALOG.startingPurse
  const total = item.price * quantity
  if (total > balance)
    return reply({
      declined: "insufficient_funds",
      item: item.id,
      quantity,
      total,
      purse: balance,
      currency: CATALOG.currency,
    })

  const consumed = Boolean(item.consumeOnPurchase) && !recipient
  const ops = [
    {
      type: "set",
      address: { scope: "story", key: "purse" },
      value: balance - total,
    },
  ]
  if (!consumed && !recipient) {
    const holdings = (read(input, "story", "holdings") || []).map((h) => ({
      ...h,
    }))
    const held = holdings.find((h) => h.item === item.id)
    if (held) held.qty += quantity
    else holdings.push({ item: item.id, qty: quantity })
    if (holdings.length > 32)
      return reply({
        declined: "pack_full",
        message: "The pack holds 32 kinds of item.",
      })
    ops.push({
      type: "set",
      address: { scope: "story", key: "holdings" },
      value: holdings,
    })
  }

  const entry = {
    ref,
    kind: "purchase",
    item: item.id,
    qty: quantity,
    total,
    status: "settled",
  }
  if (recipient) {
    entry.recipient = recipient
    ops.push({
      type: "set",
      address: { scope: "entity", entityId: recipient, key: "gifted" },
      value: { ref, item: item.id, qty: quantity },
    })
  }
  ops.push({
    type: "set",
    address: { scope: "module", key: "ledger" },
    value: [...ledger, entry].slice(-LEDGER_LIMIT),
  })
  const receipt =
    `${recipient ? "Gave" : "Bought"} ${quantity} × ${item.name} for ${total} ${CATALOG.currency}`.slice(
      0,
      200
    )
  const receipts = read(input, "module", "receipts") || []
  ops.push({
    type: "set",
    address: { scope: "module", key: "receipts" },
    value: [
      ...receipts,
      {
        ref,
        item: item.id,
        text: receipt,
        refundable: !consumed && !recipient,
      },
    ].slice(-RECEIPT_LIMIT),
  })

  const payload = {
    ref,
    item: item.id,
    name: item.name,
    category: item.category,
    qty: quantity,
    total,
    consumed,
  }
  if (recipient) payload.recipient = recipient
  if (consumed && item.nourish) payload.nourish = item.nourish

  return {
    result: JSON.stringify({
      settled: entry,
      purse: balance - total,
      currency: CATALOG.currency,
    }),
    ops,
    events: [{ topic: "economy.purchased", payload }],
  }
}
