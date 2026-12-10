// A fake OpenAI-compatible provider for testing model-fallback in an isolated
// OpenCode (see e2e.sh). Each model ID has a fixed behaviour; every request is
// appended to $MOCK_LOG as "<model> <status> <path>".
import { appendFileSync } from "node:fs"
import { createServer } from "node:http"

const PORT = Number(process.env.MOCK_PORT ?? 48911)
const LOG = process.env.MOCK_LOG ?? "requests.log"

const FAILURES = {
  limited: [429, { error: { message: "Rate limit exceeded: too many requests", type: "rate_limit_error", code: "rate_limit_exceeded" } }],
  down: [503, { error: { message: "Service temporarily unavailable", type: "server_error" } }],
  authfail: [401, { error: { message: "Incorrect API key provided", type: "authentication_error", code: "invalid_api_key" } }],
  badreq: [400, { error: { message: "Unknown parameter: 'frobnicate'", type: "invalid_request_error" } }],
  nocredit: [400, { error: { message: "Your credit balance is too low to access the API. Please go to Plans & Billing.", type: "invalid_request_error" } }],
}

function record(model, status, path) {
  appendFileSync(LOG, `${model} ${status} ${path}\n`)
}

function readBody(request) {
  return new Promise((resolve) => {
    const chunks = []
    request.on("data", (chunk) => chunks.push(chunk))
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"))
      } catch {
        resolve({})
      }
    })
  })
}

createServer(async (request, response) => {
  const path = new URL(request.url, "http://localhost").pathname
  if (request.method === "GET" && path.endsWith("/models")) {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ object: "list", data: [...Object.keys(FAILURES), "good", "good2"].map((id) => ({ id, object: "model" })) }))
    return
  }
  if (request.method !== "POST" || !path.endsWith("/chat/completions")) {
    record("-", 404, `${request.method} ${path}`)
    response.writeHead(404, { "content-type": "application/json" })
    response.end(JSON.stringify({ error: { message: `mock: no route for ${request.method} ${path}` } }))
    return
  }

  const body = await readBody(request)
  const model = String(body.model ?? "")
  const failure = FAILURES[model]
  if (failure) {
    record(model, failure[0], path)
    response.writeHead(failure[0], { "content-type": "application/json" })
    response.end(JSON.stringify(failure[1]))
    return
  }

  record(model, 200, path)
  const text = `OK from ${model}`
  const created = Math.floor(Date.now() / 1000)
  if (body.stream === false) {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(
      JSON.stringify({
        id: "chatcmpl-mock",
        object: "chat.completion",
        created,
        model,
        choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      }),
    )
    return
  }
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
  const chunk = (delta, finish, usage) =>
    `data: ${JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`
  response.write(chunk({ role: "assistant", content: text }, null))
  response.write(chunk({}, "stop", { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }))
  response.end("data: [DONE]\n\n")
}).listen(PORT, "127.0.0.1", () => console.log(`mock provider on http://127.0.0.1:${PORT}/v1`))
