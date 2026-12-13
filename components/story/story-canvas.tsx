"use client"

import * as React from "react"
import { Loader2 } from "lucide-react"

import { loadOlderEntries } from "@/lib/actions/entries"
import { mergeWindowedEntries, reconcileHeldEntries } from "@/lib/story-window"
import type { Story, StoryEntry, StoryImage } from "@/lib/types"
import { cn } from "@/lib/utils"
import { formatDateShort } from "@/lib/format"
import { Badge } from "@/components/ui/badge"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { CanvasEmptyState } from "@/components/story/canvas-empty-state"
import { Prose } from "@/components/story/prose"
import { StoryEntryBlock } from "@/components/story/story-entry-block"
import { ImageBlock } from "@/components/story/image-block"
import { TurnDetails, TurnViews } from "@/components/story/turn-details"
import {
  manuscriptTurns,
  turnFailed,
  type TurnProgress,
} from "@/lib/story/turn-progress"
import { useStoryEngine } from "@/hooks/use-story-engine"
import { useTurnDisplay } from "@/hooks/use-turn-display"
import { StreamingBlock } from "@/components/story/streaming-block"
import type { GenerationStatus } from "@/hooks/use-generation"
import type { ImageJob } from "@/hooks/use-image-generation"

/** How close to the bottom the reader must be for streaming to keep scrolling. */
const STICK_THRESHOLD_PX = 120

/**
 * How long the viewport must be scroll-quiet before a fetched page of older
 * passages is allowed to land. Long enough to outlast the gap between two
 * momentum scroll events, short enough that a page appears the moment a flick
 * settles.
 */
const SCROLL_REST_MS = 120

/**
 * How recently a touch must have moved for the scroller to count as
 * finger-driven. Touch momentum on iOS is an animation that owns the scroll
 * position; wheel and trackpad momentum on macOS arrive as plain events, and
 * a programmatic write between events holds.
 */
const TOUCH_ACTIVE_MS = 700

/**
 * How many passages are put in the DOM to begin with, and how many more each
 * scroll-up reveals.
 *
 * The server's window is sized for the PROMPT — the context budget in
 * characters plus slack — so any manuscript smaller than that budget arrives
 * whole, and used to be rendered whole. A 167-passage story that fits in a
 * 16k-token window is 140k characters of DOM built on every visit, which is
 * most of what made switching to a long story slow (markedly worse in Safari,
 * whose layout cost over that many blocks is higher).
 *
 * So the window here is a RENDER bound, independent of the data: every entry
 * stays in memory, which is what keeps the inspector's context meter honest —
 * it composes the real prompt from story.entries and would under-report if the
 * canvas could take entries away.
 */
const INITIAL_RENDER_ENTRIES = 30
const RENDER_PAGE_ENTRIES = 30

// Landing at the live edge must happen before the browser paints, otherwise the
// canvas flashes the top of the manuscript on every story open.
const useIsomorphicLayoutEffect =
  typeof window === "undefined" ? React.useEffect : React.useLayoutEffect

export function StoryCanvas({
  story,
  turnLines,
  progress,
  status,
  busy,
  streamingText,
  optimisticUserText,
  optimisticUserPending,
  removingEntryIds,
  imageJob,
  onImageStop,
  onImageRetry,
  onImageEditPrompt,
  onRetry,
  onSuggestion,
}: {
  story: Story
  /** What each passage's turn changed, by passage id. */
  turnLines: ReadonlyMap<string, string>
  progress: TurnProgress | null
  status: GenerationStatus
  busy: boolean
  streamingText: string
  optimisticUserText: string | null
  optimisticUserPending: boolean
  removingEntryIds: string[]
  /** The illustration being drawn right now, or null. Rendered at the live edge. */
  imageJob: ImageJob | null
  onImageStop: () => void
  /** Another draw of an existing picture — the slot it joins comes from the image. */
  onImageRetry: (image: StoryImage, modelId?: string) => void
  /** Loads a picture's prompt back into the composer. */
  onImageEditPrompt: (image: StoryImage) => void
  /** Regenerates the last passage. It takes no id: nothing else is retryable. */
  onRetry: () => void
  onSuggestion: (text: string) => void
}) {
  const contentRef = React.useRef<HTMLDivElement>(null)
  // Sticky by default; flipped off the moment the reader scrolls away.
  const stickToBottomRef = React.useRef(true)
  // The initial landing at the live edge happens ONCE per story mount. The
  // landing effect below can legitimately re-run without a remount — dev Fast
  // Refresh re-runs every effect on a hot update — and re-pinning then throws
  // a reader who has scrolled up back to the bottom of the manuscript.
  const landedRef = React.useRef(false)

  // Older passages paged in on scroll-up. The server ships only a tail of a
  // long manuscript (Story.hasMoreBefore); the rest arrives here in pages,
  // held in state that survives router.refresh() — this component lives in
  // the story-keyed editor subtree, so an RSC refresh re-renders it without
  // remounting, and a story switch resets everything.
  const [older, setOlder] = React.useState<StoryEntry[]>([])
  // Null defers to the fresh server answer; set once the first page reports.
  const [hasMoreOlder, setHasMoreOlder] = React.useState<boolean | null>(null)
  const olderSentinelRef = React.useRef<HTMLDivElement>(null)
  /** The oldest loaded position — the next page's cursor. */
  const olderCursorRef = React.useRef<number | null>(null)
  /** A fetch on the wire. Separate from the buffer: fetch-ahead fills the
      buffer long before anyone asks to land it. */
  const inFlightRef = React.useRef(false)
  /** Whether pages beyond the buffered one exist — the prefetch stop. */
  const hasMoreRef = React.useRef<boolean | null>(null)
  /** The reader is at the edge and wants the next page as soon as it exists. */
  const landWantedRef = React.useRef(false)
  /** scrollHeight captured just before a prepend, for scroll anchoring. */
  const anchorRef = React.useRef<{ height: number } | null>(null)
  /** How many of the loaded passages are actually rendered, counted from the
      live edge. Grows on scroll-up; never shrinks while a story is open. */
  const [renderCount, setRenderCount] = React.useState(INITIAL_RENDER_ENTRIES)
  /** Loaded-but-not-rendered passages, read by requestLand without re-arming
      the callback on every reveal. */
  const hiddenCountRef = React.useRef(0)
  /**
   * Passages hidden ahead of the server's answer. A delete or a rewind takes
   * its prose off the canvas on the click, not a round trip later — and a
   * rewind from a passage the reader scrolled up to is the case that needs it
   * most, because the prose it cuts lives in `older`, which no revalidation
   * touches.
   *
   * An id stays here exactly as long as the loaded data still carries it —
   * the pruning below drops it in the same commit the read does. That is what
   * keeps the set from outliving its write: an undo that restores a rewound
   * passage finds no entry here holding it hidden.
   */
  const [removedIds, setRemovedIds] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )
  /** The rendered manuscript, for the removal callback — a ref so the callback
      stays stable and the memoised blocks do not re-render on every commit. */
  const loadedRef = React.useRef<StoryEntry[]>([])
  /** A reveal of already-loaded prose waiting on the same rest gate a fetched
      page waits on: growing the rendered slice prepends DOM exactly as a page
      does, so it needs the same compensation and the same timing. */
  const pendingGrowRef = React.useRef(false)
  /** A resolved page waiting for the scroller to come to rest. */
  const pendingPageRef = React.useRef<{
    entries: StoryEntry[]
    windowStartPosition: number | null
    hasMore: boolean
  } | null>(null)
  const flushTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  /** Last scroll event on the viewport, for the at-rest gate below. */
  const lastScrollAtRef = React.useRef(0)
  /** Last touchmove — while recent, landings take the at-rest path. */
  const lastTouchAtRef = React.useRef(0)
  /** Set when a compensation write is observed being swallowed: this engine
      animates scroll positions over our writes, so stop racing it and take
      the at-rest path for every later landing this mount. */
  const engineSwallowsRef = React.useRef(false)
  /** What the last compensation wrote, for the swallow check one frame on. */
  const compensationRef = React.useRef<{
    expected: number
    grown: number
    retried: boolean
  } | null>(null)

  // Live means the provider still owns the passage. `settling` is neither live
  // nor idle: the prose is finished and rendered from the local buffer while its
  // row is in flight, so the block stays but the caret and the Stop affordance
  // go — and the hook empties the buffer in the commit that delivers the row.
  const live =
    status === "pending" || status === "thinking" || status === "streaming"
  const showTail = live || streamingText !== ""
  const removing = new Set(removingEntryIds)
  // Paged-in prose first, then the server tail; the tail's copy wins any
  // overlap — the window can slide back across passages already paged in.
  const merged = mergeWindowedEntries(older, story.entries)

  // An optimistic hide is released the moment the data agrees with it, and an
  // id the data no longer carries is dropped here rather than in an effect —
  // it is derived from the read, not synchronised with it. Doing it in render
  // is also what keeps the prose from flickering back: the id stops hiding a
  // row in the very commit that stops delivering it, with no frame in between.
  // Skipped entirely while nothing is pending, which is every frame of a
  // generation — this walks the whole loaded manuscript.
  let hidden = removedIds
  if (hidden.size > 0) {
    const present = new Set(merged.map((entry) => entry.id))
    const kept = new Set([...hidden].filter((id) => present.has(id)))
    if (kept.size !== hidden.size) {
      hidden = kept
      // The render-phase adjustment React sanctions for state that follows
      // props: it re-renders this component before anything paints.
      setRemovedIds(kept)
    }
  }

  const loaded = merged.filter(
    (entry) => !removing.has(entry.id) && !hidden.has(entry.id)
  )
  // The tail of what is loaded. Slicing from the END is what makes a new
  // passage always visible: generation appends, so the live edge is never the
  // part being withheld.
  const hiddenCount = Math.max(0, loaded.length - renderCount)
  const entries = hiddenCount > 0 ? loaded.slice(hiddenCount) : loaded
  // Either kind of "older" keeps the sentinel alive: prose already loaded but
  // not yet rendered, or pages the server still holds.
  const moreAbove =
    hiddenCount > 0 || (hasMoreOlder ?? story.hasMoreBefore ?? false)
  // Committed rather than written during render: the sentinel that reads this
  // ref only fires after paint, so the commit is early enough.
  useIsomorphicLayoutEffect(() => {
    hiddenCountRef.current = hiddenCount
    loadedRef.current = loaded
  })

  /**
   * Hide a passage — and, for a rewind, everything the cut takes with it —
   * before the action that removes it has answered. Returns the undo, for the
   * caller to run if the server refuses: the prose comes straight back.
   *
   * The ids are resolved HERE rather than passed in because this is where the
   * manuscript is assembled; a block knows how many passages follow it (that
   * is what it counts in the confirmation) but not which ones.
   */
  const removeOptimistically = React.useCallback(
    (entryId: string, scope: "passage" | "rewind") => {
      const shown = loadedRef.current
      const at = shown.findIndex((entry) => entry.id === entryId)
      const cut =
        scope === "passage"
          ? [entryId]
          : at === -1
            ? []
            : shown.slice(at + 1).map((entry) => entry.id)
      if (cut.length === 0) return () => {}
      setRemovedIds((prev) => new Set([...prev, ...cut]))
      return () =>
        setRemovedIds((prev) => {
          const next = new Set(prev)
          for (const id of cut) next.delete(id)
          return next
        })
    },
    []
  )

  // Passages and pictures share one ordering sequence (see nextStoryPosition),
  // so the manuscript is a single list sorted by position — no interleaving
  // rules, no tie-breaks, and an image sits exactly where it was asked for.
  // Fixtures that build entries without positions fall back to array index,
  // which is only comparable to image positions because those fixtures append
  // their images after the prose.
  const timeline: (
    | { kind: "entry"; at: number; index: number; entry: StoryEntry }
    | { kind: "image"; at: number; image: StoryImage }
  )[] = [
    ...entries.map((entry, index) => ({
      kind: "entry" as const,
      at: entry.position ?? index,
      index,
      entry,
    })),
    ...story.images.map((image) => ({
      kind: "image" as const,
      at: image.position,
      image,
    })),
  ].sort((a, b) => a.at - b.at)

  const { engine } = useStoryEngine()
  const display = useTurnDisplay()
  const recent = manuscriptTurns(engine?.recentTurns ?? [], progress)
  const current = recent[0]
  const tailTurn = showTail
    ? progress
    : current?.status && !current.entryId && !current.userEntryId
      ? current
      : null
  const earlierFailures = recent.filter(
    (turn) =>
      turn.runId !== tailTurn?.runId &&
      turn.status &&
      !turn.entryId &&
      !turn.userEntryId &&
      turnFailed(turn)
  )
  const hasContent =
    earlierFailures.length > 0 ||
    tailTurn !== null ||
    timeline.length > 0 ||
    optimisticUserText !== null ||
    showTail

  const getViewport = React.useCallback(
    () =>
      contentRef.current?.closest<HTMLElement>(
        '[data-slot="scroll-area-viewport"]'
      ) ?? null,
    []
  )

  // Paging is a two-stage pipeline: a background FETCH keeps the next page
  // buffered ahead of need, and a rest-gated LANDING applies it. The split is
  // what makes the edge feel immediate — by the time the reader arrives, the
  // network round trip has already happened, and the only remaining costs are
  // the rest gate and the commit.
  //
  // A prepend only ever lands while the scroller is AT REST. Safari (the
  // finger-driven Safaris especially) runs momentum and rubber-band scrolling
  // as an animation that overrides programmatic scrollTop writes — so a
  // compensation applied mid-flick is silently swallowed and the reader is
  // dumped at an uncompensated position: the "scroll up and get thrown back"
  // bug. Deferring the WHOLE application (prepend + compensation together)
  // until the viewport has been quiet for a beat sidesteps the entire class:
  // at-rest writes are honored everywhere.
  //
  // Self-rescheduling closures reach themselves through refs: the timer may
  // outlive the render that armed it.
  const flushRef = React.useRef<(() => void) | null>(null)
  const fetchRef = React.useRef<(() => Promise<void>) | null>(null)
  const flushPendingPage = React.useCallback(() => {
    const grow = pendingGrowRef.current
    const page = pendingPageRef.current
    if (!grow && !page) return
    // Wheel-driven scrolling lands immediately: macOS momentum is plain
    // events, and the compensation write between two of them holds, so the
    // reader never waits out their own glide. The at-rest wait remains for
    // finger-driven scrolling — iOS momentum is an animation that overrides
    // writes — and for any engine the swallow check below has caught lying.
    const touchDriven =
      Date.now() - lastTouchAtRef.current < TOUCH_ACTIVE_MS ||
      engineSwallowsRef.current
    const sinceScroll = Date.now() - lastScrollAtRef.current
    if (touchDriven && sinceScroll < SCROLL_REST_MS) {
      if (flushTimerRef.current !== null) clearTimeout(flushTimerRef.current)
      flushTimerRef.current = setTimeout(
        () => flushRef.current?.(),
        SCROLL_REST_MS - sinceScroll + 10
      )
      return
    }
    const viewport = getViewport()
    // Only the pre-prepend HEIGHT is captured — deliberately not scrollTop.
    // The layout effect adjusts RELATIVELY from wherever the reader is at
    // commit, so nothing they did in the meantime is thrown away.
    anchorRef.current = viewport ? { height: viewport.scrollHeight } : null

    // Revealing loaded prose comes first and costs no network. Only when the
    // rendered slice has caught up with everything loaded does the server page
    // matter, so a reveal never consumes one.
    if (grow) {
      pendingGrowRef.current = false
      landWantedRef.current = false
      setRenderCount((count) => count + RENDER_PAGE_ENTRIES)
      return
    }
    if (!page) return

    pendingPageRef.current = null
    landWantedRef.current = false
    // A landed page is prose the reader scrolled to reach, so render it rather
    // than leaving it hidden behind the slice that just ran out.
    setRenderCount((count) => count + page.entries.length)
    if (page.windowStartPosition !== null)
      olderCursorRef.current = page.windowStartPosition
    hasMoreRef.current = page.hasMore
    setHasMoreOlder(page.hasMore)
    setOlder((prev) => [
      ...page.entries.filter(
        (entry) => !prev.some((held) => held.id === entry.id)
      ),
      ...prev,
    ])
    // Refill the buffer immediately: the next page rides the network while
    // the reader is still reading this one. One page ahead, never more — the
    // buffer IS the bound, so an idle story never streams itself in.
    if (page.hasMore) void fetchRef.current?.()
  }, [getViewport])
  useIsomorphicLayoutEffect(() => {
    flushRef.current = flushPendingPage
  }, [flushPendingPage])

  const fetchNextPage = React.useCallback(async () => {
    if (inFlightRef.current || pendingPageRef.current !== null) return
    if (hasMoreRef.current === false) return
    const cursor = olderCursorRef.current ?? story.windowStartPosition
    if (cursor === undefined || cursor === null) return
    inFlightRef.current = true
    const res = await loadOlderEntries(story.id, cursor)
    inFlightRef.current = false
    // Silent failure: the sentinel is still there and the next notch of
    // scroll retries. A toast for "scrolling briefly didn't work" is noise.
    if (!res.ok) return
    pendingPageRef.current = {
      entries: res.data.entries,
      windowStartPosition: res.data.windowStartPosition,
      hasMore: res.data.hasMore,
    }
    if (landWantedRef.current) flushPendingPage()
  }, [story.id, story.windowStartPosition, flushPendingPage])
  useIsomorphicLayoutEffect(() => {
    fetchRef.current = fetchNextPage
  }, [fetchNextPage])

  // What the sentinel asks for: land the buffered page if there is one,
  // otherwise fetch — and land it the moment it arrives.
  const requestLand = React.useCallback(() => {
    landWantedRef.current = true
    // Loaded prose first: it needs no round trip, so the reader scrolls into
    // text rather than into a gap the network has to fill.
    if (hiddenCountRef.current > 0) {
      pendingGrowRef.current = true
      flushPendingPage()
      return
    }
    if (pendingPageRef.current !== null) flushPendingPage()
    else void fetchNextPage()
  }, [flushPendingPage, fetchNextPage])

  // The at-rest gate's clock, plus cleanup for a flush left scheduled.
  React.useEffect(() => {
    const viewport = getViewport()
    if (!viewport) return
    const onScroll = () => {
      lastScrollAtRef.current = Date.now()
    }
    const onTouchMove = () => {
      lastTouchAtRef.current = Date.now()
    }
    viewport.addEventListener("scroll", onScroll, { passive: true })
    viewport.addEventListener("touchmove", onTouchMove, { passive: true })
    return () => {
      viewport.removeEventListener("scroll", onScroll)
      viewport.removeEventListener("touchmove", onTouchMove)
      if (flushTimerRef.current !== null) clearTimeout(flushTimerRef.current)
    }
  }, [getViewport, story.id])

  // Scroll anchoring for the prepend: keep the passage under the reader's
  // eyes where it is by growing scrollTop by exactly what the content above
  // it grew — relative to wherever the reader is NOW, so scrolling done while
  // the page was in flight survives. Runs before paint; the pin-to-bottom
  // observer cannot fight it, because reaching the sentinel required
  // scrolling up, which unsticks it. The manuscript div carries
  // [overflow-anchor:none], so this is the ONLY compensation — a browser's
  // native scroll anchoring adjusting alongside it would double-count.
  useIsomorphicLayoutEffect(() => {
    const anchor = anchorRef.current
    if (!anchor) return
    anchorRef.current = null
    const viewport = getViewport()
    if (!viewport) return
    const grown = viewport.scrollHeight - anchor.height
    if (grown > 0) {
      viewport.scrollTop += grown
      // The swallow check: an engine that animates scrolling can revert this
      // write on the next frame. A revert is unmistakable — the position
      // snaps back by about `grown`, far beyond any one frame of scrolling —
      // so re-apply once, and if that is also thrown away, remember that
      // this engine cannot be raced and let every later landing wait for
      // rest instead.
      compensationRef.current = {
        expected: viewport.scrollTop,
        grown,
        retried: false,
      }
      const verify = () => {
        const check = compensationRef.current
        if (!check) return
        const vp = getViewport()
        if (!vp) return
        const shortfall = check.expected - vp.scrollTop
        if (shortfall < Math.max(500, check.grown / 2)) {
          compensationRef.current = null
          return
        }
        if (check.retried) {
          compensationRef.current = null
          engineSwallowsRef.current = true
          return
        }
        vp.scrollTop += check.grown
        compensationRef.current = {
          expected: vp.scrollTop,
          grown: check.grown,
          retried: true,
        }
        requestAnimationFrame(verify)
      }
      requestAnimationFrame(verify)
    }
    // renderCount as well as older: revealing loaded prose grows the content
    // above the reader exactly as a fetched page does, and an uncompensated
    // reveal throws them down the manuscript just the same.
  }, [older, renderCount, getViewport])

  // The trigger: a sentinel above the first passage, watched against the
  // scroll viewport. rootMargin starts the fetch early so the reader
  // scrolls into prose, not into a gap.
  React.useEffect(() => {
    const sentinel = olderSentinelRef.current
    if (!sentinel || !moreAbove) return
    const observer = new IntersectionObserver(
      (observed) => {
        if (observed.some((entry) => entry.isIntersecting)) requestLand()
      },
      { root: getViewport(), rootMargin: "1200px 0px 0px 0px" }
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [moreAbove, requestLand, getViewport])

  // Foreign edits reach the tail through router.refresh(), but a paged-in
  // passage lives in state — so when the story moves, re-read the range this
  // canvas holds and re-seat it on that read. The read is authoritative for
  // the range it covers, which is what carries removals and restorations that
  // never touch the tail: the passages a rewind cuts from a scrolled-up
  // anchor, and the passages its undo puts back. A merge by id could express
  // neither, and left cut prose on the canvas until a reload.
  //
  // Still never the count-sized replacement this once was: pages can land
  // while this request is in flight, and an effect re-run (dev Fast Refresh
  // re-runs them all) must not shrink the loaded window, move the paging
  // cursor, or shift the view. Prose below the read's floor is kept exactly as
  // held, which covers every one of those. On failure the held prose stands.
  //
  // The optimistic hide above is what the reader actually sees in the meantime;
  // this is the read that settles it.
  const heldCount = older.length
  React.useEffect(() => {
    if (heldCount === 0) return
    if (story.windowStartPosition === undefined) return
    const windowStart = story.windowStartPosition
    let cancelled = false
    void loadOlderEntries(story.id, windowStart, heldCount).then((res) => {
      if (cancelled || !res.ok) return
      setOlder((prev) =>
        reconcileHeldEntries(
          prev,
          res.data.entries,
          res.data.windowStartPosition
        )
      )
    })
    return () => {
      cancelled = true
    }
    // Deliberately NOT keyed on heldCount: it re-fires only when the story
    // itself moves, not when a page arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [story.id, story.updatedAt])

  // Open at the end of the prose — where the writer actually is — and only ever
  // let a real scroll gesture flip the sticky flag. Seeding the flag from the
  // initial scroll position instead would read `scrollTop === 0` and turn
  // auto-follow off before the first generation on any story taller than the
  // viewport.
  useIsomorphicLayoutEffect(() => {
    const viewport = getViewport()
    if (!viewport) return

    const content = contentRef.current
    if (!content) return

    let mounted = true
    let frame: number | null = null

    const pinNow = () => {
      frame = null
      if (!mounted || !stickToBottomRef.current) return
      const target = viewport.scrollHeight - viewport.clientHeight
      // A sub-pixel correction is not worth a scroll event, and writing
      // scrollTop unconditionally on every chunk is what made following the
      // prose feel like a series of yanks rather than a drift.
      if (target - viewport.scrollTop < 1) return
      viewport.scrollTop = target
    }

    // Coalesced to one write per frame. Growth arrives in ~24 ms chunks, so
    // without this a single frame can take several scrollTop writes, each one
    // re-entering layout and re-firing the observers that scheduled it.
    const pin = () => {
      if (!mounted || !stickToBottomRef.current || frame !== null) return
      frame = requestAnimationFrame(pinNow)
    }

    // The very first landing is synchronous: deferring it to a frame would let
    // the browser paint the top of the manuscript first. Once per story mount
    // (see landedRef) — a re-run of this effect re-attaches the observers and
    // listeners below but must not move a reader who has walked away.
    if (!landedRef.current) {
      landedRef.current = true
      stickToBottomRef.current = true
      pinNow()
    }

    // The landing height is wrong for longer than a frame: web fonts swap in
    // over the fallback metrics, and --composer-h (the canvas' bottom padding)
    // is published by the workspace's own ResizeObserver. Both grow the
    // document *after* the pin, leaving scrollTop stranded near the top — so
    // re-pin on every height change instead of guessing when it settles.
    //
    // This is also what follows the stream: the prose growing is a resize, so
    // the scroll tracks the DOM directly rather than riding a React effect keyed
    // on the chunk text. Same result, one commit's worth of latency earlier, and
    // it keeps working for growth React didn't cause (a font swap, the composer
    // autosizing under a long draft).
    const observer = new ResizeObserver(pin)
    observer.observe(content)
    observer.observe(viewport)

    // ResizeObserver never fires for a same-size reflow, which is exactly what
    // a metrics-compatible font swap is.
    document.fonts?.ready.then(pin)

    const onScroll = () => {
      const distance =
        viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
      stickToBottomRef.current = distance <= STICK_THRESHOLD_PX
    }

    // Reading back up mid-generation has to win on the first notch, not on the
    // 120th pixel. Waiting for the scroll event to clear the threshold means
    // competing with prose that is still growing underneath — the reader
    // scrolls, the next chunk lands, the pin fires before they have travelled
    // far enough to count, and the canvas snaps back. An upward gesture is
    // unambiguous, so take it at face value and stop following immediately;
    // scrolling back down re-arms sticky through onScroll as before.
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) stickToBottomRef.current = false
    }

    // The touch equivalent: a finger travelling *down* the screen pulls earlier
    // prose into view. Keyed on movement rather than touchstart, so tapping a
    // passage's action buttons doesn't count as walking away.
    let touchStartY = 0
    const onTouchStart = (event: TouchEvent) => {
      touchStartY = event.touches[0]?.clientY ?? 0
    }
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY
      if (y !== undefined && y - touchStartY > 4)
        stickToBottomRef.current = false
    }

    viewport.addEventListener("scroll", onScroll, { passive: true })
    viewport.addEventListener("wheel", onWheel, { passive: true })
    viewport.addEventListener("touchstart", onTouchStart, { passive: true })
    viewport.addEventListener("touchmove", onTouchMove, { passive: true })
    return () => {
      mounted = false
      if (frame !== null) cancelAnimationFrame(frame)
      observer.disconnect()
      viewport.removeEventListener("scroll", onScroll)
      viewport.removeEventListener("wheel", onWheel)
      viewport.removeEventListener("touchstart", onTouchStart)
      viewport.removeEventListener("touchmove", onTouchMove)
    }
  }, [getViewport, story.id])

  // Screen-reader status. The streamed prose itself is NOT a live region — that
  // would re-announce the whole growing passage on every 3-word chunk — so the
  // canvas announces the lifecycle instead. Each string is constant for the
  // whole of its phase, so a generation speaks at most twice: once when the
  // model starts thinking and once when prose begins. The elapsed counter beside
  // the dots is aria-hidden for the same reason the prose is — a live region
  // that re-announced it would say "thinking 1s, thinking 2s" for the length of
  // the wait. Clearing on idle is silent: the finished passage is then ordinary
  // page content in a StoryEntryBlock.
  const announcement =
    status === "thinking" ? "Thinking…" : live ? "Generating…" : ""

  // Following the prose is NOT driven from here. The ResizeObserver above owns
  // it: growth is a resize, and letting the DOM report it keeps the scroll off
  // React's commit schedule entirely — no effect firing per chunk, and no second
  // scrollTop write racing the observer's.

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div
        ref={contentRef}
        // The bottom reservation tracks the real composer height (published as
        // --composer-h by the workspace); the fallback matches its resting size.
        // break-words is load-bearing, not cosmetic: the viewport scrolls on
        // BOTH axes (Base UI sets overflow:scroll inline), so any single
        // unbreakable token — a pasted URL, a long imported genre — turns the
        // manuscript into a horizontally pannable page on touch.
        className="mx-auto w-full max-w-2xl px-6 pt-12 pb-[calc(var(--composer-h,11rem)+2rem)] break-words [overflow-anchor:none]"
      >
        <span role="status" aria-live="polite" className="sr-only">
          {announcement}
        </span>
        {/* The title page renders only once the manuscript's TRUE beginning
            is loaded. On a windowed story the top of the loaded prose is not
            the top of the story, and a title sitting above it says "this is
            where it starts" — the one thing that edge must never claim. Until
            then the same slot holds a quiet loading mark, so reaching it
            reads as "still fetching", not "you have arrived". The swap
            happens in the same commit as the final page landing, so the
            anchoring effect's height delta covers it and the view stays put. */}
        {moreAbove ? (
          <div
            aria-hidden
            className="flex justify-center py-10 text-muted-foreground"
          >
            <Loader2 className="size-4 animate-spin" />
          </div>
        ) : (
          <>
            {/* An imported scenario's "genre" is often its whole tag list, and
                the badge is whitespace-nowrap by design — so it must be
                allowed to shrink and ellipsise here, or it sets the width of
                the canvas. */}
            <div className="mb-2 flex min-w-0 items-center gap-2">
              <Badge
                variant="outline"
                className="min-w-0 shrink truncate"
                title={story.genre}
              >
                {story.genre}
              </Badge>
              <span className="shrink-0 text-xs text-muted-foreground">
                Started {formatDateShort(story.createdAt)}
              </span>
            </div>
            <h2 className="font-serif text-3xl font-semibold tracking-tight">
              {story.title}
            </h2>
            {story.description && (
              <p className="mt-2 font-serif text-base leading-7 text-muted-foreground italic">
                {story.description}
              </p>
            )}
            <Separator className="mx-auto my-10 w-16" />
          </>
        )}

        {!hasContent ? (
          <CanvasEmptyState story={story} onSuggestion={onSuggestion} />
        ) : (
          <>
            <TurnViews display={display}>
              {/* Watched by the IntersectionObserver above. Rendered only
                  while older passages exist, so a finished manuscript top is
                  just the top. aria-hidden: it is scroll plumbing, not
                  content. */}
              {moreAbove && (
                <div ref={olderSentinelRef} aria-hidden className="h-px" />
              )}
              {/* `followingCount` is measured against the FILTERED entry
                  list — the one being rendered — so Retry always sits on the
                  block the reader can actually see at the end of the
                  manuscript, and a rewind offers to remove the number of
                  passages they can actually count. Images are not passages
                  and do not count: the arithmetic runs on the item's index
                  among the entries, not its manuscript position. While a
                  retry is in flight its own passage is hidden and the block
                  above inherits the action, which is harmless: everything in
                  the cluster is disabled by `busy` for the whole of it. */}
              {timeline.map((item) =>
                item.kind === "entry" ? (
                  <StoryEntryBlock
                    key={item.entry.id}
                    entry={item.entry}
                    storyId={story.id}
                    turnLine={turnLines.get(item.entry.id)}
                    turn={recent.find(
                      (turn) =>
                        turn.status &&
                        (turn.entryId ?? turn.userEntryId) === item.entry.id
                    )}
                    busy={busy}
                    followingCount={entries.length - 1 - item.index}
                    onRetry={onRetry}
                    onOptimisticRemove={removeOptimistically}
                  />
                ) : (
                  <ImageBlock
                    key={item.image.id}
                    storyId={story.id}
                    image={item.image}
                    job={null}
                    busy={busy}
                    onStop={onImageStop}
                    onRetry={() => onImageRetry(item.image)}
                    onRetryWithModel={(modelId) =>
                      onImageRetry(item.image, modelId)
                    }
                    onEditPrompt={() => onImageEditPrompt(item.image)}
                  />
                )
              )}

              {earlierFailures.length > 0 && (
                <details className="font-sans text-xs text-muted-foreground">
                  <summary className="cursor-pointer py-1 hover:text-foreground">
                    Earlier failed turns ({earlierFailures.length})
                  </summary>
                  {earlierFailures.map((turn) => (
                    <TurnDetails key={turn.runId} turn={turn} />
                  ))}
                </details>
              )}

              {/* Optimistic echo: the passage the reader just wrote, shown
                  from the moment they send it until revalidation hands back the
                  persisted row. It dims only for the round-trip that decides
                  whether the server accepts it — once acknowledged it reads as
                  finished prose, which is what it is, even though this element
                  goes on standing in for the row for the rest of the
                  generation. */}
              {optimisticUserText !== null && (
                <div
                  data-source="user"
                  data-unacknowledged={optimisticUserPending || undefined}
                  className={cn(
                    "relative -mx-4 border-l-2 border-story-accent px-4 py-3 transition-opacity duration-200",
                    optimisticUserPending && "opacity-50"
                  )}
                >
                  <Prose text={optimisticUserText} />
                </div>
              )}

              {/* The picture being drawn, at the live edge — where it will
                  land. Not inside a passage: an image is its own beat. */}
              {imageJob !== null && (
                <ImageBlock
                  storyId={story.id}
                  image={null}
                  job={imageJob}
                  busy={busy}
                  onStop={onImageStop}
                  // An in-flight picture has no row yet, so it has neither a
                  // slot to redraw nor a prompt to hand back. Both are
                  // unreachable: ImageBlock renders no action cluster while a
                  // job is running.
                  onRetry={() => {}}
                  onRetryWithModel={() => {}}
                  onEditPrompt={() => {}}
                />
              )}

              {showTail &&
                (streamingText || !tailTurn || display === "Failures only") && (
                  <StreamingBlock
                    text={streamingText}
                    pending={status === "pending"}
                    caret={live}
                    status={status}
                  />
                )}
              {tailTurn && <TurnDetails turn={tailTurn} />}
            </TurnViews>

            {/* A resting mark at the live edge of the manuscript. Deliberately
                still: it used to pulse like a text cursor, which promised an
                insertion point at the end of a canvas nobody can type into —
                the composer is where you type. It stays as a place-marker for
                where the next passage will begin, and the moment one starts the
                inline GenerationCaret takes over. */}
            {!showTail && (
              <div aria-hidden className="mt-6 h-5 w-0.5 bg-primary/30" />
            )}
          </>
        )}
      </div>
    </ScrollArea>
  )
}
