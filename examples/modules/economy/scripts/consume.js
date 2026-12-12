// Eats or drinks something from the pack and tells other modules what it did.
const CATALOG = /* @resource catalog.json */ null

function read(input, scope, key) {
  for (const cell of input.state)
    if (cell.address.scope === scope && cell.address.key === key)
      return cell.value
  return undefined
}

function run(input) {
  const quantity = input.args.quantity === undefined ? 1 : input.args.quantity
  const wanted = String(input.args.item || "")
    .toLowerCase()
    .trim()
  const item = CATALOG.items.find(
    (i) =>
      i.id === wanted ||
      i.name.toLowerCase() === wanted ||
      i.aliases.includes(wanted)
  )
  if (!item || !item.nourish)
    return {
      result: JSON.stringify({
        declined: "not_consumable",
        item: input.args.item,
      }),
    }
  const holdings = (read(input, "story", "holdings") || []).map((h) => ({
    ...h,
  }))
  const held = holdings.find((h) => h.item === item.id)
  if (!held || held.qty < quantity)
    return {
      result: JSON.stringify({
        declined: "not_carried",
        item: item.id,
        carried: held ? held.qty : 0,
      }),
    }
  held.qty -= quantity
  return {
    result: JSON.stringify({
      consumed: item.id,
      qty: quantity,
      left: held.qty,
    }),
    ops: [
      {
        type: "set",
        address: { scope: "module", key: "receipts" },
        value: (read(input, "module", "receipts") || []).map((r) =>
          r.item === item.id ? { ...r, refundable: false } : r
        ),
      },
      {
        type: "set",
        address: { scope: "story", key: "holdings" },
        value: holdings.filter((h) => h.qty > 0),
      },
    ],
    events: [
      {
        topic: "economy.consumed",
        payload: {
          item: item.id,
          name: item.name,
          qty: quantity,
          nourish: item.nourish,
        },
      },
    ],
  }
}
