# Engine skills (track 2C)

Skills give the story agent optional instructions and tools that it loads on demand. This directory holds discovery, lazy documents, activation and tool binding. It holds no persistence and no live wiring.

## Interface

| Export                                            | Role                                                                                                                        |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `createSkillCatalog(descriptors)`                 | Validates plain `SkillDescriptor[]` and freezes them. Throws `SkillCatalogError` on a bad id, name, stage, limit or schema. |
| `createSkillSession({ catalog, grants, limits })` | Holds one turn's activations. Create one per run.                                                                           |
| `session.tools`                                   | Pass as `runEngineTurn({ tools: session.tools })`. The loop re-reads it every round.                                        |
| `session.index()`                                 | Compact listing of loadable skills for the agent's opening context. Empty when none are visible.                            |
| `session.active()`                                | Skill ids in activation order.                                                                                              |

## Descriptor

- `instructions` and each `references[].load` are loaders taking `{ signal }`. They run only when the agent asks.
- `tools[].parameters` is a JSON Schema subset (`schema.ts`). The provider sees the same schema the validator enforces. Strings and arrays need `maxLength` or `maxItems`, a string `enum` takes no length limits, and every object must set `additionalProperties: false`. The catalog copies and freezes descriptor data, so later edits to the input have no effect.
- `tools[].execute(args, { stage, signal, passage, callId, skillId })` receives validated arguments. Bind story and run services in the closure. A handler must never publish a passage.
- `permissions` on a skill hide it unless every one is granted. `permissions` on a tool withhold only that tool, and the load result names it.

## Turn behaviour

- Meta tools are `skill_search`, `skill_load`, and `skill_reference`. The last one appears only once a loaded skill has references.
- A bound tool's wire name is `<skillId>__<tool>`.
- Tools bind when `skill_load` succeeds. They become callable on the next round, because each round dispatches only what it offered.
- A tool is offered only in its declared stages.
- A failed instruction load activates nothing.
- Default limits are 3 active skills, 8 skill-tool executions per turn, 4 calls per tool, and a 10 s deadline per call or document. Documents are capped at 12,000 characters, and search returns at most 6 results. A tool's own `limits` can only tighten its bounds. An exhausted tool drops out of the next round's offer.
- Invalid arguments, timeouts and limits return `{"error": …}` to the agent. `RequiredOperationError` and the turn's abort propagate.
- Sessions share nothing, so activations and call counts end with the turn.

## Integration (phase 3)

- Adapt each enabled module (2B) into `SkillDescriptor`s and build one catalog per resolved module set.
- Create a session per run with that turn's grants.
- Append `session.index()` to the context from 2D.
- Pass `session.tools` to `runEngineTurn`, alongside any fixed tools: `() => [...fixed, ...session.tools()]`.
- Composition still owns required operations through the wrapped `write` callback.
