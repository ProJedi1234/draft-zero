import { describe, expect, test } from "bun:test"

import { createSkillCatalog } from "../skills"
import { fullManifestFixture, manifestFixture } from "./fixtures"
import { MODULE_LIMITS, moduleManifest } from "./manifest"
import { satisfies } from "./version"

function firstIssue(input: unknown): string | undefined {
  const parsed = moduleManifest.safeParse(input)
  return parsed.success ? undefined : parsed.error.issues[0]?.message
}

describe("moduleManifest", () => {
  test("accepts a manifest using every declaration and fills defaults", () => {
    const parsed = moduleManifest.parse(fullManifestFixture())
    expect(parsed.tools[0].handler).toEqual({ kind: "script", script: "count" })
    expect(moduleManifest.parse(manifestFixture())).toMatchObject({
      description: "",
      dependencies: {},
      permissions: [],
      skills: [],
    })
  })

  test("rejects unknown keys, so code cannot hide in a manifest", () => {
    expect(
      moduleManifest.safeParse({ ...manifestFixture(), run: "x" }).success
    ).toBe(false)
    const full = fullManifestFixture()
    full.scripts![0] = {
      ...full.scripts![0],
      source: "process.exit()",
    } as never
    expect(moduleManifest.safeParse(full).success).toBe(false)
  })

  test.each([
    [
      { id: "Bad Id" },
      "A module id is lowercase letters and digits in words joined by single hyphens.",
    ],
    [{ version: "1.2" }, "Use a MAJOR.MINOR.PATCH version."],
    [
      { dependencies: { x: "latest" } },
      "Use *, 1.2.3, ^1.2.3, ~1.2.3, or >=1.2.3.",
    ],
    [{ dependencies: { inventory: "*" } }, "A module cannot depend on itself."],
  ])("rejects %j", (patch, message) => {
    expect(firstIssue(manifestFixture(patch))).toBe(message)
  })

  test("rejects a resource path that escapes the module", () => {
    for (const path of ["../etc/passwd", "/abs", "a/../b", ".hidden"])
      expect(
        firstIssue(
          manifestFixture({
            resources: [{ path, mediaType: "text/plain", content: "" }],
          })
        )
      ).toBe(
        "A resource path is relative, uses / between parts, and never starts a part with a dot."
      )
  })

  test("bounds resource and skill sizes", () => {
    const big = "x".repeat(MODULE_LIMITS.resourceBytes + 1)
    expect(
      firstIssue(
        manifestFixture({
          resources: [{ path: "a", mediaType: "text/plain", content: big }],
        })
      )
    ).toBe("A resource must fit in 64 KiB.")
    const chunk = "x".repeat(MODULE_LIMITS.resourceBytes)
    expect(
      firstIssue(
        manifestFixture({
          resources: [0, 1, 2, 3, 4].map((i) => ({
            path: `r${i}`,
            mediaType: "text/plain" as const,
            content: chunk,
          })),
        })
      )
    ).toBe("Resources and skills together must fit in 256 KiB.")
    expect(
      firstIssue(
        manifestFixture({
          resources: [
            { path: "a.json", mediaType: "application/json", content: "{" },
          ],
        })
      )
    ).toBe("A JSON resource must parse.")
  })

  test("requires declared permissions and declared targets", () => {
    const tool = fullManifestFixture()
    tool.tools![0].permissions = ["lore.write"]
    expect(firstIssue(tool)).toBe(
      "Permission lore.write is not declared by the module."
    )

    const script = fullManifestFixture()
    script.scripts![0].entry = "scripts/missing.js"
    expect(firstIssue(script)).toBe(
      "Script entry scripts/missing.js is not a resource."
    )

    const hook = fullManifestFixture()
    hook.hooks![0].target = { kind: "tool", tool: "nope" }
    expect(firstIssue(hook)).toBe("Tool nope is not declared.")

    const duplicate = fullManifestFixture()
    duplicate.tools!.push(duplicate.tools![0])
    expect(firstIssue(duplicate)).toBe("Tool inventory_list is declared twice.")
  })

  test("requires JSON-safe tool parameters with object properties", () => {
    const array = fullManifestFixture()
    array.tools![0].parameters = { type: "object", properties: [] as never }
    expect(moduleManifest.safeParse(array).success).toBe(false)
    const bigint = fullManifestFixture()
    bigint.tools![0].parameters = {
      type: "object",
      default: BigInt(1),
    } as never
    expect(moduleManifest.safeParse(bigint).success).toBe(false)
    const date = fullManifestFixture()
    date.tools![0].parameters = {
      type: "object",
      properties: { at: new Date() as never },
    }
    expect(moduleManifest.safeParse(date).success).toBe(false)
    const proto = fullManifestFixture()
    proto.tools![0].parameters = JSON.parse(
      '{"type":"object","properties":{"__proto__":{}},"required":["__proto__"]}'
    )
    expect(moduleManifest.safeParse(proto).success).toBe(false)
    const deep = fullManifestFixture()
    let nested: Record<string, unknown> = {}
    deep.tools![0].parameters = { type: "object", properties: { x: nested } }
    for (let i = 0; i < 5000; i++) nested = nested.a = {}
    expect(moduleManifest.safeParse(deep).success).toBe(false)
    class Hiding extends Array {
      override [Symbol.iterator]() {
        return ([] as never[])[Symbol.iterator]()
      }
    }
    const hidden = fullManifestFixture()
    hidden.tools![0].parameters = {
      type: "object",
      enum: Hiding.from([new Date()]) as never,
    }
    expect(moduleManifest.safeParse(hidden).success).toBe(false)
    const symbol = fullManifestFixture()
    symbol.tools![0].parameters = {
      type: "object",
      default: { [Symbol("x")]: 1 },
    }
    expect(moduleManifest.safeParse(symbol).success).toBe(false)
    const circular = fullManifestFixture()
    const loop: Record<string, unknown> = {}
    loop.self = loop
    circular.tools![0].parameters = { type: "object", properties: { loop } }
    expect(moduleManifest.safeParse(circular).success).toBe(false)
  })

  test("accepts an id that names an Object prototype member", () => {
    expect(
      moduleManifest.safeParse(manifestFixture({ id: "constructor" })).success
    ).toBe(true)
  })

  test("holds tools to the skill catalog's rules", () => {
    const open = fullManifestFixture()
    open.tools![0].parameters = { type: "object", properties: {} }
    expect(firstIssue(open)).toBe(
      "Tool parameters.additionalProperties must be false."
    )
    const dunder = fullManifestFixture()
    dunder.tools![0].name = "inventory__list"
    expect(firstIssue(dunder)).toBe(
      "A tool name is lowercase letters and digits in words joined by single underscores."
    )

    const hostile = fullManifestFixture()
    hostile.tools![0].parameters = {
      type: "object",
      properties: { x: { type: "constructor", maxLength: 1 } },
      additionalProperties: false,
    }
    expect(firstIssue(hostile)).toBe(
      "Tool parameters.properties.x.type must be one of object, string, integer, number, boolean, array."
    )
    const nulls = fullManifestFixture()
    nulls.tools![0].parameters = {
      type: "object",
      properties: null,
      additionalProperties: false,
    }
    expect(firstIssue(nulls)).toBe(
      "Tool parameters.properties must be an object."
    )
    const hidden = fullManifestFixture()
    const params = { type: "object", properties: {} }
    Object.defineProperty(params, "additionalProperties", { value: false })
    hidden.tools![0].parameters = params
    expect(firstIssue(hidden)).toBe(
      "Tool parameters.additionalProperties must be false."
    )

    const manifest = moduleManifest.parse(fullManifestFixture())
    const catalog = createSkillCatalog(
      manifest.skills.map((skill) => ({
        id: skill.id,
        name: skill.name,
        summary: skill.name,
        instructions: () => skill.markdown,
        tools: manifest.tools.map((tool) => ({ ...tool, execute: () => "" })),
      }))
    )
    expect(catalog.get("carrying")?.tools?.[0].name).toBe("inventory_list")
  })

  test("reserves the engine's own tool name", () => {
    const full = fullManifestFixture()
    full.tools![0].name = "story_write"
    expect(firstIssue(full)).toBe("That tool name is reserved.")
  })
})

describe("runtime declarations", () => {
  const tool = {
    name: "earn",
    description: "Add coins.",
    stages: ["input" as const],
    parameters: {
      type: "object",
      properties: { by: { type: "integer" } },
      required: ["by"],
      additionalProperties: false,
    },
    permissions: ["state.write" as const],
    handler: { kind: "builtin" as const, name: "state.adjust" },
    config: { key: "gold" },
  }
  const base = (extra: Record<string, unknown>) =>
    manifestFixture({
      permissions: ["state.read", "state.write"],
      state: [{ key: "gold", scope: "story", schema: { type: "integer" } }],
      tools: [tool],
      ...extra,
    })

  test("accepts state, tool config and conditions, and event hooks", () => {
    const parsed = moduleManifest.parse(
      base({
        hooks: [
          {
            id: "pay",
            event: "module.event",
            topic: "shop.bought",
            from: "shop",
            target: { kind: "tool", tool: "earn" },
            arguments: { by: -1 },
            permissions: ["state.write"],
            required: true,
          },
        ],
      })
    )
    expect(parsed.state[0]).toEqual({
      key: "gold",
      scope: "story",
      description: "",
      schema: { type: "integer" },
    })
    expect(parsed.hooks[0].required).toBe(true)
  })

  test("rejects state schemas the argument validator cannot enforce", () => {
    expect(
      firstIssue(
        base({
          state: [{ key: "name", scope: "module", schema: { type: "string" } }],
        })
      )
    ).toBe("State schema.maxLength is required.")
  })

  test("checks hook topics, sender filters, and arguments", () => {
    const hook = (extra: Record<string, unknown>) =>
      firstIssue(
        base({
          hooks: [
            {
              id: "h",
              event: "turn.start",
              target: { kind: "tool", tool: "earn" },
              arguments: { by: 1 },
              ...extra,
            },
          ],
        })
      )
    expect(hook({ topic: "a.b" })).toBe(
      "A module.event hook needs a topic, and only it takes one."
    )
    expect(hook({ event: "module.event" })).toBe(
      "A module.event hook needs a topic, and only it takes one."
    )
    expect(hook({ from: "shop" })).toBe(
      "Only a module.event hook filters by sender."
    )
    expect(hook({ arguments: { by: "x" } })).toBe(
      "Hook h: hook arguments.by must be a number."
    )
  })

  test("requires a module condition to name a declared module key", () => {
    expect(
      firstIssue(base({ tools: [{ ...tool, when: { key: "open" } }] }))
    ).toBe("State key open is not declared.")
  })
})

describe("satisfies", () => {
  test.each([
    ["1.4.0", "^1.2.0", true],
    ["2.0.0", "^1.2.0", false],
    ["0.3.9", "^0.3.1", true],
    ["0.4.0", "^0.3.1", false],
    ["0.0.4", "^0.0.3", false],
    ["1.2.9", "~1.2.0", true],
    ["1.3.0", "~1.2.0", false],
    ["9.0.0", ">=1.2.0", true],
    ["1.1.0", ">=1.2.0", false],
    ["1.2.0", "1.2.0", true],
    ["1.2.1", "1.2.0", false],
    ["5.5.5", "*", true],
  ])("%s in %s is %p", (version, range, expected) => {
    expect(satisfies(version, range)).toBe(expected)
  })
})
