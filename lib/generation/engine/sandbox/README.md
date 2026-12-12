# Module script sandbox

Module scripts run in QuickJS compiled to WebAssembly, inside worker threads the server owns. The runtime in [`../runtime`](../runtime/README.md) calls the sandbox through `ScriptHost`. It applies a script's ops and events through the same transaction and permission checks as a builtin's.

## Enabling

| Setting                        | Effect                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `STORY_MODULE_SCRIPTS=quickjs` | The live run opens a host when an active module declares a script.                                     |
| Unset, or any other value      | No host. Script tools and hooks stay unbound (`script_unavailable`). A required one blocks its module. |
| Engine fails to start          | Logged. The run gets no host, which fails closed the same way.                                         |

`openScriptHost({ seed, clock, env? })` is the opt-in factory. The live run and diagnostics share it. `createScriptSandbox` skips the switch, for tests.

## Writing a script

A script is a `text/plain` resource. It declares one synchronous top-level `function run(input)`. Imports, exports, CommonJS, and `async` are not supported.

```json
{
  "resources": [
    { "path": "lantern.js", "mediaType": "text/plain", "content": "…" }
  ],
  "scripts": [
    {
      "id": "lantern",
      "runtime": "javascript",
      "entry": "lantern.js",
      "permissions": ["state.read", "state.write", "events.emit"]
    }
  ],
  "state": [
    {
      "key": "oil",
      "scope": "module",
      "schema": { "type": "integer", "minimum": 0 }
    }
  ],
  "tools": [
    {
      "name": "light",
      "description": "Light the lantern if it has oil.",
      "stages": ["input"],
      "parameters": {
        "type": "object",
        "properties": {},
        "additionalProperties": false
      },
      "permissions": ["state.read", "state.write", "events.emit"],
      "handler": { "kind": "script", "script": "lantern" }
    }
  ]
}
```

```js
function run(input) {
  const cell = input.state.find((c) => c.address.key === "oil")
  const oil = cell ? cell.value : 3
  if (oil === 0) return JSON.stringify({ declined: "The lantern is dry." })
  return {
    result: JSON.stringify({ oil: oil - 1, flicker: Math.random() < 0.25 }),
    ops: [
      { type: "set", address: { scope: "module", key: "oil" }, value: oil - 1 },
    ],
    events: [{ topic: "lantern.lit", payload: { oil: oil - 1 } }],
  }
}
```

### Input

| Field      | Contents                                                                            |
| ---------- | ----------------------------------------------------------------------------------- |
| `moduleId` | The module's id.                                                                    |
| `script`   | The script's id.                                                                    |
| `args`     | The tool call's arguments, or the hook's `arguments`.                               |
| `state`    | The cells the module can read, as `{ address, value }`. Empty without `state.read`. |
| `event`    | For a hook, `{ name, topic?, from?, payload? }`. Absent for a tool call.            |
| `passage`  | The narrated passage, for `turn.afterWrite` and `turn.finish`. Absent otherwise.    |

### Output

Return a string, which becomes `{ result }`, or an object.

| Field    | Contents                                                                                            |
| -------- | --------------------------------------------------------------------------------------------------- |
| `result` | Text for the agent, or a hook's narrator direction with `narration.direct`.                         |
| `ops`    | State ops, `{ type: "set", address, value }` or `{ type: "delete", address }`. Needs `state.write`. |
| `events` | `{ topic, payload? }` sent to subscribers. Needs `events.emit`.                                     |

- A business decline returns `result: JSON.stringify({ declined: reason })` with no ops or events.
- A thrown error, a timeout, or an invalid outcome fails the call. A tool call's failure reaches the agent as `{ "error": … }`. A required hook's failure fails the turn.
- Any failure discards all of the call's ops and events.

### Determinism

- `Math.random()` is seeded by the run id, module, script, and how many times the run has called that script.
- `Date.now()` and `new Date()` return the run's start time.
- `eval`, `Function`, and the generator and async function constructors throw `EvalError`.
- Each call starts from a fresh engine, so globals never carry over.

## Limits

| Limit                        | Default     | On breach                         |
| ---------------------------- | ----------- | --------------------------------- |
| Guest time, compile included | 100 ms      | "The script ran out of time."     |
| Host kill after              | 250 ms      | Worker terminated, same message   |
| Waiting calls per process    | 16          | "The script sandbox is busy."     |
| Heap                         | 16 MiB      | "The script ran out of memory."   |
| Stack                        | 256 KiB     | "The script recursed too deeply." |
| Input JSON                   | 256 KiB     | Refused before the call           |
| Output JSON                  | 64 Ki chars | Refused before it is copied out   |
| `result`                     | 8,000 chars | Invalid outcome                   |
| `ops`                        | 64          | Invalid outcome                   |
| `events`                     | 16          | Invalid outcome                   |

The runtime's own caps still apply on top: 16 events of 2 KiB per turn, nested 2 deep, 32 hook runs, and a 5-second hook deadline.

## Isolation

- Guest code sees only the JavaScript language. It has no `require`, `import`, `fetch`, timers, `process`, `console`, or `WebAssembly`.
- The worker starts with an empty environment, so it holds no secrets even outside the guest.
- Input and output cross as one JSON string each. The host parses the output and validates it before the runtime sees it.
- The server's event loop never runs guest code. Stop terminates the worker running the call and rejects at once. A replacement worker starts on demand.

## Known limits

- Two workers serve the whole process. They take waiting calls in arrival order. The 16 waiting slots absorb short bursts while limiting queued input JSON to 4 MiB at the default input limit. When all waiting slots are full, a new call is refused before execution, so it produces no ops or events. Stop frees a waiting slot immediately. A call's deadline starts when a worker is ready to execute it.
- A worker's WebAssembly memory grows to its peak and does not shrink until the worker is killed.
- The first call after a kill pays a worker start, which loads the engine, in tens of milliseconds.
- `next build` cannot bundle the engine, so `next.config.ts` lists both QuickJS packages in `serverExternalPackages`. Turbopack bundles `worker.mjs` itself as a worker chunk.

### Worker memory observation

On macOS arm64 with Node 26.10.0 and the default sandbox limits, both warmed workers started with 16 MiB of WebAssembly memory each. Each worker ran 100 calls that allocated and filled a 1 MiB array, 100 at 8 MiB, and 10,000 at 14 MiB. Each WebAssembly memory grew to 19.25 MiB during the 14 MiB calls and stayed there. Process RSS still climbed, from 54 MiB after warmup to 187 MiB at the end. Aborting both workers brought RSS to 149 MiB. Both replacements started with 16 MiB of WebAssembly memory and accepted new calls. These are measurements from one run. Process RSS includes memory outside WebAssembly.
