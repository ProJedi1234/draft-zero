// GET /api/sync/events — the long-lived "something changed" channel.
//
// Every open device holds one of these. It forwards the process-global bus
// (lib/sync/bus.ts) as NDJSON: `hello` first so the client knows the socket is
// really open, then `change` / `run-started` as they happen, with pings to keep
// intermediaries from reaping the idle connection. It carries no data beyond
// identity — the client answers `change` with router.refresh(), because with
// dynamic RSC the refetch IS the sync.
import { subscribeBus, type BusEvent } from "@/lib/sync/bus"
import { SYNC_PING_INTERVAL_MS, type SyncWireEvent } from "@/lib/sync/types"

// Node, explicitly: the bus is a Set on globalThis in this one process. An
// edge isolate would hold a private, silent bus — every device would connect
// fine and simply never hear anything.
export const runtime = "nodejs"

function toWire(event: BusEvent): SyncWireEvent {
  switch (event.kind) {
    case "change":
      return {
        type: "change",
        storyId: event.storyId,
        ...(event.covered ? { covered: event.covered } : {}),
        ...(event.entities ? { entities: event.entities } : {}),
      }
    case "entity":
      return event.op === "upsert"
        ? {
            type: "entity",
            op: "upsert",
            entity: event.entity,
            id: event.id,
            storyId: event.storyId,
            version: event.version,
            origin: event.origin,
            data: event.data,
          }
        : {
            type: "entity",
            op: "delete",
            entity: event.entity,
            id: event.id,
            storyId: event.storyId,
            version: event.version,
            origin: event.origin,
          }
    case "run-started":
      return {
        type: "run-started",
        storyId: event.storyId,
        runId: event.runId,
      }
    case "image-run-started":
      return {
        type: "image-run-started",
        storyId: event.storyId,
        runId: event.runId,
      }
    case "derive-run-started":
      return {
        type: "derive-run-started",
        storyId: event.storyId,
        runId: event.runId,
      }
    case "run-ended":
      return {
        type: "run-ended",
        storyId: event.storyId,
        runId: event.runId,
        status: event.status,
      }
    case "cards-stopped":
      return { type: "cards-stopped", storyId: event.storyId }
    case "summary-stopped":
      return { type: "summary-stopped", storyId: event.storyId }
    case "draft":
      return {
        type: "draft",
        storyId: event.storyId,
        text: event.text,
        mode: event.mode,
        imagePrompt: event.imagePrompt,
        imageAssisted: event.imageAssisted,
        imageStyle: event.imageStyle,
        imageExcludedLoreIds: event.imageExcludedLoreIds,
        version: event.version,
        origin: event.origin,
      }
    case "atmosphere":
      return {
        type: "atmosphere",
        storyId: event.storyId,
        phase: event.phase,
        message: event.message,
      }
  }
}

export async function GET(): Promise<Response> {
  const encoder = new TextEncoder()
  let cleanup: () => void = () => {}

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false
      const write = (event: SyncWireEvent) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"))
        } catch {
          // The socket died without cancel() having run yet — and it never
          // will run for a stream that errored rather than being cancelled,
          // so the bus listener and the ping interval must be released here
          // or they leak for the life of the process. A dead subscriber must
          // never throw back into publishBus.
          cleanup()
        }
      }

      const unsubscribe = subscribeBus((event) => write(toWire(event)))
      const ping = setInterval(
        () => write({ type: "ping" }),
        SYNC_PING_INTERVAL_MS
      )
      cleanup = () => {
        closed = true
        clearInterval(ping)
        unsubscribe()
      }

      write({ type: "hello" })
    },
    cancel() {
      // A device leaving unhooks its listener and nothing else — the bus, the
      // registry and every run keep going exactly as they were.
      cleanup()
    },
  })

  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    },
  })
}
