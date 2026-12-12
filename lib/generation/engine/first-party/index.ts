import "server-only"

import { eq } from "drizzle-orm"
import { stories } from "@/lib/db/schema"
import { scheduleAtmosphere } from "@/lib/generation/atmosphere"
import { parseStoryFeatures } from "@/lib/world/features"
import type { DrizzleTx } from "@/lib/db/client"
import { EngineStateConflict } from "../state"
import type { EngineTool } from "../turn"
import { MAX_PASSAGE_FEEDBACK } from "../turn"
import {
  prepareAtmosphere,
  scheduleAtmosphereFallback,
  announceAtmosphere,
} from "./atmosphere"
import { prepareCardsWorld } from "./cards-world"

type Anchor = { entryId: string; passage: string }
type Group = "cardsWorld" | "atmosphere"
type Proposal = { ok: boolean; reason?: string }
interface Adapter {
  instructions: string
  properties: Record<string, unknown>
  requiresZdr: boolean
  propose(passage: string, raw: Record<string, unknown>): Proposal
  commit(tx: DrizzleTx, anchor: Anchor): Promise<null | (() => void)>
}

export type FirstPartyTurn = Awaited<ReturnType<typeof prepareFirstPartyTurn>>

export async function prepareFirstPartyTurn(
  storyId: string,
  runId: string,
  retry?: string
) {
  const fallback = new Map<Group, string>()
  const announcements: (() => void)[] = []
  let checking = false
  let scheduleTint: (() => void) | undefined

  async function prepare<T>(group: Group, load: () => Promise<T>) {
    try {
      return await load()
    } catch {
      fallback.set(group, "preparation unavailable")
      return null
    }
  }

  const [cardsWorld, atmosphere] = await Promise.all([
    prepare("cardsWorld", () => prepareCardsWorld(storyId, retry)),
    prepare("atmosphere", () => prepareAtmosphere(storyId, retry)),
  ])
  const adapters = new Map<Group, Adapter>()
  if (cardsWorld?.fallbackReason)
    fallback.set("cardsWorld", cardsWorld.fallbackReason)
  else if (cardsWorld) adapters.set("cardsWorld", cardsWorld)
  if (atmosphere)
    adapters.set("atmosphere", {
      ...atmosphere,
      propose: (passage, raw) => atmosphere.propose(passage, raw.atmosphere),
    })
  for (const group of adapters.keys())
    fallback.set(group, "no accepted observation")
  const accepted = new Set<Group>()
  const tools: EngineTool[] = []
  if (cardsWorld && adapters.has("cardsWorld"))
    tools.push({
      stages: ["output"],
      definition: {
        type: "function",
        function: {
          name: "story_observation_context",
          description:
            "Read the current card and world inputs for the narrator's finished passage.",
          parameters: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
        },
      },
      execute: (_, { passage }) => cardsWorld.input(passage!.trim()),
    })
  if (adapters.size)
    tools.push({
      stages: ["output"],
      definition: {
        type: "function",
        function: {
          name: "story_observe",
          description:
            "Record observations about the narrator's actual passage. Include each active feature.",
          parameters: {
            type: "object",
            properties: Object.assign(
              {},
              ...[...adapters.values()].map((adapter) => adapter.properties)
            ),
            additionalProperties: false,
          },
        },
      },
      execute: (raw, { passage, signal }) => {
        signal.throwIfAborted()
        if (!passage || passage.length > MAX_PASSAGE_FEEDBACK)
          return "The full passage was unavailable for observation."
        const results: Partial<Record<Group, Proposal>> = {}
        for (const [group, adapter] of adapters) {
          if (accepted.has(group)) continue
          const result = adapter.propose(passage.trim(), raw)
          results[group] = result
          if (result.ok) accepted.add(group)
          else fallback.set(group, "invalid observation")
        }
        return JSON.stringify(results)
      },
    })

  return {
    tools,
    instructions: adapters.size
      ? [
          "After story_write, call story_observe for these enabled features.",
          ...(cardsWorld && adapters.has("cardsWorld")
            ? [
                "Read story_observation_context first for the relevant cards, NPCs and clock.",
              ]
            : []),
          ...[...adapters.values()].map((adapter) => adapter.instructions),
        ].join("\n")
      : "",
    requiresZdr: [...adapters.values()].some((adapter) => adapter.requiresZdr),
    minutesElapsed: (passage: string) =>
      accepted.has("cardsWorld")
        ? cardsWorld?.minutesElapsed(passage.trim())
        : undefined,
    afterWrite() {
      if (atmosphere) {
        checking = true
        announceAtmosphere(storyId, "checking")
      }
    },
    async commit(
      tx: DrizzleTx,
      anchor: Anchor,
      completed: boolean,
      clockUsed: boolean
    ) {
      for (const [group, adapter] of adapters) {
        if (!completed) fallback.set(group, "turn interrupted")
        else if (accepted.has(group)) {
          try {
            // An optional writer may fail after an insert. Roll back just that
            // feature before handing its passage to the background scheduler.
            const announce = await tx.transaction(async (savepoint) => {
              const result = await adapter.commit(savepoint, anchor)
              if (!result) throw new Error("Observation no longer current")
              return result
            })
            announcements.push(announce)
            fallback.delete(group)
          } catch {
            fallback.set(group, "observation did not commit")
          }
        }
        if (group === "cardsWorld" && clockUsed && fallback.has(group))
          throw new EngineStateConflict(
            "Living World changed before its dependent module effects could commit."
          )
      }
      if (!atmosphere || fallback.has("atmosphere")) {
        const [story] = await tx
          .select({ auto: stories.tintAuto, features: stories.featuresJson })
          .from(stories)
          .where(eq(stories.id, storyId))
        if (story?.auto) {
          scheduleTint = parseStoryFeatures(story.features).engine?.enabled
            ? () => scheduleAtmosphereFallback(storyId, anchor.entryId)
            : () => scheduleAtmosphere(storyId)
        }
      }
    },
    published() {
      for (const announce of announcements) announce()
      for (const [group, reason] of fallback)
        console.warn("[engine] first-party fallback", runId, group, reason)
      // Recheck unowned features at publication: the writer can enable them during narration.
      if (!atmosphere || fallback.has("atmosphere")) {
        if (checking) announceAtmosphere(storyId, "failed")
        scheduleTint?.()
      }
      return { scheduleCardsWorld: !cardsWorld || fallback.has("cardsWorld") }
    },
    discarded() {
      if (checking)
        announceAtmosphere(storyId, "failed", "The passage was not published.")
    },
  }
}
