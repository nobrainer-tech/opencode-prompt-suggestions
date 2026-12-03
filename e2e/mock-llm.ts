/**
 * A deterministic OpenAI-compatible model for the end-to-end test: no network, no cost, same answers every run.
 *
 * - A request that carries the plugin's instructions gets the suggestion `SUGGESTION` (or `NONE` once
 *   `/control/none` was called).
 * - A request without tools is OpenCode naming the session and gets `TITLE`.
 * - Every other request is a normal agent turn and gets `REPLY`.
 * Requests are recorded so the test can count how many suggestion calls the plugin made.
 */
export const REPLY = "I fixed the parser, but I have not run the regression tests yet."
export const SUGGESTION = "Run the regression tests"
export const TITLE = "Parser session"

const MARKER = "Predict the single message the user is most likely to send next"

interface ChatMessage {
  readonly role: string
  readonly content?: string | ReadonlyArray<{ readonly type: string; readonly text?: string }>
}

const textOf = (message: ChatMessage | undefined): string =>
  typeof message?.content === "string"
    ? message.content
    : (message?.content ?? []).map((part) => part.text ?? "").join("")

const chunk = (id: string, model: string, delta: object, finish: string | null) =>
  `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`

export function startMockLlm(port = 0) {
  const calls = { turns: 0, suggestions: 0 }
  let answer = SUGGESTION

  const server = Bun.serve({
    port,
    async fetch(request) {
      const url = new URL(request.url)

      if (url.pathname === "/control/none") {
        answer = "NONE"

        return new Response("ok")
      }

      if (url.pathname === "/control/calls") return Response.json(calls)

      if (url.pathname.endsWith("/models")) return Response.json({ object: "list", data: [{ id: "mock-1", object: "model" }] })

      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 })
      const body = (await request.json()) as {
        model: string
        stream?: boolean
        messages: ChatMessage[]
        tools?: readonly unknown[]
      }
      const asking = body.messages.some((message) => textOf(message).includes(MARKER))
      const naming = !asking && !body.tools?.length
      const text = asking ? answer : naming ? TITLE : REPLY

      if (asking) calls.suggestions += 1
      else if (!naming) calls.turns += 1
      const id = `chatcmpl-${crypto.randomUUID()}`
      const usage = { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 }

      if (!body.stream) {
        return Response.json({
          id,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
          usage,
        })
      }

      const stream =
        chunk(id, body.model, { role: "assistant", content: "" }, null) +
        chunk(id, body.model, { content: text }, null) +
        chunk(id, body.model, {}, "stop") +
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 0, model: body.model, choices: [], usage })}\n\n` +
        "data: [DONE]\n\n"

      return new Response(stream, { headers: { "content-type": "text/event-stream" } })
    },
  })

  return { server, url: `http://127.0.0.1:${server.port}/v1`, calls: () => calls }
}

if (import.meta.main) {
  const { url } = startMockLlm(Number(process.env.PORT ?? 0))

  console.log(url)
}
