import "server-only"

import { liveCardsIo, runCardsStep, type CardsIo } from "@/lib/generation/cards"
import { mapOpenRouterError } from "@/lib/generation/openrouter"
import {
  liveWorldIo,
  runWorldStep,
  type WorldIo,
  type WorldWork,
} from "@/lib/generation/world"

interface PostTurnIo {
  cards?: CardsIo
  world: WorldIo
}

interface Queue {
  cards: { entryId: string; retried: boolean } | null
  world: WorldWork
}

const globalPostTurn = globalThis as unknown as {
  __draftZeroPostTurn?: Map<string, Queue>
}
const queues = (globalPostTurn.__draftZeroPostTurn ??= new Map())
const liveIo: PostTurnIo = { cards: liveCardsIo, world: liveWorldIo }

export function schedulePostTurn(storyId: string, entryId: string): void {
  void runPostTurnForStory(storyId, entryId).catch((error) =>
    console.error("[post-turn]", mapOpenRouterError(error).message)
  )
}

export async function runPostTurnForStory(
  storyId: string,
  entryId: string,
  io: PostTurnIo = liveIo
): Promise<void> {
  const request = io.cards ? { entryId, retried: false } : null
  const running = queues.get(storyId)
  if (running) {
    running.cards = request
    running.world.pending.add(entryId)
    return
  }

  const queue: Queue = {
    cards: request,
    world: {
      pending: new Set([entryId]),
      attempted: new Set(),
      retried: new Set(),
      catchUpRemaining: 4,
    },
  }
  queues.set(storyId, queue)
  try {
    while (queue.cards || queue.world.pending.size) {
      const requested = new Set(queue.world.pending)
      const cards = queue.cards
      queue.cards = null
      if (cards && io.cards) {
        try {
          const outcome = await runCardsStep(storyId, cards.entryId, io.cards)
          if (outcome === "stale" && !cards.retried) {
            queue.cards ??= { ...cards, retried: true }
            continue
          }
        } catch (error) {
          console.error("[cards] post-turn", mapOpenRouterError(error).message)
        }
      }
      if (requested.size)
        await runWorldStep(storyId, queue.world, requested, io.world)
    }
  } finally {
    queues.delete(storyId)
  }
}
