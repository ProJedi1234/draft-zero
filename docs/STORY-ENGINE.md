# Programmable story turns

Enable one story with MCP `update_story` using `{"storyId":"…","features":{"engine":{"enabled":true,"agentModelId":"ollama:director"}}}`. Read it back with `story_map`. The default agent model follows the effective narrator model, including a model or profile picked for this take. Set the model to null to restore that default. Setting only `enabled` retains a previously chosen model. Old stories default to direct narration. The existing narrator settings, story context, and retention floor still apply.

## Turn contract

- The web and native clients start, subscribe to, and stop the same server-owned run. Send a fresh `turnId` per user intent and reuse it on transport retries. Migration 0035 adds a story-scoped receipt claimed before the player action or provider calls. Replaying a claimed token returns a conflict, including after restart or undo. A request that omits the token represents a fresh intent.
- The agent gets a new transcript per run. Input tools may run before `story.write` (wire name `story_write`). Its optional direction augments the narrator’s prompt for that call. Only the narrator streams prose. Engine turns also send progress updates on the generation subscription. The agent gets the resulting prose as tool feedback and may use output tools before finishing. The loop allows three rounds per stage, four calls per round, and one narration. Each agent request has a 90-second provider deadline and requests at most 1,024 completion tokens. Feedback longer than 16,384 characters is marked and truncated in the transcript.
- A tool-free answer, exhausted agent budget, or optional agent failure before narration enters the same gated narrator callback as a directed write. A failed narrator is never retried within the run. Stop cancels either provider. The single finish path checks final module requirements before publishing surviving prose, including on Stop and mid-stream narrator errors. A failed requirement discards the passage and its effects. Rolling recap runs after publication. First-party observations and fallback are described below. Disconnecting a client only detaches its subscription.
- A process restart loses in-flight text and temporary tool history. Refresh the story to recover its committed action or passage. Continue with a fresh token when prose is missing. The receipt prevents spending or publishing again under the old token.
- Each provider round has its own ledger row. Agent rows use the turn’s request kind and subject slot, including the original slot on Retry. Migration 0039 marks them `role = 'agent'` and stamps `run_id`. The narrator row links directly to the passage. For an engine run the prospective passage ID is the run ID, and a new slot shares that ID. The terminal frame identifies what actually committed.
- The story ledger files agent rows on their own **Agent** line under Story, whatever the turn's kind, so a retry's agent rounds are not counted as re-rolls. Per-turn bars add an agent segment for the slot. A passage's cost chip and the native `perEntry` sparkline add the take's agent rounds by `run_id`. Agent rows written before 0039 have no run id, so their passages show only the narrator's cost.
- When an engine turn's observation succeeds, the agent does the world and card work that background passes would otherwise do. That spend stays on the Agent line rather than Memory.

## Turn details on the web

The line below a passage expands to show context reads, tools, hooks, narration, and failures. **Show names and timing** adds the agent rounds, exact call names, start offsets, durations, and time to first prose. In the Story inspector, **Turn details** chooses Summary, Expanded, or Failures only for this browser. The existing passage changes remain visible in every mode.

Engine runs include optional `progress` in the `run` snapshot. Each `turn-step` event replaces one step by index, so a nested hook can finish before the tool that triggered it. On reconnect, replace the local list with the snapshot. The normal `end` frame supplies the status and saved passage ID. Older clients ignore the additions.

`GET /api/stories/:id/engine` returns settled `recentTurns` from the same eight-turn memory window as MCP. A failed turn can appear under the writer’s action even when no prose survives. A failed Continue or Retry has no new entry and appears at the end of the manuscript while it is the latest engine turn. Older failures without an entry are grouped under **Earlier failed turns**. Restarting the server clears these details. The server builds short results from known fields and outcomes. Raw tool inputs, output text, prompts, and script errors stay out of the progress data.

## Runtime ownership

The generation service reserves the story and claims its turn token. For an opted-in story the receipt transaction takes a shared story lock and resolves enabled installations in dependency order. Module writes take an exclusive story lock and refuse during a reservation or run. A committed installation change publishes a story-scoped sync event. Both duplication modes copy installations. Full duplication also copies effects for the active passages and remaps entity addresses.

The live run opens one state overlay and a fresh skill session. The opening agent prompt includes the skill index. Each round offers only its current stage and grants. Loading a module adds its tools to subsequent rounds. Tool lists are part of the provider cache prefix, so a new binding or stage can miss the cache. The unchanged narrator prompt still uses the existing cache layout.

The server owns the handler registry, grant policy, state-field validation and invocation deadlines. The module manifest binds named handlers and declares the permissions each call needs. Script resources remain data. Runtime hooks subscribe to turn start, before and after narration, finish and module events. A required hook can enforce a prerequisite even when the agent declines all tools or exhausts its calls. Only the wrapped narrator writes prose, and only the live run publishes it.

At settlement, the server locks the story row before assigning the passage position or switching takes. The new entry, undo operation, narrator call link and engine effects commit in one transaction. A conflict rolls the transaction back, including any deactivation of a prior take. A terminal frame with a null entry ID tells clients to drop streamed text. Retry opens state before the newest slot. Undo, redo and take selection change which effects are visible. A fresh turn token starts a new calculation. A replayed token cannot open another provider request.

Agent rounds share a per-run spend collector with the narrator. Set `STORY_AGENT_MAX_COST_USD` to a non-negative number to stop starting agent requests once reported agent spend reaches that amount. Unpriced requests still count against the request ceiling. The cost cap applies between requests and leaves the narrator on its configured route. Migration 0038 adds nullable cache-write counts to the ledger for both roles. The story ledger, the usage page's model rows, a passage's cost chip and the MCP `usage` tool show cache reads and writes as token counts. They never price them, because `cost_usd` is the provider's billed figure and already includes the cache discount and write premium.

## First-party features

Engine turns offer `story_observation_context` and `story_observe` after narration when automatic cards, Living World or atmosphere need work. The context tool returns passage-specific card and NPC inputs. The observation tool accepts the enabled sections and the server validates them against the passage that will publish. Card creation and revisions settle before the world patch, so a newly created character can receive its first thought and memory in the same scene. Settings continue to govern eligible cards, characters, cadence and auto tint. The agent uses the strictest retention requirement of its active jobs.

If a previous passage still has cards or Living World work in flight, the next engine turn registers immediately and waits for that story’s queue before reading its narration and module inputs. Stop during this wait ends the run before its first provider request.

A successful observation commits with the passage. World and cards share one fallback decision. Atmosphere has its own. Missing, late or stale observations leave the corresponding work to its existing background provider after publication. The server logs the affected run, feature and reason. A stopped or interrupted narrator uses the surviving partial passage. An unpublished passage has no fallback work. Rolling recap keeps its own scheduler on every published turn.

When a turn has active installed modules, `character_lookup` searches the current story's enabled character cards by name in the pre-turn snapshot. It returns up to eight IDs and names, preferring exact matches. Retry excludes the outgoing take. The agent can pass an unambiguous ID to a module tool.

On a completed turn with a staged clock advance, a `turn.finish` hook with effective `world.read` receives the validated `event.payload.minutesElapsed`, including zero. Missing clock advances, Stop and failures omit the field. If a finish hook consumes this input, a world commit conflict rolls back the passage and module effects together. A fresh retry recalculates from the state before that slot.

Story library snapshots read version, count and tint together. Full and delta responses give native clients a cursor from the start of the read with one millisecond of overlap. A write assigned an older timestamp that commits after the snapshot can still miss a later time-based delta. Both clients use the returned ID list for deletion detection. A full library read recovers such a change.

## Phase 4 integration points

- Module scripts run in the QuickJS sandbox in `lib/generation/engine/sandbox` when the server sets `STORY_MODULE_SCRIPTS=quickjs`. Its README holds the author contract and limits. The live run retains ownership of streaming, cancellation, and the database transaction.
- MCP authoring is in place. See [Authoring over MCP](#authoring-over-mcp).
- Pilot packages can use the production HTTP fixture in `tests/integration/module-turn.e2e.ts` to exercise installation, discovery, a required operation, replay and take history with a controlled local model. After building the app, point `DRAFT_ZERO_TEST_DATABASE_URL` at a throwaway database ending in `_test` and run `bun test ./tests/integration/module-turn.e2e.ts`.
- `tests/integration/gameplay.e2e.ts` plays the reference modules on the same fixture: character lookup into a gift, the Living World clock against the body, and a synthetic 2,175-card imported story with the engine off and on. It prints fixed-provider timings and token counts, which measure engine overhead, not model quality.

## Authoring over MCP

The `/api/mcp` server exposes five module tools. Writes go through the module service, so they lock the story, refuse during a reservation or run, check dependencies, and publish sync. The reads and the dry run write nothing and call no model.

| Tool               | Does                                                                                                                                                                                                                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `modules`          | Lists installed modules, whether the engine is on, which modules a live turn binds, and every resolution, stored-row and binding issue. `moduleId` shows one module's tools with wire names, hooks, state and files. `full`, `file` and `skill` return the manifest or one body.                              |
| `engine_state`     | Returns live state cells for bound modules (100 at most, values over 2,000 JSON characters as a preview) and up to 8 recent turn traces per story. `position` adds that passage's committed effects and its agent and narrator ledger rounds.                                                                 |
| `test_module`      | Validates a candidate manifest and lists up to 12 problems with paths. Then it runs `turn.start`, up to 8 tool calls, a supplied narration through the write hooks, and `turn.finish` against an uncommitted state snapshot. It reports what `module_write` would refuse. Scripts run only with `runScripts`. |
| `module_write`     | Installs, updates, enables or disables a module, and returns whether it binds and its binding issues.                                                                                                                                                                                                         |
| `uninstall_module` | Removes a module. Its committed effects stay with their passages, and no turn reads them.                                                                                                                                                                                                                     |

Traces live in the server process (`lib/generation/engine/trace.ts`) and are lost on restart. A trace keeps module ids, issues, tool names with stage, timing and outcome, hook diagnostics, the terminal status, why publication was blocked, and the run's ledger row ids. It never keeps prompts, prose, tool arguments, tool results, or provider or tool error text. A call's outcome is `ok`, `invalid`, `refused`, `timeout` or `threw`. The tool reports it through the `failed` callback on its execute context, so a successful result whose text looks like `{"error":…}` stays `ok`. A tool that answers a refusal as text must call `failed`. A trace's passage is found by its run ID, so undo and take changes show up in `passage.live`.

While a run's trace is in memory, its passage's rounds are its ledger ids (`exact`). Otherwise the agent rows stamped with the passage's run ID and its narrator row are the rounds (`exact`). Agent rows from before migration 0039 carry no run ID. For those passages the rounds are the newest 200 agent-kind rows between the previous generated passage and this one (`window`), because runs on one story never overlap and the passage is written after the last round. In a window every row except the linked narrator is `unlinked`, since it may belong to an attempt that never published. `modules` reports `turnBlocked` when a required hook cannot bind, since every engine turn then fails before narration. The module list pages at 100 with `cursor`.

### Scripts in MCP

MCP uses production grants and opens its script host with the live turn's `openScriptHost`, through `openInspectionScripts` in `lib/generation/engine/modules/inspect.ts`. Every module tool reports `scripts`. Its value is `quickjs`, `off` when `STORY_MODULE_SCRIPTS` is not `quickjs`, or `unavailable` when the sandbox failed to start.

- `modules`, `engine_state` and the check after `module_write` bind scripts as a live turn would. Their host refuses to run, and these reads open no runtime anyway.
- `test_module` binds the same way. Without `runScripts`, every script tool and hook answers `Scripts did not run: this dry run did not opt in to running them.`
- `runScripts: true` runs scripts in a fresh host against the uncommitted snapshot, with the sandbox's limits and the dry run's 15-second deadline. The request's abort signal stops it. With scripts `off` or `unavailable`, the call is refused with the reason.
- A dry-run call step carries `failure` (`invalid`, `refused` or `timeout`) when its tool reported one.

`tests/integration/module-mcp-scripts.e2e.ts` drives these tools over production HTTP with the reference modules, with scripts off and on.
