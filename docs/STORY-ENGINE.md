# Programmable story turns

Enable one story with MCP `update_story` using `{"storyId":"…","features":{"engine":{"enabled":true,"agentModelId":"ollama:director"}}}`. Read it back with `story_map`. The default agent model follows the effective narrator model, including a model or profile picked for this take. Set the model to null to restore that default. Setting only `enabled` retains a previously chosen model. Old stories default to direct narration. The existing narrator settings, story context, and retention floor still apply.

## Turn contract

- The web and native clients start, subscribe to, and stop the same server-owned run. Send a fresh `turnId` per user intent and reuse it on transport retries. Migration 0035 adds a story-scoped receipt claimed before the player action or provider calls. Replaying a claimed token returns a conflict, including after restart or undo. A request that omits the token represents a fresh intent.
- The agent gets a new transcript per run. Input tools may run before `story.write` (wire name `story_write`). Its optional direction augments the narrator’s prompt for that call. Only narrator events reach subscribers. The agent gets the resulting prose as tool feedback and may use output tools before finishing. The loop allows three rounds per stage, four calls per round, and one narration. Each agent request has a 90-second provider deadline and requests at most 1,024 completion tokens. Feedback longer than 16,384 characters is marked and truncated in the transcript.
- A tool-free answer, exhausted budget, or optional agent failure before narration falls back to ordinary narration. A failed narrator is never retried within the run. Stop cancels either provider. The single finish path commits surviving prose on success, Stop, or error, then schedules the existing cards/world, summary, and atmosphere work once. Disconnecting a client only detaches its subscription.
- A process restart loses in-flight text and temporary tool history. Refresh the story to recover its committed action or passage. Continue with a fresh token when prose is missing. The receipt prevents spending or publishing again under the old token.
- Each provider round has its own ledger row. Agent rows use the turn’s request kind and subject slot, including the original slot on Retry. The narrator row links directly to the passage. For an engine run the prospective passage ID is the run ID, and a new slot shares that ID. The terminal frame identifies what actually committed.

## Parallel work after the foundation

Build each subsystem against the following boundaries. Compose them at the integration phase.

| Track | Owned implementation | Boundary to use |
| --- | --- | --- |
| 2A · Reversible state | New state service and storage | Key effects by story, run, passage, and variant group. Stage effects while tools execute. Join the passage transaction in `lib/db/entry-writes.ts` at integration. The terminal frame confirms publication. A start receipt proves only that a request was claimed. |
| 2B · Modules | New module manifest, installation, and activation service | Resolve enabled modules for a story into data for discovery and context assembly. The module service can be built and tested without importing the live run registry. |
| 2C · Skills and tools | New tool discovery and binding code | Return `EngineTool[]` from `lib/generation/engine/turn.ts`. Bind story/run services in handler closures. Declare input/output stages, validate arguments, and honor the abort signal. Tool IDs identify calls within one working transcript. |
| 2D · Context and models | `lib/generation/engine/context.ts`, provider adapters and model selection | Supply initial `AgentMessage[]`, a per-run `AgentRound` from `types.ts`, and the effective narrator context. Keep private tool/reasoning history and passage text out of persistent model settings. |

Composition owns required operations. A declined required tool throws `RequiredOperationError`. Wrap the `write` callback to check outstanding prerequisites before streaming the first byte. Both directed and fallback narration use this callback, so an unavailable agent cannot bypass an unfinished purchase or other mandatory operation. A tool handler must never publish a passage itself.
