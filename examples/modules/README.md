# Reference story modules

Three installable modules that show what a story module can own. Each folder packs into one manifest that `installModule` accepts. They work alone or together.

| Module          | Owns                                                                   | State                                                                          | Talks to                                                 |
| --------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------- |
| `economy`       | Purse, pack, purchases, refunds, income                                | `purse`, `holdings` (story); `gifted` (entity); `ledger`, `receipts` (private) | Emits `economy.purchased`, `economy.consumed`            |
| `physiology`    | Hunger, thirst, fatigue, warmth, surroundings                          | `body`, `environment` (story)                                                  | Hears both economy topics; reads finish `minutesElapsed` |
| `relationships` | Trust, affection, gifts and the last notable moment for each character | `bond` (entity, keyed by lorebook id)                                          | Hears `economy.purchased` gifts                          |

## Requirements

- The story has the programmable engine enabled. See [the turn contract](../../docs/STORY-ENGINE.md).
- The server runs module scripts: `STORY_MODULE_SCRIPTS=quickjs`. Without it each module still installs and activates, but only its builtin tools bind (`price_list`, `set_surroundings`, `bonds`). Every script tool and hook reports `script_unavailable`.
- Physiology moves time only when the Living World reports `minutesElapsed` for a completed turn and the run grants `world.read`. Otherwise needs stay put.
- Relationships and gifts take lorebook ids. The agent turns names into ids with `character_lookup`.

## Install

```sh
bun examples/modules/pack.ts examples/modules/economy > economy.json
```

The pack step validates the result with the same schema the install service uses and prints every problem it finds. Install the JSON with the module authoring tools, or from code:

```ts
import { packModule } from "@/examples/modules/pack"
import { installModule } from "@/lib/generation/engine/modules/service"

await installModule(
  { storyId, manifest: packModule("examples/modules/economy") },
  ctx
)
```

## Editing a module

- `module.json` is a manifest. A skill or resource may name a `file` instead of inlining its text.
- Prices, nourishment, rates and relationship steps live in `catalog.json`, `rates.json` and `interactions.json`. A script reads them through a `/* @resource <path> */ null` marker, which packing replaces with the file's JSON. Edit the data, repack, and call `updateModule`.
- Scripts are plain JavaScript that declare a synchronous `function run(input)`, with no imports, exports or `async`. `input` holds `moduleId`, `script`, `args`, the readable `state` cells, and `event` and `passage` when they apply. Return `{ result, ops?, events? }`.
- A business decline is a normal return: `result` is `{"declined": reason}` and there are no ops or events.
- Keep state keys and schemas compatible with stored values. Add a key for an incompatible change.

## Behaviour

### Purchases

- `purchase` takes an agent-chosen `ref`. Refs are normalised to lowercase words joined by hyphens.
- The same ref with the same item, quantity and recipient returns `duplicate: true` and the original transaction. Nothing is charged again, so retrying a call after a timeout is safe.
- The same ref with different arguments returns `declined: "ref_reused"`. A genuinely separate purchase needs a new ref.
- A gift records itself as `gifted` on the recipient's entity. A recipient that is not a live lorebook card, such as a bare name, fails that write, so nothing is charged and no event is sent.
- The ledger keeps the 24 most recent transactions. A ref older than that can be used again.
- A short purse returns `declined: "insufficient_funds"` with the total and the purse. Nothing changes and no event is sent.
- `receive` follows the same ref rules, comparing the amount and source.
- `refund` takes back a purchase made this turn while the goods are still in the pack. A second refund of the same ref pays nothing. Eating that kind of item first makes the purchase final. The narrator hears a refunded purchase as returned.
- Every settled purchase is listed for the narrator before it writes. The list clears at the start of the next turn.

### Retry, undo and replay

Module state commits with its passage. A retry opens the state from before the slot it replaces, so it charges once for the new take. Undo, redo and choosing a take change which purchases are visible. A replayed turn token never runs the agent again.

### Cross-module effects

Each subscriber runs in a child transaction of the call that emitted the event. A subscriber failure drops only its own writes. The purchase stands, and the failure appears in the run's diagnostics.

- A meal, a drink at the bar, or `consume` moves each need by at most 60 per event, whatever the payload says. A meal bought for another character feeds nobody.
- A gift raises the recipient's affection by 2 plus a quarter of what it cost (rounded down), at most 10, and counts the gift.
- `record` moves trust and affection by a fixed amount per kind of interaction, at most 15 per call.

### Time

`turn.finish` runs once per turn, and its writes commit only with a completed passage. One passage therefore counts its minutes once. An absent or zero `minutesElapsed`, a Stop and a failure all leave the body unchanged. Elapsed time is capped at two days per turn. Needs keep two decimals, so many short turns add up. The module keeps no clock of its own.

## Limits to design around

- A turn allows 8 module tool calls, 4 per tool, and 3 loaded modules.
- A run stages at most 64 state operations and 32 KiB of effects.
- Events carry at most 2 KiB, nest at most 2 deep, and a turn sends at most 16.

## Tests

- `bun test examples/modules` runs the deterministic scenarios against the module runtime with the QuickJS sandbox.
- `tests/integration/pilot-modules.e2e.ts` drives the same modules through the production HTTP server and the QuickJS host with a controlled local model. Build first, then point `DRAFT_ZERO_TEST_DATABASE_URL` at a throwaway database whose name ends in `_test`.
