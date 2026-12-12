import { expect, mock, test } from "bun:test"

import { runEngineTurn, STORY_WRITE_TOOL_NAME } from "../turn"
import {
  RequiredOperationError,
  type AgentCall,
  type AgentRound,
  type AgentTool,
} from "../types"
import {
  argumentProblem,
  createSkillCatalog,
  createSkillSession,
  schemaProblem,
  SkillCatalogError,
  type SkillDescriptor,
  type SkillToolDescriptor,
} from "."

const signal = new AbortController().signal

function buyTool(
  overrides: Partial<SkillToolDescriptor> = {}
): SkillToolDescriptor {
  return {
    name: "buy",
    description: "Buy one item from the shop.",
    stages: ["input"],
    parameters: {
      type: "object",
      properties: {
        item: { type: "string", enum: ["rope", "lamp"] },
        quantity: { type: "integer", minimum: 1, maximum: 3 },
      },
      required: ["item"],
      additionalProperties: false,
    },
    execute: (args) => `Bought ${args.quantity ?? 1} ${args.item}.`,
    ...overrides,
  }
}

function shop(overrides: Partial<SkillDescriptor> = {}): SkillDescriptor {
  return {
    id: "shop",
    name: "Village shop",
    summary: "Buy and sell goods with the merchant.",
    tags: ["trade", "money"],
    instructions: () => "# Shop\nAlways quote prices before buying.",
    references: [
      { name: "prices", title: "Price list", load: () => "Rope: 3 coins" },
    ],
    tools: [buyTool()],
    ...overrides,
  }
}

const weather: SkillDescriptor = {
  id: "weather",
  name: "Weather",
  summary: "Track rain, wind and the season.",
  instructions: () => "# Weather",
  tools: [
    {
      name: "forecast",
      description: "Report the weather after the passage.",
      stages: ["output"],
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: () => "Clear skies.",
    },
  ],
}

function names(tools: readonly { definition: AgentTool }[]) {
  return tools.map((tool) => tool.definition.function.name)
}

function call(
  id: string,
  name: string,
  args: Record<string, unknown> = {}
): AgentCall {
  return { id, name, arguments: JSON.stringify(args) }
}

function script(...steps: AgentCall[][]) {
  const offered: string[][] = []
  const round = mock<AgentRound>(async ({ tools }) => {
    offered.push(names(tools.map((definition) => ({ definition }))))
    return { text: null, calls: steps.shift() ?? [] }
  })
  return { round, offered }
}

function toolResults(round: ReturnType<typeof script>["round"]) {
  const last = round.mock.calls.at(-1)![0].messages
  return Object.fromEntries(
    last.flatMap((message) =>
      message.role === "tool" ? [[message.tool_call_id, message.content]] : []
    )
  )
}

test("the catalog rejects descriptors the validator could not enforce", () => {
  expect(() => createSkillCatalog([shop(), shop()])).toThrow(SkillCatalogError)
  expect(() => createSkillCatalog([shop({ id: "Shop" })])).toThrow(
    "id is invalid"
  )
  expect(() =>
    createSkillCatalog([shop({ tools: [buyTool({ name: "buy__now" })] })])
  ).toThrow("invalid name")
  expect(() =>
    createSkillCatalog([
      shop({
        tools: [
          buyTool({
            parameters: {
              type: "object",
              properties: { note: { type: "string" } },
              additionalProperties: false,
            },
          }),
        ],
      }),
    ])
  ).toThrow("maxLength is required")
  expect(() =>
    createSkillCatalog([
      shop({
        tools: [
          buyTool({
            parameters: {
              type: "object",
              properties: {},
              patternProperties: {},
            },
          }),
        ],
      }),
    ])
  ).toThrow("not supported")
  expect(() =>
    createSkillCatalog([shop({ tools: [buyTool({ stages: [] })] })])
  ).toThrow("stages")
})

test("argument validation covers types, bounds, enums and unknown keys", () => {
  const schema = buyTool().parameters
  expect(schemaProblem(schema)).toBeNull()
  expect(argumentProblem(schema, { item: "rope", quantity: 2 })).toBeNull()
  expect(argumentProblem(schema, {})).toBe("arguments.item is required")
  expect(argumentProblem(schema, { item: "sword" })).toContain("must be one of")
  expect(argumentProblem(schema, { item: "rope", quantity: 1.5 })).toContain(
    "integer"
  )
  expect(argumentProblem(schema, { item: "rope", quantity: 9 })).toContain(
    "at most 3"
  )
  expect(argumentProblem(schema, { item: "rope", price: 0 })).toContain(
    "not a known argument"
  )
  const list = {
    type: "object",
    properties: {
      tags: {
        type: "array",
        maxItems: 2,
        items: { type: "string", maxLength: 3 },
      },
    },
    additionalProperties: false,
  }
  expect(schemaProblem(list)).toBeNull()
  expect(argumentProblem(list, { tags: ["a", "b", "c"] })).toContain(
    "more than 2"
  )
  expect(argumentProblem(list, { tags: ["long"] })).toContain("longer than 3")
  expect(argumentProblem(list, { tags: ["🙂🙂🙂"] })).toBeNull()
  expect(schemaProblem({ type: "object", properties: {} })).toContain(
    "additionalProperties must be false"
  )
  expect(
    schemaProblem({
      type: "object",
      properties: { item: { type: "string", enum: ["rope"], maxLength: 1 } },
      additionalProperties: false,
    })
  ).toContain("cannot combine enum with length limits")
})

test.each([{ type: "constructor" }, { type: "constructor", foo: 1 }])(
  "rejects an unsupported nested schema type %#",
  (child) => {
    expect(
      schemaProblem({
        type: "object",
        properties: { child },
        additionalProperties: false,
      })
    ).toContain("parameters.properties.child.type must be one of")
  }
)

test.each(["properties", "required"])(
  "rejects null %s and accepts its omission",
  (key) => {
    const schema = { type: "object", additionalProperties: false }
    expect(schemaProblem({ ...schema, [key]: null })).toContain(
      `parameters.${key} must`
    )
    expect(schemaProblem(schema)).toBeNull()
    expect(argumentProblem(schema, {})).toBeNull()
  }
)

test.each(["constructor", "toString", "__proto__"])(
  "validates %s as a declaration and argument only when it is an own property",
  (name) => {
    const empty = { type: "object", additionalProperties: false }
    const required = { ...empty, required: [name] }
    expect(schemaProblem(required)).toBe(
      "parameters.required must name declared properties"
    )
    expect(argumentProblem(empty, { [name]: true })).toBe(
      `arguments.${name} is not a known argument`
    )

    const declared = {
      ...required,
      properties: { [name]: { type: "boolean" } },
    }
    expect(schemaProblem(declared)).toBeNull()
    expect(argumentProblem(declared, {})).toBe(`arguments.${name} is required`)
    expect(argumentProblem(declared, { [name]: false })).toBeNull()
    expect(argumentProblem(declared, { [name]: null })).toBe(
      `arguments.${name} must be a boolean`
    )
  }
)

test("the catalog snapshots descriptors, so later edits cannot widen a grant", async () => {
  const permissions = ["money.refund"]
  const tool = buyTool({ name: "refund", permissions })
  const catalog = createSkillCatalog([shop({ tools: [tool] })])
  permissions.length = 0
  ;(tool.parameters.properties as Record<string, unknown>).price = {
    type: "integer",
  }
  const session = createSkillSession({ catalog })
  const load = session.tools()[1]
  expect(
    await load.execute(
      { skill: "shop" },
      { stage: "input", signal, callId: "l" }
    )
  ).toContain("Not permitted this turn: refund.")
  expect(
    catalog.get("shop")!.tools![0].parameters.properties
  ).not.toHaveProperty("price")
  const meta = { owner: "module" }
  createSkillCatalog([{ ...shop(), meta } as SkillDescriptor])
  expect(Object.isFrozen(meta)).toBe(false)
  expect(() =>
    createSkillCatalog([
      shop({
        tools: [
          buyTool({
            parameters: {
              type: "object",
              properties: {},
              additionalProperties: false,
              default: () => 1,
            },
          }),
        ],
      }),
    ])
  ).toThrow(SkillCatalogError)
})

test("a call cancelled before its handler starts never enters it", async () => {
  const execute = mock(() => "Bought.")
  const session = createSkillSession({
    catalog: createSkillCatalog([shop({ tools: [buyTool({ execute })] })]),
    limits: { maxToolCalls: undefined },
  })
  await session
    .tools()[1]
    .execute({ skill: "shop" }, { stage: "input", signal, callId: "l" })
  expect(names(session.tools())).toContain("shop__buy")
  const controller = new AbortController()
  const pending = session
    .tools()[3]
    .execute(
      { item: "rope" },
      { stage: "input", signal: controller.signal, callId: "b" }
    )
  controller.abort(new Error("stopped"))
  await expect(pending).rejects.toThrow("stopped")
  expect(execute).not.toHaveBeenCalled()
})

test("discovery is compact, deterministic and hides skills the turn may not use", async () => {
  const secret = shop({
    id: "vault",
    summary: "Open the vault.",
    permissions: ["vault.open"],
  })
  const catalog = createSkillCatalog([weather, secret, shop()])
  const session = createSkillSession({ catalog })
  expect(session.index()).toBe(
    [
      "Skills (load with skill_load, find more with skill_search):",
      "- shop: Buy and sell goods with the merchant.",
      "- weather: Track rain, wind and the season.",
    ].join("\n")
  )
  const search = session
    .tools()
    .find((tool) => tool.definition.function.name === "skill_search")!
  const context = { stage: "input" as const, signal, callId: "s" }
  expect(await search.execute({ query: "money for rain" }, context)).toBe(
    "- shop: Buy and sell goods with the merchant.\n- weather: Track rain, wind and the season."
  )
  expect(await search.execute({ query: "vault" }, context)).toBe(
    "No skills match."
  )
  const granted = createSkillSession({ catalog, grants: ["vault.open"] })
  expect(granted.index()).toContain("- vault: Open the vault.")
})

test("a turn sees a skill's tools only on the round after loading it", async () => {
  const instructions = mock(() => "# Shop\nQuote prices first.")
  const execute = mock<SkillToolDescriptor["execute"]>((args, context) => {
    expect(context.skillId).toBe("shop")
    return `Bought ${args.item}.`
  })
  const catalog = createSkillCatalog([
    shop({ instructions, tools: [buyTool({ execute })] }),
  ])
  const session = createSkillSession({ catalog })
  expect(instructions).not.toHaveBeenCalled()

  const { round, offered } = script(
    [
      call("load", "skill_load", { skill: "shop" }),
      call("early", "shop__buy", { item: "rope" }),
    ],
    [
      call("ref", "skill_reference", { skill: "shop", reference: "prices" }),
      call("bad", "shop__buy", { item: "sword" }),
    ],
    [
      call("buy", "shop__buy", { item: "rope" }),
      call("write", STORY_WRITE_TOOL_NAME),
    ],
    []
  )
  const write = mock(async () => "The merchant handed over a coil of rope.")
  const passage = await runEngineTurn({
    messages: [],
    round,
    write,
    signal,
    tools: session.tools,
  })

  expect(passage).toBe("The merchant handed over a coil of rope.")
  expect(offered[0]).toEqual([
    "skill_search",
    "skill_load",
    STORY_WRITE_TOOL_NAME,
  ])
  expect(offered[1]).toEqual([
    "skill_search",
    "skill_load",
    "skill_reference",
    "shop__buy",
    STORY_WRITE_TOOL_NAME,
  ])
  expect(instructions).toHaveBeenCalledTimes(1)
  expect(execute).toHaveBeenCalledTimes(1)
  const results = toolResults(round)
  expect(results.load).toContain("Loaded skill shop (Village shop).")
  expect(results.load).toContain("- shop__buy [input]")
  expect(results.load).toContain("Quote prices first.")
  expect(results.early).toContain("unavailable in the current stage")
  expect(results.ref).toBe("Rope: 3 coins")
  expect(results.bad).toContain("arguments.item must be one of")
  expect(results.buy).toBe("Bought rope.")
  expect(session.active()).toEqual(["shop"])
})

test("stage restriction keeps an output tool out of the input stage", async () => {
  const session = createSkillSession({ catalog: createSkillCatalog([weather]) })
  const { round, offered } = script(
    [call("load", "skill_load", { skill: "weather" })],
    [call("early", "weather__forecast"), call("write", STORY_WRITE_TOOL_NAME)],
    [call("late", "weather__forecast")],
    []
  )
  await runEngineTurn({
    messages: [],
    round,
    write: async () => "Rain fell.",
    signal,
    tools: session.tools,
  })
  expect(offered[1]).not.toContain("weather__forecast")
  expect(offered[2]).toContain("weather__forecast")
  const results = toolResults(round)
  expect(results.load).toContain(
    "weather__forecast [output] — not in this stage"
  )
  expect(results.early).toContain("unavailable in the current stage")
  expect(results.late).toBe("Clear skies.")
})

test("activations and call budgets never cross turns", async () => {
  const catalog = createSkillCatalog([
    shop({ tools: [buyTool({ limits: { maxCalls: 1 } })] }),
  ])
  const first = createSkillSession({ catalog })
  const load = first
    .tools()
    .find((tool) => tool.definition.function.name === "skill_load")!
  await load.execute({ skill: "shop" }, { stage: "input", signal, callId: "l" })
  const buy = first
    .tools()
    .find((tool) => tool.definition.function.name === "shop__buy")!
  expect(
    await buy.execute(
      { item: "lamp" },
      { stage: "input", signal, callId: "b1" }
    )
  ).toBe("Bought 1 lamp.")
  expect(names(first.tools())).not.toContain("shop__buy")

  const second = createSkillSession({ catalog })
  expect(second.active()).toEqual([])
  expect(names(second.tools())).toEqual(["skill_search", "skill_load"])
  const { round } = script([call("stale", "shop__buy", { item: "rope" })], [])
  await runEngineTurn({
    messages: [],
    round,
    write: async () => "",
    signal,
    tools: second.tools,
  })
  expect(toolResults(round).stale).toContain("unavailable in the current stage")
})

test("permissions, per-turn limits and deadlines bound skill tools", async () => {
  const slow = buyTool({
    name: "haggle",
    limits: { timeoutMs: 20 },
    execute: (_args, { signal: inner }) =>
      new Promise((resolve) =>
        inner.addEventListener("abort", () => resolve("late"))
      ),
  })
  const refund = buyTool({ name: "refund", permissions: ["money.refund"] })
  const catalog = createSkillCatalog([
    shop({ tools: [buyTool(), slow, refund] }),
    weather,
  ])
  const session = createSkillSession({
    catalog,
    limits: { maxToolCalls: 2, maxActiveSkills: 1 },
  })
  const ctx = (callId: string) => ({ stage: "input" as const, signal, callId })
  const tool = (name: string) =>
    session.tools().find((item) => item.definition.function.name === name)!

  const loaded = await tool("skill_load").execute({ skill: "shop" }, ctx("l1"))
  expect(loaded).toContain("Not permitted this turn: refund.")
  expect(names(session.tools())).not.toContain("shop__refund")
  expect(
    await tool("skill_load").execute({ skill: "shop" }, ctx("l2"))
  ).toContain("already loaded")
  expect(
    await tool("skill_load").execute({ skill: "weather" }, ctx("l3"))
  ).toContain("At most 1 skills")

  expect(await tool("shop__haggle").execute({ item: "rope" }, ctx("h"))).toBe(
    '{"error":"The tool timed out."}'
  )
  const buy = tool("shop__buy")
  expect(await buy.execute({ item: "rope" }, ctx("b1"))).toBe("Bought 1 rope.")
  expect(await buy.execute({ item: "rope" }, ctx("b2"))).toContain(
    "call limit for the turn"
  )
  expect(names(session.tools())).toEqual([
    "skill_search",
    "skill_load",
    "skill_reference",
  ])
})

test("a failed load binds nothing, and required failures and aborts propagate", async () => {
  const broken = createSkillSession({
    catalog: createSkillCatalog([
      shop({ instructions: () => Promise.reject(new Error("missing")) }),
    ]),
  })
  const load = broken.tools()[1]
  expect(
    await load.execute(
      { skill: "shop" },
      { stage: "input", signal, callId: "l" }
    )
  ).toContain("could not be loaded")
  expect(broken.active()).toEqual([])

  const required = createSkillSession({
    catalog: createSkillCatalog([
      shop({
        tools: [
          buyTool({
            execute: () => {
              throw new RequiredOperationError("payment declined")
            },
          }),
        ],
      }),
    ]),
  })
  const { round } = script(
    [call("load", "skill_load", { skill: "shop" })],
    [call("buy", "shop__buy", { item: "rope" })]
  )
  const write = mock(async () => "never")
  await expect(
    runEngineTurn({ messages: [], round, write, signal, tools: required.tools })
  ).rejects.toThrow(RequiredOperationError)
  expect(write).not.toHaveBeenCalled()

  const controller = new AbortController()
  const hanging = createSkillSession({
    catalog: createSkillCatalog([
      shop({ tools: [buyTool({ execute: () => new Promise(() => {}) })] }),
    ]),
  })
  await hanging
    .tools()[1]
    .execute({ skill: "shop" }, { stage: "input", signal, callId: "l" })
  const pending = hanging
    .tools()[3]
    .execute(
      { item: "rope" },
      { stage: "input", signal: controller.signal, callId: "b" }
    )
  controller.abort(new Error("stopped"))
  await expect(pending).rejects.toThrow("stopped")
})

test("a catalog with no usable skills offers no skill tools", () => {
  const session = createSkillSession({ catalog: createSkillCatalog([]) })
  expect(session.tools()).toEqual([])
  expect(session.index()).toBe("")
})
