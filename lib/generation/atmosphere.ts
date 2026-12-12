// lib/generation/atmosphere.ts — Letting the story choose the colour it is read
// in. Server-only, and nobody's foreground.
//
// A sibling of summarize.ts in every structural way — same seam, same guard,
// same breaker, same "the next turn IS the retry" — and deliberately not
// coupled to it. The two jobs share a shape and nothing else: one is the
// story's memory and must not be lost, this one is the room's light and may be
// skipped for a week without anybody being able to name what is missing.
//
// That asymmetry is why this file writes nothing on a bad answer and declines
// to run at all far more often than it runs — see the gate in shouldCheck.
//
// It is LOUDER than its sibling in exactly one way, and the same asymmetry is
// why: the summarizer's product is prose a writer can go and read, so a
// summary that never arrived is discoverable. This one's product is a colour,
// so a check that failed, a check that decided the scene had not moved, and a
// check that never ran are the same non-event from the outside. Every check
// therefore reports where it got to (announcePhase), and the two moments worth
// interrupting a sentence for — the first failure of a streak, and giving up —
// carry a message the client turns into a toast.
//
// NOTHING IN HERE MAY THROW INTO THE GENERATION PATH, for the same reason
// nothing in calls.ts or summarize.ts may: losing a tint is a decoration
// problem, losing the writer's paragraph is not.
import "server-only"

import { and, eq } from "drizzle-orm"

import { publishStoryUpsert } from "@/lib/services/commit"
import { getDb } from "@/lib/db/client"
import { getAppSettings, getStory, listStoryRecords } from "@/lib/db/queries"
import { stories } from "@/lib/db/schema"
import { storyVersionBump } from "@/lib/db/story-version"
import {
  recordCallStarted,
  settleCall,
  type CallStart,
} from "@/lib/generation/calls"
import {
  DEFAULT_ATMOSPHERE_MODEL_ID,
  renderAtmosphereRequest,
  renderAtmosphereSystemPrompt,
} from "@/lib/generation/atmosphere-prompt"
import {
  DEFAULT_ATMOSPHERE_DECISION_MODEL_ID,
  fitAtmosphereState,
  interpretAtmosphereDecision,
  renderAtmosphereQuestions,
  renderAtmosphereState,
} from "@/lib/generation/atmosphere-decision"
import { decideOnce, DecisionError } from "@/lib/generation/decide"
import { resolveKeyForModel } from "@/lib/generation/key"
import { listOllamaDecisionModels } from "@/lib/generation/ollama"
import { completeOnce, mapOpenRouterError } from "@/lib/generation/openrouter"
import type {
  DecisionQuestion,
  DecisionResult,
  GenerationUsage,
} from "@/lib/generation/types"
import { STORY_TINTS } from "@/lib/story-tint"
import { publishBus } from "@/lib/sync/bus"
import type { AtmospherePhase } from "@/lib/sync/types"
import {
  isLocalModelId,
  type AtmosphereSettings,
  type GenerationRequestKind,
  type SettledCallStatus,
  type Story,
  type StoryEntry,
  type ThinkingLevel,
} from "@/lib/types"

/**
 * Everything this module touches that is not itself.
 *
 * Injected rather than imported at the call sites, for the reason spelled out
 * on SummaryIo: a background job that reads a database, spends money and
 * publishes to every connected device is otherwise only testable by replacing
 * those modules for the whole process, and this suite shares one.
 *
 * `liveIo` below is the real thing, and is what every production path uses.
 */
export interface AtmosphereIo {
  getStory(storyId: string): Promise<Story | null>
  /** App-wide settings — read for the atmosphere bundle and nothing else. */
  settings(): Promise<{ atmosphere: AtmosphereSettings }>
  /** Null when the model's backend is unconfigured — the offline mock path. */
  apiKey(modelId: string): string | null
  complete(opts: {
    system: string
    user: string
    modelId: string
    thinking: ThinkingLevel
    providerTag: string | null
    temperature: number
    maxTokens: number
    zdr: boolean
    key: string
    signal?: AbortSignal
  }): Promise<{
    text: string
    generationId: string | null
    usage: GenerationUsage | null
  }>
  /**
   * The decision engine's half of the seam. Separate from `complete` rather
   * than a mode of it because the two take and return different things: one
   * sends prose and gets prose, the other sends typed questions and gets
   * probabilities, and collapsing them would mean a union at every call site
   * to save one method here.
   */
  /**
   * The per-prompt token window a decision model refuses to exceed, or null
   * when it is roomy enough not to matter (every OpenRouter one).
   */
  decisionWindow(modelId: string): Promise<number | null>
  decide(opts: {
    state: Record<string, unknown>
    questions: Record<string, DecisionQuestion>
    modelId: string
    zdr: boolean
    key: string
    signal?: AbortSignal
  }): Promise<DecisionResult>
  openCall(call: CallStart): Promise<void>
  settle(
    id: string,
    outcome: {
      status: SettledCallStatus
      generationId: string | null
      usage: GenerationUsage | null
    }
  ): Promise<void>
  /**
   * Persists the two numbers, unless the writer pinned a colour while the
   * check was in flight. Resolves to whether anything was written; false means
   * the press won and there is nothing to announce.
   */
  writeTint(
    storyId: string,
    tint: { hue: number; strength: number }
  ): Promise<boolean>
  announceChanged(storyId: string): void
  acceptChoice?(
    story: Story,
    choice: TintChoice
  ): Promise<"kept" | "painted" | null>
  /**
   * Where this check is, for the sparkle in the inspector and the chip in the
   * header. Every check that announces "checking" announces exactly one
   * terminal phase afterwards — a spinner with no ending is worse than no
   * spinner, because it is a lie about work that is still happening.
   */
  announcePhase(
    storyId: string,
    phase: AtmospherePhase,
    message: string | null
  ): void
}

export const liveIo: AtmosphereIo = {
  // The windowed read, on purpose: it reports the whole manuscript's word
  // count either way, and its tail is sized to cover the composition window —
  // an order of magnitude more prose than the few hundred words read here.
  // Only the summarizer pays for `full`, because only it wants what fell out.
  getStory: (storyId) => getStory(storyId),
  settings: getAppSettings,
  apiKey: resolveKeyForModel,
  complete: completeOnce,
  decide: decideOnce,
  async decisionWindow(modelId) {
    if (!isLocalModelId(modelId)) return null
    const model = (await listOllamaDecisionModels()).find(
      (m) => m.id === modelId
    )
    return model && model.contextLength > 0 ? model.contextLength : null
  },
  openCall: recordCallStarted,
  settle: settleCall,
  async writeTint(storyId, tint) {
    const db = await getDb()
    // The predicate is the race guard: a check reads tintAuto and then sits at
    // the provider for up to thirty seconds, and a swatch pressed in that
    // window pins the story (tint_auto = false) before this write lands. The
    // press must win — re-checking the flag here would still lose to a write
    // in between, so the flag is checked IN the write, where it cannot.
    const updated = await db
      .update(stories)
      .set({
        tintHue: tint.hue,
        tintStrength: tint.strength,
        updatedAt: storyVersionBump(new Date().toISOString()),
      })
      .where(and(eq(stories.id, storyId), eq(stories.tintAuto, true)))
      .returning({ id: stories.id })
    if (updated.length > 0) {
      // Detached run-loop path — no request to revalidate, so publish
      // straight to the bus (mirrors lib/generation/live.ts). The entity
      // upsert IS the announcement now; see announceChanged below.
      const [rec] = await listStoryRecords({ storyId })
      if (rec) publishStoryUpsert(rec.row, null)
    }
    return updated.length > 0
  },
  // The manual swatch and the checkOnce caller both call this after a paint;
  // for the auto-tint write it would duplicate the entity upsert writeTint
  // just published above, so it is a no-op here. Kept in the interface (and
  // still exercised by the AtmosphereIo test double) because "announce a
  // paint" is still the right shape for an io that has no other way to.
  announceChanged() {},
  announcePhase(storyId, phase, message) {
    publishBus({ kind: "atmosphere", storyId, phase, message })
  },
}

/**
 * The manuscript tail the model reads, in words.
 *
 * Enough to hold a scene and not much more. The question is "where is this
 * story now", and older prose answers a question that has already been asked —
 * a longer tail would only let a chapter that is over out-vote the one that is
 * running.
 */
const TAIL_WORDS = 500
/**
 * How often to ask is a SETTING (AtmosphereSettings.passagesBetweenChecks),
 * not a constant here, and this note is what used to be one.
 *
 * It was 150 words, chosen as "about two or three passages" — a number picked
 * for the writer, out of their reach, in a unit they never see. The cadence a
 * story wants is not knowable from here: terse exchanges and long narration
 * move at completely different speeds. Only a story this process has never
 * looked at bypasses it — see shouldCheck.
 */
/**
 * The output cap is a SETTING (AtmosphereSettings.maxTokens), not a constant
 * here, and this note is what used to be a constant.
 *
 * Reasoning tokens spend against the same cap as the answer, and a model can
 * reason whether or not this app asked it to — gpt-oss-20b reasons past a
 * 200-token cap with thinking off, returns no content at all, and reads to the
 * parser below as a model that will not answer. Sizing the cap from the
 * thinking LEVEL was the version of this that looked right and was wrong: the
 * level says what we asked for, not what the model does. The writer picks the
 * model, so the writer gets the number.
 */
/** How long one check may take before it is abandoned as hung. */
const ATMOSPHERE_TIMEOUT_MS = 30_000
/**
 * Consecutive failures before this story stops trying.
 *
 * Same three strikes as the summarizer and for the same reason: retrying is
 * free, which is right for a rate limit and wrong for a retired model that
 * would otherwise fire a doomed call after every turn forever. Unlike the
 * summarizer, tripping is silent — see noteFailure.
 */
const FAILURE_LIMIT = 3

/**
 * Held on globalThis for the same reason the run registry and the summarizer's
 * are: dev HMR re-evaluates this module while a check is still in flight
 * against the old copy, and two registries means the per-story guard stops
 * guarding.
 */
const globalForAtmosphere = globalThis as unknown as {
  __draftZeroAtmosphere?: {
    /** Stories with a check in flight — one at a time, the whole concurrency rule. */
    inFlight: Set<string>
    anchored: Set<string>
    pending: Map<string, AtmosphereIo>
    /** Consecutive failures per story; cleared by any success. */
    failures: Map<string, number>
    /** Stories that have given up until the process restarts. */
    tripped: Set<string>
    /**
     * Manuscript length, in words, when this story was last asked about.
     *
     * In memory rather than on the story for the same reason the failure count
     * is: it is runtime state about a process, not a fact about a manuscript.
     * A restart costs one extra check per story, which is a cent and a colour
     * that may improve — nothing worth a column and a migration.
     */
    checkedAt: Map<string, number>
  }
}

const registry = (globalForAtmosphere.__draftZeroAtmosphere ??= {
  inFlight: new Set(),
  anchored: new Set(),
  pending: new Map(),
  failures: new Map(),
  tripped: new Set(),
  checkedAt: new Map(),
})
registry.inFlight ??= new Set()
registry.pending ??= new Map()
registry.anchored ??= new Set()
registry.failures ??= new Map()
registry.tripped ??= new Set()
registry.checkedAt ??= new Map()

/**
 * Let the story recolour the room if it has moved somewhere new. Safe to call
 * after every turn; the common answer is to do nothing.
 *
 * Never awaited by the caller and never throws — the promise is floated so a
 * writer's turn finishes at the moment their prose lands, not when an opinion
 * about its mood finishes.
 */
export function scheduleAtmosphere(storyId: string): void {
  void runAtmosphereForStory(storyId).catch((err) => {
    // Unreachable in principle: the runner handles its own failures. Here so
    // that a bug in the handling cannot take the process down with it.
    console.error("[atmosphere] escaped", err)
  })
}

/**
 * The awaitable form. `scheduleAtmosphere` is the one the run loop uses; this
 * one exists because "did it ask, and what did it conclude" is only answerable
 * by waiting, and the gate and the breaker are the parts worth pinning.
 */
export async function runAtmosphereForStory(
  storyId: string,
  io: AtmosphereIo = liveIo
): Promise<void> {
  if (atmosphereIsStopped(storyId)) return
  if (registry.inFlight.has(storyId)) {
    // Anchored fallback can only write to the current passage. Keep the latest one.
    if (io.acceptChoice || registry.anchored.has(storyId))
      registry.pending.set(storyId, io)
    return
  }
  registry.inFlight.add(storyId)
  if (io.acceptChoice) registry.anchored.add(storyId)
  try {
    await checkOnce(storyId, io)
  } catch (err) {
    console.error("[atmosphere] failed", err)
    // noteFailure is terminal for the spinner as well as for the breaker:
    // checkOnce may have already announced "checking" before whatever threw.
    noteFailure(storyId, io, "The atmosphere check didn't finish.")
  } finally {
    registry.anchored.delete(storyId)
    registry.inFlight.delete(storyId)
    const next = registry.pending.get(storyId)
    if (next) {
      registry.pending.delete(storyId)
      await runAtmosphereForStory(storyId, next)
    }
  }
}

export function atmosphereIsStopped(storyId: string): boolean {
  return registry.tripped.has(storyId)
}

export function clearAtmosphereFailureStreak(storyId: string): void {
  registry.failures.delete(storyId)
}

async function checkOnce(storyId: string, io: AtmosphereIo): Promise<void> {
  const story = await io.getStory(storyId)
  if (story === null) return

  // Read before the gate rather than after it, because the gate's threshold is
  // now one of the settings. Costs a single-row indexed read on turns that
  // decline, against a generation that just cost seconds and cents.
  const { atmosphere } = await io.settings()
  if (
    !story.tintAuto ||
    (!io.acceptChoice && !shouldCheck(story, atmosphere.passagesBetweenChecks))
  )
    return

  // Which engine answers is the writer's choice, and it decides the model as
  // well as the route. Each engine keeps its own model column: modelId holds a
  // LANGUAGE model, and sending it down the decision route would 404.
  const useDecision = atmosphere.engine === "decision"
  const modelId = useDecision
    ? (atmosphere.decisionModelId ?? DEFAULT_ATMOSPHERE_DECISION_MODEL_ID)
    : (atmosphere.modelId ?? DEFAULT_ATMOSPHERE_MODEL_ID)
  const key = io.apiKey(modelId)
  // No key means the app is running on the offline mock. A fabricated summary
  // is at least visibly a fabrication; a fabricated colour is indistinguishable
  // from taste, and the writer would spend the evening wondering why their
  // comedy went abyssal. Nothing is written and nothing is a failure.
  if (key === null) return
  // Announced here rather than at the top of the function: everything above is
  // the gate, and the gate declining is not work — a spinner for it would
  // blink after every turn and mean nothing.
  io.announcePhase(storyId, "checking", null)
  const callId = crypto.randomUUID()
  const requestKind: GenerationRequestKind = "atmosphere"
  // Opened before the request for the same reason a generation's row is: a call
  // that dies mid-flight was still billed, and this is the only trace it leaves.
  //
  // Same requestKind for both engines, deliberately. It is one job with one
  // budget, and splitting the kind would split every total on the usage page
  // the day a writer tried the other engine.
  await io.openCall({
    id: callId,
    storyId,
    origStoryId: storyId,
    storyTitle: story.title,
    requestKind,
    modelId,
    // A decision model neither reasons nor routes, so both columns record what
    // was true of the call rather than what the unused half of the bundle says.
    thinking: useDecision ? "off" : atmosphere.thinking,
    providerName: useDecision ? null : atmosphere.providerTag,
  })

  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), ATMOSPHERE_TIMEOUT_MS)
  try {
    // Both engines answer the same question and are read into the same verdict,
    // so everything from here down — the write, the settle, the watermark, the
    // phase — is shared and neither engine gets its own copy of it.
    const verdict = useDecision
      ? await askDecisionEngine(
          io,
          story,
          atmosphere,
          modelId,
          key,
          abort.signal
        )
      : await askLanguageModel(
          io,
          story,
          atmosphere,
          modelId,
          key,
          abort.signal
        )
    const { choice } = verdict
    if (choice === null) {
      // An answer that cannot be used is a failed check, not a story that
      // should lose its colour. Nothing is written, and it counts toward the
      // breaker because neither engine starts answering differently on the
      // next turn.
      await io.settle(callId, {
        status: "error",
        generationId: verdict.generationId,
        usage: verdict.usage,
      })
      noteFailure(storyId, io, verdict.why)
      return
    }

    // The write comes BEFORE the settle, exactly as storeRecap does in
    // summarize.ts: a write that fails must land in the catch against a row
    // that is still open, not double-settle one already marked "ok" — settle's
    // error arm binds NULL over usage that was real and billed.
    //
    // A model naming the colour the story is already wearing means keep, and
    // writing it would push a change event at every open device to tell them
    // nothing changed.
    let phase: "kept" | "painted" | null = "kept"
    if (io.acceptChoice) {
      phase = await io.acceptChoice(story, choice)
    } else if (choice !== "keep" && choice.id !== currentTintId(story)) {
      const painted = await io.writeTint(storyId, {
        hue: choice.hue,
        strength: choice.strength,
      })
      if (painted) {
        phase = "painted"
        io.announceChanged(storyId)
      }
    }
    await io.settle(callId, {
      status: "ok",
      generationId: verdict.generationId,
      usage: verdict.usage,
    })
    // Advanced on "keep" exactly as on a repaint. The question that was asked
    // was "has this story moved", and "no" is an answer — re-asking it every
    // turn until it says yes is how a hysteresis gate turns into a per-turn
    // call with extra steps.
    if (!io.acceptChoice) registry.checkedAt.set(storyId, passageCount(story))
    if (phase) clearAtmosphereFailureStreak(storyId)
    io.announcePhase(storyId, phase ?? "kept", null)
  } catch (err) {
    // A refusal and a fault settle the row identically: both are billed at zero
    // and both leave the story wearing what it was wearing.
    await io.settle(callId, {
      status: abort.signal.aborted ? "aborted" : "error",
      generationId: null,
      usage: null,
    })
    // A DecisionError was already phrased for the writer who reads it in a
    // toast; mapOpenRouterError only knows the SDK's error class and would
    // flatten it to the generic sentence.
    const message =
      err instanceof DecisionError
        ? err.message
        : mapOpenRouterError(err).message
    console.error("[atmosphere]", message)
    noteFailure(
      storyId,
      io,
      abort.signal.aborted ? "The atmosphere check timed out." : message
    )
  } finally {
    clearTimeout(timer)
  }
}

/** What the story should wear, or null when the engine's reply could not be used. */
type TintChoice = "keep" | { id: string; hue: number; strength: number }

/**
 * One engine's answer, reduced to what the runner acts on.
 *
 * The two engines fail in completely different ways — one returns prose that
 * is not a tint name, the other returns probabilities that do not clear a
 * threshold — and `why` is where that difference is spent. It is the sentence
 * a writer reads in a toast, so each engine phrases its own; everything else
 * about a failure is handled identically and lives in checkOnce.
 */
interface Verdict {
  choice: TintChoice | null
  /** Only read when `choice` is null. */
  why: string
  generationId: string | null
  usage: GenerationUsage | null
}

/** The prose engine: a system turn, a user turn, and one word back. */
async function askLanguageModel(
  io: AtmosphereIo,
  story: Story,
  atmosphere: AtmosphereSettings,
  modelId: string,
  key: string,
  signal: AbortSignal
): Promise<Verdict> {
  const result = await io.complete({
    system: renderAtmosphereSystemPrompt(currentTintId(story) !== null),
    user: renderAtmosphereRequest({
      current: currentTintId(story),
      tail: manuscriptTail(story.entries, TAIL_WORDS),
      memory: story.memory,
    }),
    modelId,
    thinking: atmosphere.thinking,
    providerTag: atmosphere.providerTag,
    temperature: atmosphere.temperature,
    maxTokens: atmosphere.maxTokens,
    // Both, ORed — see the same line in summarize.ts. It is the story's prose
    // on the wire, and a manuscript that requires zero retention does not
    // stop requiring it because a different bundle sent it.
    zdr: atmosphere.zdr || story.settings.zdr,
    key,
    signal,
  })
  const choice = parseChoice(result.text)
  return {
    choice,
    why:
      choice === null ? refusalMessage(modelId, result.text, result.usage) : "",
    generationId: result.generationId,
    usage: result.usage,
  }
}

/**
 * The decision engine: one round trip, two typed questions, read against the
 * writer's confidence threshold.
 *
 * Both questions go in a single call because the provider answers a question
 * set in parallel — a second question costs its own input tokens and almost no
 * additional time, where a second call would cost both again. So there is no
 * "ask whether it fits, then ask what fits if it does not"; both answers
 * always come back, and interpretAtmosphereDecision decides which of them
 * mattered.
 */
async function askDecisionEngine(
  io: AtmosphereIo,
  story: Story,
  atmosphere: AtmosphereSettings,
  modelId: string,
  key: string,
  signal: AbortSignal
): Promise<Verdict> {
  const current = currentTintId(story)
  const questions = renderAtmosphereQuestions(current)
  const tail = manuscriptTail(story.entries, TAIL_WORDS)
  const window = await io.decisionWindow(modelId)
  const result = await io.decide({
    state:
      window === null
        ? renderAtmosphereState({ tail, memory: story.memory })
        : fitAtmosphereState({
            tail,
            memory: story.memory,
            questions,
            windowTokens: window,
          }),
    questions,
    modelId,
    // ORed exactly as the prose engine's is, and for the same reason: the
    // manuscript tail is on the wire either way.
    zdr: atmosphere.zdr || story.settings.zdr,
    key,
    signal,
  })
  const decided = interpretAtmosphereDecision(result.answers, {
    current,
    minConfidence: atmosphere.minConfidence,
  })
  return {
    choice:
      decided.kind === "unreadable"
        ? null
        : decided.kind === "keep"
          ? "keep"
          : { id: decided.id, hue: decided.hue, strength: decided.strength },
    // Named for the engine rather than the model, because the writer chose an
    // engine — "the decision model" is a phrase the Settings card also uses,
    // and a toast naming a provider slug they never typed is a riddle.
    why:
      decided.kind === "unreadable"
        ? `The decision model's answer couldn't be used (${decided.why}).`
        : "",
    generationId: result.generationId,
    usage: result.usage,
  }
}

/**
 * Whether this story is worth a call right now.
 *
 * Two gates, and they are the whole cost story. `tintAuto` is the writer's
 * answer to "may you choose at all" — a hue they picked by hand turns it off,
 * and nothing here may overrule that. The passage watermark is the answer to
 * "has anything happened since you last looked", and its threshold is the
 * writer's too (AtmosphereSettings.passagesBetweenChecks): a story of terse
 * exchanges and one of long narration move at completely different speeds.
 *
 * The first look this process takes at a story is eager — for a new story that
 * is the difference between the feature existing and the room staying grey —
 * but only the first. An untinted story whose model answered "keep" waits like
 * any other: a bypass keyed on the hue would re-ask after every single turn
 * until it changed its mind, at full price each time.
 */
function shouldCheck(story: Story, passagesBetweenChecks: number): boolean {
  if (!story.tintAuto) return false
  const since = registry.checkedAt.get(story.id)
  if (since === undefined) return true
  const grown = passageCount(story) - since
  // A watermark ABOVE the story's own length is not a story that has shrunk
  // below its last check — it is a number that no longer means what it meant
  // when it was written. Both readings want the same answer, which is why one
  // line covers them:
  //
  // - The writer rewound. The manuscript really is shorter, the scene really
  //   did change, and waiting for it to grow back past a mark set in a future
  //   that no longer exists would mute the picker for the whole rewritten
  //   stretch.
  // - The unit changed under it. This one is not hypothetical: the watermark
  //   counted words until it counted passages, the registry lives on
  //   globalThis and survives a hot reload, and every story open at that
  //   moment was left comparing ~100 passages against ~7000 words. Nothing
  //   said so — the gate simply declined, forever, with no ledger row and no
  //   log line.
  if (grown < 0) return true
  return grown >= passagesBetweenChecks
}

/**
 * Active passages in the whole manuscript, not just the loaded window.
 *
 * `entries` is a tail when the story is long, so its length alone would answer
 * "how far has this story come" with the size of a viewport — and a watermark
 * that shrinks makes the gate fire on a story that has not moved.
 */
function passageCount(story: Story): number {
  return (story.entriesBefore ?? 0) + story.entries.length
}

/** The tint id the story is wearing, or null when it is untinted or off-palette. */
function currentTintId(story: Story): string | null {
  if (story.tintHue === null) return null
  const tint = STORY_TINTS.find((candidate) => candidate.hue === story.tintHue)
  return tint?.id ?? null
}

/**
 * The reply, as a decision — or null, which means the model did not answer the
 * question it was asked.
 *
 * Strict on purpose, with exactly one concession: punctuation and quoting are
 * stripped, so `"ember."` counts and `I'd say ember` does not. The concession
 * costs nothing (a model that wrapped one word in quotes still answered in one
 * word) and the strictness is load-bearing (anything that survives is written
 * into a stylesheet, and a model narrating its reasoning must be told so by the
 * breaker rather than by the writer noticing the colour never changes).
 */
function parseChoice(
  text: string
): "keep" | { id: string; hue: number; strength: number } | null {
  const raw = text.trim()
  // A sentence is not a one-word answer, and the longest legal one is nine
  // characters. Checked before the strip so that stripping cannot turn prose
  // into an accidental match.
  if (raw.length > 16) return null
  const word = raw.toLowerCase().replace(/[^a-z]/g, "")
  if (word === "keep") return word
  const tint = STORY_TINTS.find((candidate) => candidate.id === word)
  return tint === undefined
    ? null
    : { id: tint.id, hue: tint.hue, strength: tint.strength }
}

/**
 * The last `maxWords` words of the manuscript, newest passages last.
 *
 * Walks backwards and stops, rather than joining the whole manuscript and
 * slicing: this runs after every turn on stories that may be a hundred thousand
 * words long, and the tail is a fixed few hundred. Passage boundaries are kept
 * — the model is reading prose, and a paragraph cut mid-sentence at the front
 * is the one place it might mistake a formatting artifact for a mood.
 */
function manuscriptTail(entries: StoryEntry[], maxWords: number): string {
  const chosen: string[] = []
  let words = 0
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const text = entries[index]!.text.trim()
    if (text === "") continue
    chosen.push(text)
    words += text.split(/\s+/).length
    if (words >= maxWords) break
  }
  return chosen.reverse().join("\n\n")
}

/**
 * Count a failure, and trip once they stop looking transient.
 *
 * The only place failure is reported, which is why the diagnosis is passed in
 * rather than assembled here: the caller knows whether the model refused, timed
 * out, or spent its budget thinking, and that sentence is the difference
 * between a writer changing a setting and a writer wondering what broke.
 *
 * Two of the three failures in a streak are silent on purpose. The middle one
 * is the same news as the first, delivered to somebody mid-sentence who has
 * already been told.
 */
function noteFailure(storyId: string, io: AtmosphereIo, why: string): void {
  const count = (registry.failures.get(storyId) ?? 0) + 1
  registry.failures.set(storyId, count)
  if (count < FAILURE_LIMIT) {
    // Every failure ends the spinner; only the FIRST of a streak carries a
    // message. The second says the same thing the first did, to a writer who
    // has been told once and is mid-sentence.
    io.announcePhase(storyId, "failed", count === 1 ? why : null)
    return
  }
  registry.tripped.add(storyId)
  console.error(
    `[atmosphere] giving up on ${storyId} after ${FAILURE_LIMIT} failures`
  )
  // Names the setting, not the model: the decision engine's model is pinned and
  // has no picker, and what actually clears the breaker is saving any atmosphere
  // setting at all.
  io.announcePhase(
    storyId,
    "stopped",
    `${why} The atmosphere picker has stopped for this story — change any atmosphere setting to start it again.`
  )
}

/**
 * What to tell the writer about a reply that was not one word.
 *
 * The empty-reply case is worth its own sentence because it is the one that
 * looks like nothing at all and has a specific fix: a model that reasons
 * spends the output cap thinking, hits it, and returns no content — which is
 * indistinguishable from a broken key or a bad prompt unless somebody says so.
 * The usage block is how we know that is what happened.
 */
function refusalMessage(
  modelId: string,
  text: string,
  usage: GenerationUsage | null
): string {
  if (text.trim() === "") {
    return (usage?.reasoningTokens ?? 0) > 0
      ? `${modelId} used its whole token budget thinking and answered nothing. Raise Max tokens in Settings, or pick a model that doesn't reason.`
      : `${modelId} returned an empty answer for the atmosphere check.`
  }
  return `${modelId} didn't answer the atmosphere check with a colour.`
}

/**
 * Forget every story that gave up.
 *
 * Called when the atmosphere bundle is edited: the strikes were against the
 * old settings, and the writer changing them is the writer fixing the thing
 * the breaker was protecting against. Failure counts go too — a story one
 * strike from tripping should not trip on the new model's first blip.
 */
export function clearAtmosphereBreaker(): void {
  registry.tripped.clear()
  registry.failures.clear()
}

/** Test seam: forget every story's failure history and watermark. */
export function resetAtmosphereState(): void {
  registry.anchored.clear()
  registry.pending.clear()
  registry.inFlight.clear()
  registry.failures.clear()
  registry.tripped.clear()
  registry.checkedAt.clear()
}
