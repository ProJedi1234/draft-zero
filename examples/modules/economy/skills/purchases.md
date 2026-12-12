# Settling purchases

Players rarely name a catalog item. Turn what they say into at most one `purchase` call per thing they mean to buy.

## Resolve the item

1. Read `price_list` once per turn when the request is not an exact catalog id.
2. Match the player's words against each item's name and aliases. "Something to eat" matches bread. "The usual" or "dinner" at a tavern matches stew.
3. When two items fit equally well and the price differs, do not guess. Let the narrator have the seller offer both, and buy nothing this turn.
4. When nothing fits, buy nothing. `purchase` answers an unknown item with `suggestions` you can have the seller mention.
5. Read quantities literally. "A couple" is 2 and "a round for the table" is one per person present, at most 20. When the count is unclear, buy one.

## Charge once

- Give every purchase a `ref` that is new for this story, such as `stew-gull-inn-3`. Check `wallet` for refs already used.
- Retrying a call after a timeout or an error reply is safe with the same ref. The answer `duplicate: true` means the first call settled and nothing was charged again.
- A second, separate purchase of the same thing needs a new ref. `declined: "ref_reused"` means the ref names a different transaction, so pick a new one.
- Never split one purchase into several calls to make it fit the purse.

## When the purchase is declined

- `insufficient_funds` reports the purse and the total. The sale does not happen. Direct the narrator to show the shortfall, for example the coins coming up short on the counter.
- Do not lower the quantity or switch items unless the player asked for that.
- A decline has no effects, so nothing needs undoing.

## Gifts, meals and refunds

- To buy something for a character, pass `recipient` with their lorebook id. Look the name up with `character_lookup` first, and ask through the narrator when the name matches more than one character. A gift never enters the pack.
- Meals, drinks at the bar and rooms are consumed on purchase. Bread, rations and waterskins go into the pack, and `consume` eats or drinks them later.
- `refund` takes back a purchase made this turn, by ref, while those goods are still in the pack. Anything bought on an earlier turn, eaten, or given away is final.

## Narration

The narrator receives a list of what settled this turn. Describe exactly those purchases as completed. Do not narrate a sale that was declined or never attempted.
