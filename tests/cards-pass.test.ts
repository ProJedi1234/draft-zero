import { beforeEach, expect, mock, test } from "bun:test"

import {
  buildCardsRequest,
  type CardPassage,
} from "@/lib/generation/cards-prompt"
import { validateCardOps } from "@/lib/generation/cards-validation"
import type { CardsIo } from "@/lib/generation/cards"
import type { WorldIo } from "@/lib/generation/world"
import { MOCK_LOREBOOK_ENTRIES, MOCK_STORIES } from "@/lib/mock-data"
import type { CardsSettings, LorebookEntry } from "@/lib/types"

mock.module("server-only", () => ({}))

const { resetCardsBreaker, runCardsStep } =
  await import("@/lib/generation/cards")
const { runPostTurnForStory } = await import("@/lib/generation/post-turn")

const SETTINGS: CardsSettings = {
  modelId: null,
  thinking: "off",
  providerTag: null,
  zdr: false,
  passagesBetweenUpdates: 4,
  defaultInstructions: "",
  disabledCategories: [],
}
const MARA: LorebookEntry = {
  ...MOCK_LOREBOOK_ENTRIES[0],
  id: "mara",
  name: "Mara",
  category: "character",
  keys: ["Mara", "I"],
  content: "[The writer's original card.]",
  wholeWord: false,
  autoUpdate: true,
}
const DISMISSALS = [{ names: ["Captain Voss"], keys: ["Voss"] }]

function passage(
  position: number,
  text: string,
  source: CardPassage["source"] = "generated"
): CardPassage {
  return {
    id: `p${position}`,
    position,
    text,
    source,
  }
}

function plan(
  entries: CardPassage[],
  options: Partial<Parameters<typeof buildCardsRequest>[0]> = {}
) {
  return buildCardsRequest({
    entries,
    readThrough: -1,
    instructions: "",
    memory: "",
    cards: [MARA],
    dismissals: DISMISSALS,
    offered: new Set(),
    settings: SETTINGS,
    ...options,
  })!
}

function create(name: string, keys: string[] = []) {
  return {
    type: "create",
    name,
    category: "character",
    keys,
    content: "Established canon.",
  }
}

test("the new-name gate uses player turns and skips sentence openers, full capitals, Memory and known names", () => {
  const entries = [
    passage(0, "I ask Elena Voss about the gate.", "user"),
    passage(
      1,
      "The bell rings. Opening enters—Dorian waits. She says, “Varya stays.” We saw JAY and Mara."
    ),
    passage(
      2,
      "The gate opens for Voss, then Élodie leaves with me. I ask Captain instead."
    ),
  ]
  const input = plan(entries, { memory: "The player character is Elena Voss." })
  expect(input.shouldRun).toBe(true)
  expect(input.request.candidates).toEqual(["Élodie"])
  expect(input.request.dismissed).toEqual(["Captain Voss"])
  expect(input.request.passages[0].playerTurn).toContain("Elena Voss")
  expect(input.request.updatable).toEqual([
    { id: "mara", content: MARA.content },
  ])
  const fromPlayer = plan(entries, { dismissals: [] })
  expect(fromPlayer.request.candidates).toContain("Elena Voss")
})

test("offered names remain in the prompt but the pace counts only unread generated passages", () => {
  const entries = [
    passage(0, "Old opening."),
    passage(1, "I wait.", "user"),
    passage(2, "She meets Wren."),
    passage(3, "庭を歩く。"),
    passage(4, "門が開く。"),
  ]
  const options = { readThrough: 0, offered: new Set(["wren"]) }
  expect(plan(entries, options)).toMatchObject({
    shouldRun: false,
    request: { candidates: ["Wren"], context: "Old opening." },
  })
  const due = plan([...entries, passage(5, "音が聞こえる。")], options)
  expect(due.shouldRun).toBe(true)
  expect(due.request.passages.map(({ number }) => number)).toEqual([1, 2, 3, 4])
  expect(plan(entries, { readThrough: 0 }).shouldRun).toBe(true)
})

test("the request bounds prose, context, the index and updatable cards", () => {
  const cards = Array.from({ length: 65 }, (_, index) => ({
    ...MARA,
    id: `card-${index}`,
    keys: ["bell"],
    content: index === 0 ? "x".repeat(4001) : "Short.",
  }))
  const input = plan(
    [
      passage(0, "x".repeat(4500)),
      ...Array.from({ length: 12 }, (_, index) =>
        passage(index + 1, "bell ".repeat(1000))
      ),
    ],
    { cards, readThrough: 0 }
  )
  expect(input.passages.at(-1)?.id).toBe("p12")
  expect(input.passages[0].id).toBe("p8")
  expect(
    input.request.passages.reduce(
      (sum, row) => sum + row.text.length + row.playerTurn.length,
      0
    )
  ).toBe(24_000)
  expect(input.request.context.length).toBe(4000)
  expect(input.request.cards.length).toBe(60)
  expect(input.request.updatable.length).toBe(59)

  const countLimited = plan(
    Array.from({ length: 14 }, (_, index) => passage(index, "The bell rang."))
  )
  expect(countLimited.passages.map(({ id }) => id)).toEqual(
    Array.from({ length: 8 }, (_, index) => `p${index + 6}`)
  )
})

test("validation keeps anchored snapshots and filters invalid ops and aliases independently", () => {
  const input = plan(
    [
      passage(0, "We find Mara by the gate."),
      passage(1, "The next day we talk to Elena."),
    ],
    { settings: { ...SETTINGS, disabledCategories: ["location"] } }
  )
  const changes = validateCardOps(
    [
      { type: "delete", loreEntryId: "mara" },
      { ...create("Blocked"), category: "location" },
      create("CAPTAIN VOSS"),
      create("Invalid\0name"),
      create("x".repeat(81)),
      {
        ...create("Elena Voss", [
          "Voss",
          "guard",
          "Mara",
          "I",
          "Ev",
          "Shared",
          "Elena",
          "Ellie",
          "Ell",
          "Ells",
          "Extra",
        ]),
        passage: 1,
        content: "First [fact]. " + "X".repeat(1300) + ".",
      },
      create("elena voss"),
      create("Shared"),
      { ...create("[Jo]", ["Elena", "Jo"]), passage: 999 },
      { type: "update", loreEntryId: "mara", passage: 1, content: "Earlier." },
      {
        type: "update",
        loreEntryId: "mara",
        passage: 2,
        keys: ["I", "hen", "Elena"],
        content: "Updated [truth].",
      },
      {
        type: "update",
        loreEntryId: "mara",
        passage: 2,
        content: "Duplicate.",
      },
    ],
    input,
    [MARA],
    DISMISSALS,
    new Map([["mara", 0]])
  )
  expect(
    changes.map(({ entryId, name, keys, content }) => ({
      entryId,
      name,
      keys,
      content,
    }))
  ).toEqual([
    {
      entryId: "p0",
      name: "Elena Voss",
      keys: ["Elena Voss", "Ev", "Elena", "Ellie", "Ell", "Ells"],
      content: "First (fact).",
    },
    {
      entryId: "p1",
      name: "Shared",
      keys: ["Shared"],
      content: "Established canon.",
    },
    {
      entryId: "p1",
      name: "(Jo)",
      keys: ["(Jo)", "Jo"],
      content: "Established canon.",
    },
    { entryId: "p1", name: "Mara", keys: ["I"], content: "Updated (truth)." },
  ])
})

test("a revision cannot precede the creation of an automatic card", () => {
  const card = { ...MARA, origin: "auto" as const, anchorPosition: 1 }
  const input = plan(
    [passage(0, "We meet Elena."), passage(1, "We find Mara.")],
    { cards: [card] }
  )
  const changes = validateCardOps(
    [1, 2].map((passage) => ({
      type: "update",
      loreEntryId: "mara",
      passage,
      content: "A sailor.",
    })),
    input,
    [card],
    [],
    new Map()
  )
  expect(changes.map((change) => change.entryId)).toEqual(["p1"])
})

test("an update keeps omitted or unusable keys and refuses to trim long writer text", () => {
  const card = { ...MARA, content: "x".repeat(1400) }
  const input = plan(
    [passage(0, "We meet Mara."), passage(1, "She listens to Mara.")],
    { cards: [card] }
  )
  const changes = validateCardOps(
    [
      {
        type: "update",
        loreEntryId: "mara",
        passage: 1,
        content: "x".repeat(1801),
      },
      {
        type: "update",
        loreEntryId: "mara",
        passage: 1,
        keys: ["a"],
        content: "x".repeat(1800),
      },
      { type: "update", loreEntryId: "mara", passage: 2, content: "Latest." },
      ...Array.from({ length: 10 }, (_, index) => create(`Name ${index}`)),
    ],
    input,
    [card],
    [],
    new Map()
  )
  expect(changes).toHaveLength(8)
  expect(changes.slice(0, 2).map(({ keys }) => keys)).toEqual([
    MARA.keys,
    MARA.keys,
  ])
  expect(changes[0].content).toHaveLength(1800)
})

function cardsRig() {
  const loaded: string[] = []
  const events: string[] = []
  const requests: Parameters<CardsIo["complete"]>[0][] = []
  const calls: Parameters<CardsIo["openCall"]>[0][] = []
  const settlements: Parameters<CardsIo["settle"]>[1][] = []
  const stores: Parameters<CardsIo["store"]>[] = []
  const stopped: string[] = []
  const data: NonNullable<Awaited<ReturnType<CardsIo["load"]>>> = {
    plan: plan([passage(0, "We met Elena at the harbor.")]),
    settings: {
      cards: { ...SETTINGS },
      summarizer: {
        modelId: "ollama:test",
        thinking: "low",
        providerTag: null,
        zdr: false,
        temperature: 0.3,
        targetWords: null,
        maxTokens: 64,
      },
    },
    cards: [MARA],
    dismissals: DISMISSALS,
    newestRevisionPosition: new Map(),
    title: "Harbor watch",
    since: -1,
    variantGroupId: "slot",
    zdr: true,
  }
  const io: CardsIo = {
    load: async (_storyId, entryId) => {
      loaded.push(entryId)
      return data
    },
    apiKey: () => "",
    complete: async (request) => {
      requests.push(request)
      return {
        text: JSON.stringify({ ops: [create("Elena")] }),
        truncated: false,
        generationId: null,
        usage: null,
      }
    },
    openCall: async (call) => {
      calls.push(call)
    },
    settle: async (_id, settlement) => {
      settlements.push(settlement)
    },
    store: async (...args) => {
      stores.push(args)
      events.push(`cards:${args[1]}`)
      return [{ ...MARA, name: "Elena" }]
    },
    announce: (entry) => events.push(`announced:${entry.name}`),
    announceStopped: (id) => stopped.push(id),
  }
  return {
    io,
    data,
    loaded,
    events,
    requests,
    calls,
    settlements,
    stores,
    stopped,
  }
}

function worldRig(events: string[], cards: LorebookEntry[] = []) {
  const entry = {
    ...MOCK_STORIES[0].entries[0],
    ...passage(0, "We met Elena at the harbor."),
    variantGroupId: "slot",
    isActive: true,
    deletedAt: null,
  }
  const world: WorldIo = {
    getStory: async (id) => ({
      ...MOCK_STORIES[0],
      id,
      entries: [entry],
      features: { world: { enabled: true, pacing: "" } },
    }),
    load: async (storyId) => ({
      entries: [entry],
      lore: cards,
      patches: [],
      state: { storyId, minutes: 0, npcs: [] },
    }),
    settings: async () => ({
      summarizer: {
        modelId: "ollama:test",
        thinking: "off",
        providerTag: null,
        zdr: false,
        temperature: 0.2,
        targetWords: null,
        maxTokens: null,
      },
    }),
    apiKey: () => "",
    complete: async (request) => {
      events.push(
        `world:${JSON.parse(request.user)
          .npcs.map((npc: { name: string }) => npc.name)
          .join(",")}`
      )
      return {
        text: JSON.stringify({
          minutesElapsed: 0,
          npcs: cards.map((card) => ({
            loreEntryId: card.id,
            mind: "Watching.",
            memories: [],
          })),
        }),
        truncated: false,
        generationId: null,
        usage: null,
      }
    },
    openCall: async () => {},
    settle: async () => {},
    store: async () => true,
    announce: () => {},
  }
  return world
}

beforeEach(resetCardsBreaker)

test("the cards ledger inherits the local summarizer and its provider or uses the selected bundle", async () => {
  const r = cardsRig()
  await runCardsStep("cards-model", "p0", r.io)
  expect(r.calls[0]).toMatchObject({
    requestKind: "cards",
    subjectGroupId: "slot",
    modelId: "ollama:test",
    thinking: "low",
  })
  expect(r.requests[0]).toMatchObject({ maxTokens: 4096, zdr: true, key: "" })
  expect(r.stores[0][2]).toEqual({
    since: -1,
    requestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
  r.data.settings.cards = {
    ...SETTINGS,
    modelId: "other/model",
    thinking: "high",
    providerTag: "pinned",
    zdr: true,
  }
  r.data.zdr = false
  await runCardsStep("cards-model", "p1", r.io)
  expect(r.requests[1]).toMatchObject({
    modelId: "other/model",
    thinking: "high",
    providerTag: "pinned",
    zdr: true,
  })
})

test("truncated or malformed calls strike only cards, and settings clear the breaker", async () => {
  const r = cardsRig()
  const world = worldRig(r.events)
  const complete = r.io.complete
  r.io.complete = async (request) => {
    const result = await complete(request)
    if (r.requests.length === 1) return { ...result, truncated: true }
    return {
      ...result,
      text: r.requests.length === 2 ? "not JSON" : '{"ops":null}',
    }
  }
  for (let i = 0; i < 4; i++) {
    await runPostTurnForStory("cards-breaker", "p0", { cards: r.io, world })
  }
  expect(r.stopped).toEqual(["cards-breaker"])
  expect(r.stores).toEqual([])
  expect(r.settlements.map(({ status }) => status)).toEqual([
    "error",
    "error",
    "error",
  ])
  expect(r.events).toEqual(["world:", "world:", "world:", "world:"])
  resetCardsBreaker()
  r.io.complete = complete
  await runPostTurnForStory("cards-breaker", "p0", { cards: r.io, world })
  expect(r.settlements.at(-1)?.status).toBe("ok")
  expect(r.events.slice(-3)).toEqual(["cards:p0", "announced:Elena", "world:"])
})

test("the queue retries a stale card request once before reading the world's lore", async () => {
  const r = cardsRig()
  const worldCards: LorebookEntry[] = []
  const world = worldRig(r.events, worldCards)
  const store = r.io.store
  let stale = true
  r.io.store = async (...args) => {
    if (stale) {
      stale = false
      return "stale"
    }
    worldCards.push({
      ...MARA,
      id: "elena",
      name: "Elena",
      keys: ["Elena"],
      npc: true,
    })
    return store(...args)
  }
  await runPostTurnForStory("cards-retry", "p0", { cards: r.io, world })
  expect(r.loaded).toEqual(["p0", "p0"])
  expect(r.events).toEqual(["cards:p0", "announced:Elena", "world:Elena"])

  r.io.store = async () => "stale"
  await runPostTurnForStory("cards-retry-twice", "p0", { cards: r.io, world })
  expect(r.loaded).toHaveLength(4)
  expect(r.events.at(-1)).toBe("world:Elena")
})

test("overlapping card requests coalesce while a failing world pass leaves cards pending", async () => {
  const r = cardsRig()
  const world = worldRig(r.events)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const complete = world.complete
  world.complete = async (request) => {
    await complete(request)
    entered.resolve()
    await release.promise
    throw new Error("World provider unavailable")
  }
  const io = { cards: r.io, world }
  const first = runPostTurnForStory("cards-overlap", "p0", io)
  await entered.promise
  await runPostTurnForStory("cards-overlap", "p1", io)
  await runPostTurnForStory("cards-overlap", "p2", io)
  release.resolve()
  await first
  expect(r.loaded).toEqual(["p0", "p2"])
  expect(r.events).toEqual([
    "cards:p0",
    "announced:Elena",
    "world:",
    "cards:p2",
    "announced:Elena",
  ])
})
