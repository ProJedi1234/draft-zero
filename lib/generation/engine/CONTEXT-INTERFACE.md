# Track 2D: Context and models

Phase 3 wires these into `lib/generation/live.ts` and `lib/services/generation.ts`. The current call sites compile and behave the same with the defaults.

## Context (`context.ts`)

| Export                                         | Contract                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `engineMessages(context, { maxPromptChars? })` | Returns `[system, user]`. The system prompt is static. The user turn is `renderPrompt` of a bounded copy of the context, with `cacheBreaks` offsets. The context is never mutated.                                                                                                                          |
| `boundFeedback(messages, maxChars)`            | Replaces tool results with a fixed 70-character marker once the sent total would exceed `maxChars`. Every call needs a reply, so the bound is `maxChars` plus one marker per omitted result. It never changes earlier messages and never omits a `story_write` result. The provider applies it every round. |
| `narrationContext(context, direction?)`        | Appends the direction to a copy of the author's note.                                                                                                                                                                                                                                                       |
| `agentSettings(narrator, route)`               | `route` is `string \| null \| AgentRoute`. Null or the narrator's model shares the narrator's routing. A different model drops the narrator's pin and thinking level. `zdr` always comes from the narrator. A separately routed local model gets no pin, and Ollama requests never send one.                |

## Cache layout

- The order is tools (sorted by name), the static system prompt, then the user turn: head, summary, manuscript, tail.
- The head and summary breaks end their segments, as the narrator's do.
- The manuscript break ends at the last paragraph before a fixed grid line. Providers match entries only at block ends, so this block stays byte-identical across turns until the story grows a grid step.
- The provider adds a rolling break on the newest message, so a round with an unchanged tool list reads the previous round's whole prompt. A request has at most 4 breaks.
- Session id defaults to the story id, so sticky routing keeps one upstream cache across turns.
- Ollama receives plain strings and ignores breaks.

## Limits (`limits.ts`)

The provider checks `engineLimits(options.limits)` before it opens a ledger row. A refusal throws `EngineLimitError`, a plain `Error`, so `turn.ts` falls back to narration.

| Limit                                                  | Default |
| ------------------------------------------------------ | ------- |
| `maxRequests` (agent requests per turn)                | 6       |
| `maxCompletionTokens` (ceiling on `options.maxTokens`) | 1,024   |
| `roundDeadlineMs`                                      | 90,000  |
| `maxPromptChars` (system plus user turn)               | 96,000  |
| `maxFeedbackChars` (cumulative tool feedback sent)     | 49,152  |
| `maxCostUsd` (priced agent spend per turn)             | null    |

Pass the same `maxPromptChars` to `engineMessages` and to `createAgentRound`. A fixed context larger than the limit is refused, and the turn falls back to narration.

## Usage (`usage.ts`)

- Each agent round still writes one ledger row with the same `settle` payload.
- `createTurnSpend()` collects an `EngineCallRecord` per request, including `cacheWriteTokens`, which the ledger has no column for. `summary()` splits agent, narrator, and total.
- Pass one `TurnSpend` as `createAgentRound({ spend })` so the cost cap and the summary share it. Without one, the round keeps a private accumulator.

## Phase 3 follow-ups

- Narrator rounds can be recorded with `role: "narrator"`, but `openRouterUsage` drops `promptTokensDetails.cacheWriteTokens`. Carrying it needs a change in `lib/generation/openrouter.ts`.
- `turn.ts` offers `story_write` only in the input stage. Changing the tool set between stages breaks the cached prefix, because tools come before messages. Skills bound mid-turn (#255) change it too. A stable tool list would keep the prefix, and the turn loop already refuses calls outside their stage.
- Persisting cache writes needs a ledger column, which belongs to storage.
