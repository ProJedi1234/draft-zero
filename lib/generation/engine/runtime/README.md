# Module runtime (phase 3)

The runtime turns a story's resolved modules into one run's tools, hooks, and staged state. It never writes to the database. The caller commits staged state with the passage.

## Wiring

```ts
const prepared = prepareModuleRuntime({ resolution }) // resolveStoryModules(storyId)
const state = await openEngineStateRun(db, { …, fields: prepared.stateFields })
const runtime = prepared.open({ state, storyId, runId, signal })
await runtime.start()
await runEngineTurn({ tools: runtime.tools, write: runtime.write(write), … }) // context gets runtime.index()
await runtime.finish({ status, passage })
if (runtime.readiness().ready) await state.commit(tx, anchor)
```

| Export                                                               | Contract                                                                                                                                                         |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepareModuleRuntime({ resolution, grants?, registry?, scripts? })` | Pure. Returns `modules`, `stateFields`, `issues`, and `open`. `grants` defaults to `DEFAULT_MODULE_GRANTS`; `registry` to `DEFAULT_BUILTINS`; `scripts` to none. |
| `runtime.tools()`                                                    | The 2C skill session's tools, filtered by each tool's condition and grants. Re-read every round.                                                                 |
| `runtime.start()`                                                    | Runs `turn.start` hooks.                                                                                                                                         |
| `runtime.write(write)`                                               | Runs `turn.beforeWrite` hooks, then `write`, then `turn.afterWrite` hooks. Use it for directed and fallback narration.                                           |
| `runtime.finish({ status, passage?, signal? })`                      | Stops new calls, runs `turn.finish` hooks, and seals. Idempotent. Never throws for a hook.                                                                       |
| `runtime.readiness()`                                                | `ready: false` until `finish` settles, and after any required hook failure.                                                                                      |
| `runtime.diagnostics()`                                              | Per-turn notes for logging.                                                                                                                                      |

## Adaptation

- Each module becomes one skill whose id is the module id, so wire names are `<moduleId>__<tool>`.
- The skill's instructions hold the description and, when they fit in 8,000 characters, every guide. Guides keep their skill ids as reference names. Each resource that is not a script entry becomes a reference named `file-<path slug>`, with `-2`, `-3`… on a clash, titled with its path.
- A tool binds when its builtin exists, its `config` parses, the builtin's `check` passes, and it lists every permission the builtin needs. A `when` condition also needs `state.read`. A script tool binds only with a `ScriptHost`.
- A hook binds when its target binds, it lists everything the target needs, and the run grants it. A lifecycle hook's tool must declare the hook's stage: `turn.start` and `turn.beforeWrite` run in `input`, and `turn.afterWrite` and `turn.finish` in `output`. An event subscriber runs in its emitter's stage.
- A required hook that cannot bind blocks its module (`required_hook_unbound`) and every module that depends on it. Anything else that cannot bind drops only that tool or hook, with an issue naming it.

## Permissions

Permissions only narrow. A tool's ceiling is what it lists, intersected with its script's list for a script handler. A hook's ceiling is its own list intersected with its target's and the grants. A hook never gains a permission from its target. `narration.direct` lets a `turn.beforeWrite` hook's text join the narrator direction, up to 500 characters each and 2,000 in all.

The effective `world.read` permission exposes the authoritative Living World clock advance as `event.payload.minutesElapsed` on a completed `turn.finish`. A zero-minute advance is valid. A hook should skip elapsed-time calculations when the field is absent. The published world patch and dependent state share one transaction.

## Builtins

| Name            | Needs                       | Config                      | Does                                                                |
| --------------- | --------------------------- | --------------------------- | ------------------------------------------------------------------- |
| `state.read`    | `state.read`                | `{ keys? }`                 | Returns the cells the module can see.                               |
| `state.set`     | `state.write`               | `{ key }`                   | Sets the key to the `value` argument (`entityId` for entity scope). |
| `state.delete`  | `state.read`, `state.write` | `{ key }`                   | Removes the key. Offered only while it has a value.                 |
| `state.adjust`  | `state.read`, `state.write` | `{ key, min?, max? }`       | Adds `by` to a numeric key and clamps it.                           |
| `events.emit`   | `events.emit`               | `{ topic }`                 | Sends the call's arguments to subscribers.                          |
| `resource.read` | none                        | `{ path }`                  | Returns one of the module's resources.                              |
| `dice.roll`     | none                        | `{ sides = 20, count = 1 }` | Rolls dice, seeded by run, module, and call id.                     |

Register more with `createBuiltinRegistry`. A builtin with `available` must need `state.read`. A builtin declines by throwing `BuiltinRefusal`.

## Effects

- Every tool call and lifecycle hook runs in its own `state.begin()` transaction. It commits only if the handler returns before its deadline or abort, and while the runtime is open. Otherwise none of its writes apply.
- Each execution is admitted again inside its transaction: stage, `when`, `available`, and grants. A call earlier in the same round can close a tool that the round offered.
- An event's subscribers run in child transactions of the emitting call. An optional subscriber's failure drops only its own writes. A required subscriber's failure discards the emitting call and throws `RequiredOperationError`.
- A turn emits at most 16 events, 2 KiB each, nested at most 2 deep, and runs at most 32 hooks. Each lifecycle hook has a 5-second deadline.
- After Stop, `turn.finish` hooks run and are checked, but their writes are discarded.

## Required hooks

A required hook fails closed. A refusal, timeout, exhausted budget, or unmet condition all count as failure. Failures in `turn.start`, `turn.beforeWrite`, or a required subscriber throw `RequiredOperationError` before any prose streams. Failures in `turn.afterWrite` or `turn.finish` make `readiness()` refuse. Readiness also refuses when narration started but ended before required `turn.afterWrite` hooks ran, and when required `turn.start` hooks never ran.

## Scripts

`ScriptHost.run` receives plain JSON (arguments, the module's readable cells, the event, the passage) and returns `{ result, ops?, events? }`. Its ops and events go through the same transaction and permission checks as a builtin's. Production passes the QuickJS sandbox from [`../sandbox`](../sandbox/README.md) when `STORY_MODULE_SCRIPTS=quickjs`. Otherwise it passes no host, so script tools and hooks stay unbound and are reported as `script_unavailable`.
