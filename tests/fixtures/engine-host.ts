// An Ollama HTTP fixture shared by service tests and local app verification.
export interface DirectorRequest {
  model?: string
  messages: { role: string; content: string; tool_name?: string }[]
  tools?: { function: { name: string } }[]
}

export interface EngineHostOptions {
  /** Answers a chat request for any model other than director and narrator. */
  background?: (request: DirectorRequest) => unknown
}

export function engineHost(
  onOutput?: () => Promise<void>,
  direct?: (
    request: DirectorRequest
  ) => { name: string; arguments: Record<string, unknown> }[],
  beforeNarration?: () => Promise<void>,
  options: EngineHostOptions = {}
) {
  const fault: {
    interruptNarration: boolean
    /** Streams the first chunk, then waits for this before finishing. */
    holdNarration?: Promise<void>
  } = { interruptNarration: false }
  const models: string[] = []
  const outputPassages: string[] = []
  const narratorPrompts: string[] = []
  const passage = "The skiff turned. A bell rang."
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      switch (new URL(request.url).pathname) {
        case "/api/tags":
          return Response.json({
            models: [
              { name: "director" },
              { name: "narrator" },
              { name: "cloud-alias" },
              ...(options.background ? [{ name: "world" }] : []),
            ],
          })
        case "/api/version":
          return Response.json({ version: "fixture" })
        case "/api/ps":
          return Response.json({ models: [] })
        case "/api/show":
          return Response.json({
            capabilities: ["completion", "tools"],
            remote_model:
              (await request.json()).model === "cloud-alias"
                ? "fixture-cloud"
                : undefined,
          })
        case "/api/chat": {
          const body = await request.json()
          models.push(body.model)
          if (body.model === "narrator" && body.stream) {
            narratorPrompts.push(JSON.stringify(body.messages))
            await beforeNarration?.()
            const [first, last] = [
              { message: { content: "The skiff turned. " } },
              fault.interruptNarration
                ? { done: false }
                : {
                    message: { content: "A bell rang." },
                    done: true,
                    prompt_eval_count: 9,
                    eval_count: 6,
                  },
            ].map((row) => JSON.stringify(row))
            const hold = fault.holdNarration
            if (!hold) return new Response(first + "\n" + last)
            const encode = (line: string) =>
              new TextEncoder().encode(line + "\n")
            return new Response(
              new ReadableStream({
                async start(controller) {
                  controller.enqueue(encode(first))
                  await hold
                  try {
                    controller.enqueue(encode(last))
                    controller.close()
                  } catch {
                    // Stop already cancelled the stream.
                  }
                },
              })
            )
          }
          if (body.model !== "director") {
            const answer = await options.background?.(body)
            return answer === undefined
              ? new Response(null, { status: 400 })
              : Response.json(answer)
          }
          if (direct) {
            const calls = direct(body)
            return Response.json({
              done: true,
              prompt_eval_count: 10,
              eval_count: 3,
              message: {
                role: "assistant",
                content: "",
                tool_calls: calls.map((fn) => ({ function: fn })),
              },
            })
          }
          const tool = body.messages.find(
            (message: { role: string }) => message.role === "tool"
          )
          if (tool) {
            outputPassages.push(tool.content)
            await onOutput?.()
          }
          return Response.json({
            done: true,
            prompt_eval_count: 10,
            eval_count: 3,
            message: tool
              ? { role: "assistant", content: "Done." }
              : {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      function: {
                        name: "story_write",
                        arguments: { direction: "Ring the bell." },
                      },
                    },
                  ],
                },
          })
        }
        default:
          return new Response(null, { status: 404 })
      }
    },
  })
  return { server, models, outputPassages, narratorPrompts, passage, fault }
}
