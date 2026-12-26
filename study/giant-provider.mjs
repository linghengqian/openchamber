// A model provider for one very long agent turn: reasoning, a line of text now
// and then, and one tool call per step, the shape of a session that runs for
// hours. Model ids are giant-<steps>-<characters per second>.

import { createServer } from "node:http"
import { appendFileSync } from "node:fs"
import process from "node:process"

const port = Number(process.argv[2])
const logFile = process.argv[3]

const words = "the resolver keeps one entry per owner and checks the revision before it answers from the cache again".split(" ")
const prose = (seed, chars) => {
  let out = ""
  for (let i = 0; out.length < chars; i += 1) out += words[(seed * 7 + i) % words.length] + (i % 13 === 12 ? ".\n\n" : " ")
  return out
}

const FINAL = [
  "## Result",
  "",
  "| File | Change |",
  "|---|---|",
  ...Array.from({ length: 12 }, (_, i) => `| module-${i}.ts | tightened the retry loop |`),
  "",
  "```ts",
  ...Array.from({ length: 40 }, (_, i) => `export const value${i} = ${i}`),
  "```",
  "",
].join("\n")

// Argument names differ between tool versions, so they follow the offered schema.
const argumentsFor = (tools, name, values) => {
  const tool = tools.find((t) => t.function?.name === name)
  const known = Object.keys(tool?.function?.parameters?.properties ?? {})
  const out = {}
  for (const [aliases, value] of values) {
    const key = aliases.find((alias) => known.includes(alias))
    if (key) out[key] = value
  }
  return out
}

const toolFor = (step, tools) => {
  const read = (path) => ({ name: "read", arguments: argumentsFor(tools, "read", [[["path", "filePath"], path]]) })
  if (step % 97 === 40) return read(`captures/shot-${Math.floor(step / 97) % 3}.png`)
  if (step % 22 === 5) return read(`perf-read/${["alpha", "beta", "gamma", "delta"][step % 4]}.ts`)
  if (step % 17 === 9) return { name: "write", arguments: argumentsFor(tools, "write", [[["path", "filePath"], `notes/out-${step}.md`], [["content"], prose(step, 4000)]]) }
  return {
    name: "shell",
    arguments: argumentsFor(tools, "shell", [
      [["command"], `seq -f 'result ${step}.%g: resolved the owner entry and cached the answer for the next lookup' 1 40`],
      [["description"], "List cached entries"],
    ]),
  }
}

const frame = (model, delta, finishReason = null) => `data: ${JSON.stringify({ id: "chatcmpl-giant", object: "chat.completion.chunk", created: 0, model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`

const stream = (response, model, field, text, rate) => new Promise((done, fail) => {
  const started = Date.now()
  let sent = 0
  const timer = setInterval(() => {
    const due = Math.min(text.length, Math.floor(((Date.now() - started) / 1000) * rate))
    while (sent < due) {
      const next = Math.min(due, sent + 6)
      response.write(frame(model, { [field]: text.slice(sent, next) }))
      sent = next
    }
    if (sent < text.length) return
    clearInterval(timer)
    done()
  }, 5)
  response.on("close", () => { clearInterval(timer); fail(new Error("closed")) })
})

let described = false

createServer(async (request, response) => {
  if (request.method !== "POST" || !request.url.endsWith("/chat/completions")) return response.writeHead(404).end()
  let raw = ""
  for await (const chunk of request) raw += chunk
  const body = JSON.parse(raw || "{}")
  if (!body.stream) {
    response.writeHead(200, { "content-type": "application/json" })
    return response.end(JSON.stringify({ id: "chatcmpl-giant", object: "chat.completion", created: 0, model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "Long running task" }, finish_reason: "stop" }] }))
  }
  const [, steps = "0", rate = "600"] = /giant-(\d+)-(\d+)/.exec(body.model) ?? []
  const messages = body.messages ?? []
  const tools = body.tools ?? []
  if (!described && logFile && tools.length) {
    described = true
    appendFileSync(logFile, `${JSON.stringify(tools.map((t) => [t.function?.name, Object.keys(t.function?.parameters?.properties ?? {})]))}\n`)
  }
  const lastPrompt = messages.findLastIndex((m) => m.role === "user" && !JSON.stringify(m.content).includes("image_url"))
  const step = messages.slice(lastPrompt + 1).filter((m) => m.role === "tool").length
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
  response.write(frame(body.model, { role: "assistant", content: "" }))
  const calling = tools.length > 0 && step < Number(steps)
  try {
    if (calling && step % 10 < 7) await stream(response, body.model, "reasoning_content", prose(step + 3, 900), Number(rate))
    if (calling && step % 4 === 0) await stream(response, body.model, "content", `Step ${step + 1} of ${steps}: ${prose(step, 160)}\n\n`, Number(rate))
    if (!calling) await stream(response, body.model, "content", FINAL, Number(rate))
  } catch {
    return
  }
  if (calling) {
    const call = toolFor(step, tools)
    response.write(frame(body.model, { tool_calls: [{ index: 0, id: `call_giant_${step + 1}`, type: "function", function: { name: call.name, arguments: "" } }] }))
    response.write(frame(body.model, { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(call.arguments) } }] }))
    response.write(frame(body.model, {}, "tool_calls"))
  } else {
    response.write(frame(body.model, {}, "stop"))
    // The runner waits for this line: the command-line client gives up on long turns.
    if (tools.length > 0 && logFile) appendFileSync(logFile, "turn finished\n")
  }
  response.end("data: [DONE]\n\n")
}).listen(port, "127.0.0.1")
