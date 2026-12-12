# Story modules (track 2B)

A module is a validated, data-only manifest installed per story. This directory stores, validates, and resolves modules. It never runs module code, and it does not import the live run registry.

## Files

| File                | Holds                                                                                                                  |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `manifest.ts`       | `moduleManifest` zod schema, `MODULE_LIMITS`, `MODULE_PERMISSIONS`, `HOOK_EVENTS`. Isomorphic.                         |
| `version.ts`        | `parseVersion`, `satisfies`. Versions are `MAJOR.MINOR.PATCH`; ranges are `*`, `1.2.3`, `^1.2.3`, `~1.2.3`, `>=1.2.3`. |
| `resolve.ts`        | `resolveModules(installed)`, pure. Returns active manifests in dependency order plus issues.                           |
| `service.ts`        | Server-only service over the `story_modules` table.                                                                    |
| `service.schema.ts` | Service inputs.                                                                                                        |

## Manifest

- `schemaVersion: 1`, `id`, `version`, `name` (60 characters), `description`. Module and skill ids follow the 2C skill id rule: kebab case, at most 24 characters.
- `dependencies`: module id to range, at most 16, never itself
- `permissions`: the grant ceiling. Tools, hooks, and scripts may list only permissions the module declares.
- `resources`: up to 32 inline files (`text/markdown`, `text/plain`, `application/json`), 64 KiB each, relative paths with no dot segments. JSON must parse.
- `skills`: `{ id, name (60 characters), description, markdown }`, 32 KiB each. Resources and skills share a 256 KiB total.
- `tools`: `{ name, description, stages: ["input" | "output"], parameters, permissions, handler }`. Names are snake case with single underscores, at most 32 characters. `parameters` must pass 2C's `schemaProblem` (closed objects, bounded strings and arrays) and fit in 8 KiB, so any installed module adapts into `createSkillCatalog` without a `SkillCatalogError`. `handler` is `{ kind: "builtin", name }` or `{ kind: "script", script }`. `story_write` is reserved.
- `hooks`: `{ id, event, target: { kind: "script", script } | { kind: "tool", tool }, permissions }`. Events are `turn.start`, `turn.beforeWrite`, `turn.afterWrite`, `turn.finish`.
- `scripts`: `{ id, runtime: "javascript", entry (a resource path), permissions }`. Declared only.

Every object is strict, so an unknown key fails validation.

## Service

All take `(input, ctx)` and return `ServiceResult`.

| Function                         | Input                                             | Refuses with                                                                      |
| -------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------- |
| `listModules`                    | `{ storyId }`                                     | `not_found` story                                                                 |
| `installModule`                  | `{ storyId, manifest, enabled = true }`           | `conflict` if installed already or the result would not resolve                   |
| `updateModule`                   | `{ storyId, manifest }`, same id, keeps `enabled` | `not_found` module, `conflict` if a dependent's range breaks                      |
| `enableModule` / `disableModule` | `{ storyId, moduleId }`                           | `not_found`, `conflict` if a dependency is unmet or an enabled dependent needs it |
| `uninstallModule`                | `{ storyId, moduleId }`                           | `not_found`, `conflict` if an enabled dependent needs it                          |

Writes lock the story row, so concurrent changes to one story serialize. A write is refused when it adds a resolution issue that the current state does not already have, so a broken stored row never blocks its own repair.

## Resolved packages (phase 3 entry point)

```ts
resolveStoryModules(storyId, tx?): Promise<{ active: ModuleManifest[]; issues: ModuleIssue[] }>
```

- `active` lists enabled modules whose dependencies are installed, enabled, in range, active, and acyclic. Each module follows its dependencies. The order is depth-first from enabled ids in sorted order, so it is stable for a given state.
- Tool names are unique across `active`. On a clash the first module in order keeps the name and the other is reported as `tool_conflict`.
- `issues` explains each enabled module that did not activate, and every stored row that no longer validates (`invalid_manifest`), enabled or not.
- Pass a transaction handle to read inside the caller's transaction. Several reads share one snapshot only under REPEATABLE READ.

## Left for phase 3

- Snapshot `resolveStoryModules` at run start and adapt each active module into 2C `SkillDescriptor`s. Map `builtin` handler names there. 2C needs a 1-200 character `summary`, so fall back to `name` when a description is empty.
- Drop the cross-module `tool_conflict` rule if the adapter namespaces tools by skill id (`<skillId>__<tool>`), since the names then cannot clash.
- Decide whether module writes are refused during a run (`refuseDuringRun`).
- Publish a sync event when a client first reads modules. Nothing is published today.
- Copy modules in story duplication.
- Add routes, MCP tools, and UI.
