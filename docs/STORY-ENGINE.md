# Programmable story turns

Enable one story with MCP `update_story` using `{"storyId":"…","features":{"engine":{"enabled":true,"agentModelId":"ollama:director"}}}`. Read it back with `story_map`. The default agent model follows the effective narrator model, including a model or profile picked for this take. Set the model to null to restore that default. Setting only `enabled` retains a previously chosen model. Old stories default to direct narration. The existing narrator settings, story context, and retention floor still apply.

## Turn contract

- The web and native clients start, subscribe to, and stop the same server-owned run. Send a fresh `turnId` per user intent and reuse it on transport retries. Migration 0035 adds a story-scoped receipt claimed before the player action or provider calls. Replaying a claimed token returns a conflict, including after restart or undo. A request that omits the token represents a fresh intent.
- The agent gets a new transcript per run. Input tools may run before `story.write` (wire name `story_write`). Its optional direction augments the narrator’s prompt for that call. Only narrator events reach subscribers. The agent gets the resulting prose as tool feedback and may use output tools before finishing. The loop allows three rounds per stage, four calls per round, and one narration. Each agent request has a 90-second provider deadline and requests at most 1,024 completion tokens. Feedback longer than 16,384 characters is marked and truncated in the transcript.
- A tool-free answer, exhausted agent budget, or optional agent failure before narration enters the same gated narrator callback as a directed write. A failed narrator is never retried within the run. Stop cancels either provider. The single finish path checks final module requirements before publishing surviving prose, including on Stop and mid-stream narrator errors. A failed requirement discards the passage and its effects. Rolling recap runs after publication. First-party observations and fallback are described below. Disconnecting a client only detaches its subscription.
- A process restart loses in-flight text and temporary tool history. Refresh the story to recover its committed action or passage. Continue with a fresh token when prose is missing. The receipt prevents spending or publishing again under the old token.
- Each provider round has its own ledger row. Agent rows use the turn’s request kind and subject slot, including the original slot on Retry. The narrator row links directly to the passage. For an engine run the prospective passage ID is the run ID, and a new slot shares that ID. The terminal frame identifies what actually committed.

## Runtime ownership

The generation service reserves the story and claims its turn token. For an opted-in story the receipt transaction takes a shared story lock and resolves enabled installations in dependency order. Module writes take an exclusive story lock and refuse during a reservation or run. A committed installation change publishes a story-scoped sync event. Both duplication modes copy installations. Full duplication also copies effects for the active passages and remaps entity addresses.

The live run opens one state overlay and a fresh skill session. The opening agent prompt includes the skill index. Each round offers only its current stage and grants. Loading a module adds its tools to subsequent rounds. Tool lists are part of the provider cache prefix, so a new binding or stage can miss the cache. The unchanged narrator prompt still uses the existing cache layout.

The server owns the handler registry, grant policy, state-field validation and invocation deadlines. The module manifest binds named handlers and declares the permissions each call needs. Script resources remain data. Runtime hooks subscribe to turn start, before and after narration, finish and module events. A required hook can enforce a prerequisite even when the agent declines all tools or exhausts its calls. Only the wrapped narrator writes prose, and only the live run publishes it.

At settlement, the server locks the story row before assigning the passage position or switching takes. The new entry, undo operation, narrator call link and engine effects commit in one transaction. A conflict rolls the transaction back, including any deactivation of a prior take. A terminal frame with a null entry ID tells clients to drop streamed text. Retry opens state before the newest slot. Undo, redo and take selection change which effects are visible. A fresh turn token starts a new calculation. A replayed token cannot open another provider request.

Agent rounds share a per-run spend collector with the narrator. Set `STORY_AGENT_MAX_COST_USD` to a non-negative number to stop starting agent requests once reported agent spend reaches that amount. Unpriced requests still count against the request ceiling. The cost cap applies between requests and leaves the narrator on its configured route. Migration 0038 adds nullable cache-write counts to the ledger for both roles.

## First-party features

Engine turns offer `story_observation_context` and `story_observe` after narration when automatic cards, Living World or atmosphere need work. The context tool returns passage-specific card and NPC inputs. The observation tool accepts the enabled sections and the server validates them against the passage that will publish. Card creation and revisions settle before the world patch, so a newly created character can receive its first thought and memory in the same scene. Settings continue to govern eligible cards, characters, cadence and auto tint. The agent uses the strictest retention requirement of its active jobs.

A successful observation commits with the passage. World and cards share one fallback decision. Atmosphere has its own. Missing, late or stale observations leave the corresponding work to its existing background provider after publication. The server logs the affected run, feature and reason. A stopped or interrupted narrator uses the surviving partial passage. An unpublished passage has no fallback work. Rolling recap keeps its own scheduler on every published turn.

When a turn has active installed modules, `character_lookup` searches the current story's enabled character cards by name in the pre-turn snapshot. It returns up to eight IDs and names, preferring exact matches. Retry excludes the outgoing take. The agent can pass an unambiguous ID to a module tool.

On a completed turn with a staged clock advance, a `turn.finish` hook with effective `world.read` receives the validated `event.payload.minutesElapsed`, including zero. Missing clock advances, Stop and failures omit the field. If a finish hook consumes this input, a world commit conflict rolls back the passage and module effects together. A fresh retry recalculates from the state before that slot.

Story library snapshots read version, count and tint together. Full and delta responses give native clients a cursor from the start of the read with one millisecond of overlap. A write assigned an older timestamp that commits after the snapshot can still miss a later time-based delta. Both clients use the returned ID list for deletion detection. A full library read recovers such a change.

## Phase 4 integration points

- Module scripts run in the QuickJS sandbox in `lib/generation/engine/sandbox` when the server sets `STORY_MODULE_SCRIPTS=quickjs`. Its README holds the author contract and limits. The live run retains ownership of streaming, cancellation, and the database transaction.
- MCP authoring tools should use the validated installation service in `lib/generation/engine/modules/service.ts`. It serializes writes, checks dependencies and publishes sync. The service also exposes resolution issues for authors.
- Pilot packages can use the production HTTP fixture in `tests/integration/module-turn.e2e.ts` to exercise installation, discovery, a required operation, replay and take history with a controlled local model. After building the app, point `DRAFT_ZERO_TEST_DATABASE_URL` at a throwaway database ending in `_test` and run `bun test ./tests/integration/module-turn.e2e.ts`.
