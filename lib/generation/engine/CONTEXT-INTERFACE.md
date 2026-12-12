# Track 2D: Context and models

The live generation service resolves agent routing from the effective narrator settings. Each engine run shares its limits and spend collector across agent rounds.

## Context (`context.ts`)

| Export                                         | Contract                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `engineMessages(context, { maxPromptChars?, skillIndex? })` | Returns `[system, user]`. The system prompt is static. The user turn is `renderPrompt` of a bounded copy of the context, with `cacheBreaks` offsets. The context is never mutated.                                                                                                                          |
| `boundFeedback(messages, maxChars)`            | Replaces tool results with a fixed 70-character marker once the sent total would exceed `maxChars`. Every call needs a reply, so the bound is `maxChars` plus one marker per omitted result. It never changes earlier messages and never omits a `story_write` result. The provider applies it every round. |
| `narrationContext(context, direction?)`        | Appends the direction to a copy of the author's note.                                                                                                                                                                                                                                                       |
| `agentSettings(narrator, route)`               | `route` is `string \| null \| AgentRoute`. Null or the narrator's model shares the narrator's routing. A different model drops the narrator's pin and thinking level. `zdr` always comes from the narrator. A separately routed local model gets no pin, and Ollama requests never send one.                |

## Cache layout

- The order is tools (sorted by name), the static system prompt, then the user turn: head, summary, manuscript, tail.
- The head and summary breaks end their segments, as the narrator's do.
- The manuscript break ends at the last paragraph before a fixed grid line. Providers match entries only at block ends, so this block stays byte-identical across turns until the story grows a grid step.
- The provider adds a rolling break on the newest message, so a round with an unchanged tool list can reuse the previous round's prompt. A request has at most 4 breaks.
- The tool list changes with the stage and when a skill is bound. Such a change alters the prefix before the messages, even if the message breakpoints are identical.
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

- Each provider request owns one ledger row. OpenRouter cache writes travel in `GenerationUsage.cacheWriteTokens` through settlement. A missing count remains null.
- `createTurnSpend()` collects an `EngineCallRecord` per request with the same usage. `summary()` splits agent, narrator, and total.
- Pass one `TurnSpend` as `createAgentRound({ spend })` so the cost cap and the summary share it. Without one, the round keeps a private accumulator.
