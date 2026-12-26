// Memory of the OpenChamber web page under a scripted day of use.
//
//   node run.mjs --repo <openchamber checkout> --out <dir>
//     [--cli <installed cli.js>] [--dist <built ui>] [--opencode <bin>]
//     [--scale user|small] [--cycles 2] [--idle-seconds 360] [--snapshots]
//     [--browser-arg "--js-flags=..."] [--label name] [--prepare-only]
//     [--sampling] [--images] [--raw] [--giant <steps>] [--giant-cps 600]
//     [--server-cmd <json array>]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { DatabaseSync } from "node:sqlite"
import process from "node:process"

import { startStand } from "./stand.mjs"
import { openBrowser, measure, pageStats, heapSummary, samplingByScript, describe, log } from "./measure.mjs"
import { makeRepositories, syntheticProviders, cloneSessions, makeScreenshotSession, screenshotPng } from "./seed.mjs"

const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? fallback : process.argv[i + 1]
}
const flag = (name) => process.argv.includes(`--${name}`)

const SCALES = {
  user: { projects: 66, worktrees: 350, sessions: 1800, children: 990, archived: 669, inWork: 12, providers: 3, models: 170 },
  small: { projects: 2, worktrees: 2, sessions: 30, children: 5, archived: 3, inWork: 3, providers: 0, models: 0 },
}

const repo = arg("repo")
const out = arg("out")
const scaleName = arg("scale", "user")
const scale = SCALES[scaleName]
const cycles = Number(arg("cycles", "2"))
const idleSeconds = Number(arg("idle-seconds", "360"))
const label = arg("label", "baseline")
const giantPort = Number(arg("giant-port", "4895"))
// --giant <steps>: one very long turn, watched live, instead of the browsing cycles.
const giantSteps = Number(arg("giant", "0"))
const giantRate = Number(arg("giant-cps", "600"))
const giantModel = `giant-${giantSteps}-${giantRate}`
// --server-cmd '["bun","entry.ts"]': another way to start the server under test.
const serverCommand = arg("server-cmd") ? JSON.parse(arg("server-cmd")) : null
const port = Number(arg("port", "4899"))
const fixturePort = Number(arg("fixture-port", "4897"))
mkdirSync(out, { recursive: true })
const root = join(out, "stand")
const planFile = join(root, "plan.json")

const standOptions = (projects) => ({
  repo,
  cli: arg("cli"),
  dist: arg("dist"),
  opencode: arg("opencode"),
  root,
  port,
  fixturePort,
  projects,
  extraProviders: {
    ...(scale.providers ? syntheticProviders(fixturePort, scale) : {}),
    ...(giantSteps ? { giant: {
      npm: "@ai-sdk/openai-compatible",
      name: "Long turn",
      options: { baseURL: `http://127.0.0.1:${giantPort}/v1`, apiKey: "unused" },
      models: { [giantModel]: { name: "Long turn", reasoning: true, tool_call: true, attachment: true, modalities: { input: ["text", "image"], output: ["text"] }, limit: { context: 4000000, output: 64000 } } },
    } } : {}),
  },
  serverCommand,
  extraServers: giantSteps ? [[join(import.meta.dirname, "giant-provider.mjs"), giantPort, join(out, "giant-tools.log")]] : [],
})

const pool = async (items, size, work) => {
  let next = 0
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) {
      const index = next++
      await work(items[index], index)
    }
  }))
}

async function prepare() {
  if (existsSync(planFile)) return JSON.parse(readFileSync(planFile, "utf8"))
  mkdirSync(root, { recursive: true })
  log("creating repositories", scale.projects, "worktrees", scale.worktrees)
  const repos = makeRepositories(join(root, "data"), scale)
  const stand = await startStand(standOptions(repos.map((r) => r.dir)))
  const templates = []
  const registered = []
  try {
    log("registering projects")
    await pool(repos, 4, async (item, index) => {
      const made = await stand.session(["create", "--dir", item.dir, "--title", `setup ${index}`])
      registered[index] = made.sessionId
    })
    const turn = (session, model, prompt) => stand.session(["send", "--session", session, "--dir", repos[0].dir, "--prompt", prompt, "--model", model, "--wait", "--timeout", "600"], 620_000)
    const template = async (name, weight, turns) => {
      const made = await stand.session(["create", "--dir", repos[0].dir, "--title", `template ${name}`])
      for (let i = 0; i < turns.length; i += 1) await turn(made.sessionId, turns[i], `${name} turn ${i + 1}: explain the next part.`)
      templates.push({ id: made.sessionId, weight, name })
      log("template", name, turns.length, "turns")
    }
    await template("short", 0.40, ["perf/stream-20000cps"])
    await template("agent", 0.25, ["perf/agent-20tools-20000cps", "perf/stream-20000cps"])
    await template("code", 0.15, ["perf/code-20000cps", "perf/unicode-20000cps", "perf/code-20000cps"])
    await template("reads", 0.12, ["perf/agent-20reads-20000cps"])
    await template("shots", 0, ["perf/agent-40tools-20000cps"])
    await template("long", 0.08, Array.from({ length: 24 }, (_, i) => ["perf/stream-20000cps", "perf/code-20000cps", "perf/agent-20tools-20000cps"][i % 3]))
  } finally {
    await stand.stop()
  }
  const dbPath = join(root, "home/.local/share/opencode/opencode.db")
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const projectIds = repos.map((r) => db.prepare("select id from project where worktree = ?").get(r.dir)?.id)
  db.close()
  if (projectIds.some((id) => !id)) throw new Error(`missing OpenCode project rows: ${projectIds.filter((id) => !id).length}`)
  log("cloning", scale.sessions, "sessions")
  const cloned = cloneSessions(dbPath, { templates, repos, projectIds, sessions: scale.sessions, children: scale.children, archived: scale.archived, inWork: scale.inWork })
  log("cloned", cloned.sessions.length, "sessions,", cloned.messageCount, "messages")
  const screenshots = makeScreenshotSession(dbPath, { templateId: templates.find((t) => t.name === "shots").id, projectId: projectIds[0], directory: repos[0].dir })
  log("screenshot session", screenshots.images, "images", screenshots.imageMB, "MB")
  const plan = { screenshots, scale: scaleName, repos: repos.map((r) => r.dir), worktrees: repos.flatMap((r) => r.worktrees).length, templates, sessions: cloned.sessions, messageCount: cloned.messageCount }
  writeFileSync(planFile, JSON.stringify(plan))
  return plan
}

const results = { label, scale: scaleName, measurements: [], heaps: {}, samples: [], sendErrors: [] }
const save = () => writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2))

// One very long turn, watched while it streams, then reopened and left.
async function giantTurn({ plan, stand, browser, goto, record, heap, sampled, shoot, settledLoad, agentReadFileContent }) {
  const dir = plan.repos[0]
  mkdirSync(join(dir, "perf-read"), { recursive: true })
  mkdirSync(join(dir, "captures"), { recursive: true })
  for (const name of ["alpha", "beta", "gamma", "delta"]) writeFileSync(join(dir, "perf-read", `${name}.ts`), agentReadFileContent(name))
  for (let i = 0; i < 3; i += 1) writeFileSync(join(dir, "captures", `shot-${i}.png`), screenshotPng({ bytes: 220 * 1024 }))

  const made = await stand.session(["create", "--dir", dir, "--title", "one very long turn"])
  await goto(`?session=${made.sessionId}`, 5000)
  await record("giant-empty", { gc: true })
  const started = Date.now()
  // The command-line client stops waiting after about five minutes, so the end of
  // the turn is read from the model provider's log instead.
  stand.session(["send", "--session", made.sessionId, "--dir", dir, "--prompt", "work through the whole list", "--model", `giant/${giantModel}`, "--wait", "--timeout", "2400"], 2_460_000)
    .catch((error) => log("send stopped waiting", String(error).replace(/\s+/g, " ").slice(0, 200)))
  const ended = () => existsSync(join(out, "giant-tools.log")) && readFileSync(join(out, "giant-tools.log"), "utf8").includes("turn finished")
  let finished = false
  for (let n = 1; !finished && n < 360; n += 1) {
    await browser.wait(10_000)
    const stats = await pageStats(browser)
    const seconds = Math.round((Date.now() - started) / 1000)
    results.samples.push({ seconds, heapUsed: stats.jsHeapUsedMB, heapTotal: stats.jsHeapTotalMB, nodes: stats.nodes, elements: stats.elementsInDocument, listeners: stats.listeners })
    if (n % 6 === 0) await record(`giant-live-${seconds}s`)
    if (n % 30 === 0) await shoot(`giant-live-${seconds}s`)
    finished = ended()
  }
  results.giant = { seconds: Math.round((Date.now() - started) / 1000), outcome: finished ? "final answer sent" : "gave up after an hour" }
  log("giant turn", results.giant.seconds, "s", finished)
  await browser.wait(60_000)
  await shoot("giant-done")
  await record("giant-done")
  await record("giant-done", { gc: true })
  await sampled("giant-done")
  await heap("giant-done")

  await settledLoad(() => browser.page.send("Page.reload"))
  await browser.wait(20_000)
  await shoot("giant-reopened")
  await record("giant-reopened")
  await record("giant-reopened", { gc: true })
  await heap("giant-reopened")

  // The reader opens the folded turn and scrolls through all of it.
  const opened = await browser.evaluate(`(() => {
    const shown = [...document.querySelectorAll('[data-transcript]')].find((el) => el.clientHeight > 0)
    const button = shown?.querySelector('[data-list-row^="fold:"] button')
    button?.click()
    return Boolean(button)
  })()`)
  await browser.wait(5_000)
  // Real wheel input: setting scrollTop from a script leaves the list pinned to the end.
  const shownList = `[...document.querySelectorAll('[data-transcript]')].find((e) => e.clientHeight > 0)`
  const box = await browser.evaluate(`(() => { const r = ${shownList}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
  const position = () => browser.evaluate(`(() => { const el = ${shownList}; return { top: el.scrollTop, view: el.clientHeight, height: el.scrollHeight, elements: document.getElementsByTagName('*').length } })()`)
  const scrolled = { steps: 0, peakElements: 0, scrollHeight: 0, reachedTop: false, seconds: 0 }
  const scrollStarted = Date.now()
  for (const direction of [-1, 1, -1, 1]) {
    while (Date.now() - scrollStarted < 240000) {
      await browser.page.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: box.x, y: box.y, deltaX: 0, deltaY: direction * 600 })
      await browser.wait(60)
      const at = await position()
      scrolled.steps += 1
      scrolled.peakElements = Math.max(scrolled.peakElements, at.elements)
      scrolled.scrollHeight = at.height
      if (at.top <= 0) scrolled.reachedTop = true
      if (direction < 0 ? at.top <= 0 : at.top + at.view >= at.height - 2) break
    }
  }
  scrolled.seconds = Math.round((Date.now() - scrollStarted) / 1000)
  results.giant.expanded = { opened, ...scrolled }
  log("expanded", JSON.stringify(results.giant.expanded))
  await record("giant-expanded")
  await record("giant-expanded", { gc: true })
  await shoot("giant-expanded")
  await heap("giant-expanded")

  await goto(`?session=${plan.sessions.find((s) => !s.archived && !s.child).id}`, 5000)
  await browser.wait(30_000)
  await record("giant-left")
  await record("giant-left", { gc: true })
}

async function main() {
  const plan = await prepare()
  if (flag("prepare-only")) return
  const stand = await startStand(standOptions(plan.repos))
  let browser
  try {
    const { settlePage } = await import(pathToFileURL(join(repo, "scripts/perf/scenario.mjs")).href)
    const { agentReadFileContent } = giantSteps ? await import(pathToFileURL(join(repo, "scripts/perf/fixture-provider.mjs")).href) : {}
    const extraArgs = process.argv.flatMap((value, i) => value === "--browser-arg" ? [process.argv[i + 1]] : [])
    results.serverCommand = serverCommand
    results.readyMs = stand.readyMs
    log("server ready in", stand.readyMs, "ms")
    browser = await openBrowser({ repo, extraArgs, chrome: arg("chrome") })
    results.browser = browser.version
    results.browserArgs = extraArgs
    if (flag("sampling")) {
      await browser.page.send("HeapProfiler.enable")
      await browser.page.send("HeapProfiler.startSampling", { samplingInterval: 32 * 1024 })
    }
    const sampled = async (name) => {
      if (!flag("sampling")) return
      results.sampling ??= {}
      results.sampling[name] = await samplingByScript(browser)
      save()
    }

    const shoot = async (name) => {
      const shot = await browser.page.send("Page.captureScreenshot", { format: "png" })
      writeFileSync(join(out, `${name}.png`), Buffer.from(shot.data, "base64"))
    }
    const record = async (name, options) => {
      const m = await measure(browser, name, options)
      m.server = stand.serverMemory()
      results.measurements.push(m)
      log(describe(m), `| server PSS ${m.server.server?.pssMB} private ${m.server.server?.privateMB} peak ${m.server.server?.peakRssMB} cpu ${m.server.server?.cpuSeconds}s`)
      save()
      return m
    }
    const heap = async (name) => {
      if (!flag("snapshots")) return
      try {
        results.heaps[name] = await heapSummary(browser)
        log("heap", name, results.heaps[name].totalMB, "MB")
      } catch (error) {
        log("heap snapshot failed", name, String(error).slice(0, 200))
      }
      save()
    }
    // Network events are only needed to tell when a load has settled. Without
    // zero buffers DevTools keeps every response body inside the renderer.
    const settledLoad = async (load) => {
      await browser.page.send("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 0 })
      await load()
      await settlePage(browser.page, 90)
      await browser.page.send("Network.disable")
    }
    const goto = async (search, dwell) => {
      await browser.evaluate(`(() => { history.pushState({}, '', ${JSON.stringify(`/${search}`)}); dispatchEvent(new PopStateEvent('popstate')) })()`)
      await browser.wait(dwell)
    }

    log("navigate")
    await settledLoad(() => browser.page.send("Page.navigate", { url: stand.url }))
    await browser.wait(20_000)
    await shoot("01-cold")
    await record("cold")
    await record("cold", { gc: true })
    await sampled("cold")
    await heap("cold")

    if (giantSteps) {
      await giantTurn({ plan, stand, browser, goto, record, heap, sampled, shoot, settledLoad, agentReadFileContent })
      return
    }

    const active = plan.sessions.filter((s) => !s.archived && !s.child)
    const visit = active.filter((_, i) => i % Math.max(1, Math.floor(active.length / 45)) === 0).slice(0, 40)

    for (let cycle = 1; cycle <= cycles; cycle += 1) {
      log(`cycle ${cycle}: browse ${visit.length} sessions`)
      for (let i = 0; i < visit.length; i += 1) {
        await goto(`?session=${visit[i].id}`, 2500)
        if (i === 0 || i === visit.length - 1) await shoot(`c${cycle}-browse-${i}`)
      }
      await browser.wait(10_000)
      await record(`c${cycle}-browsed`)

      log(`cycle ${cycle}: streaming`)
      const streaming = [visit[0], ...active.slice(20 * cycle, 20 * cycle + 4)]
      await goto(`?session=${streaming[0].id}`, 3000)
      const sends = []
      for (let round = 0; round < 2; round += 1) {
        // --wait lifts the CLI's 4 s request timeout, which a loaded server
        // misses; the turns are still observed while they run.
        for (const s of streaming) {
          sends.push(stand.session(["send", "--session", s.id, "--dir", s.directory, "--prompt", "continue with the next step", "--model", "perf/agent-20tools-300cps", "--wait", "--timeout", "600"], 660_000)
            .catch((error) => { results.sendErrors.push(String(error).slice(0, 300)); log("send failed", String(error).slice(0, 200)) }))
        }
        for (let i = 0; i < 9; i += 1) {
          await browser.wait(10_000)
          const stats = await pageStats(browser)
          results.samples.push({ cycle, round, at: i * 10, heapUsed: stats.jsHeapUsedMB, heapTotal: stats.jsHeapTotalMB, nodes: stats.nodes })
          if (round === 0 && i === 3) await record(`c${cycle}-streaming`)
        }
      }
      await Promise.all(sends)
      await shoot(`c${cycle}-streamed`)
      await browser.wait(20_000)
      await record(`c${cycle}-after-stream`)

      log(`cycle ${cycle}: panels`)
      for (const tab of ["git", "diff", "files", "terminal"]) {
        await goto(`?session=${streaming[0].id}&tab=${tab}`, 5000)
        await shoot(`c${cycle}-tab-${tab}`)
      }
      await goto(`?session=${streaming[0].id}&settings=providers`, 6000)
      await shoot(`c${cycle}-settings`)
      await goto(`?session=${streaming[0].id}&tab=chat`, 5000)
      await record(`c${cycle}-panels`)
    }

    if (flag("images")) {
      await goto(`?session=${plan.screenshots.id}`, 8000)
      await record("images-opened")
      // Scroll the transcript to the top so every screenshot gets painted once.
      const { width, height } = await browser.evaluate("({ width: innerWidth, height: innerHeight })")
      for (let i = 0; i < 160; i += 1) {
        await browser.page.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: Math.round(width * 0.45), y: Math.round(height * 0.5), deltaX: 0, deltaY: -900 })
        await browser.wait(250)
      }
      await browser.wait(5000)
      await shoot("80-images-top")
      await record("images-scrolled")
      await goto(`?session=${plan.sessions.find((s) => !s.archived && !s.child).id}`, 5000)
      await browser.wait(30_000)
      await record("images-left")
      await record("images-left", { gc: true })
    }

    await heap("after-use")
    // The reporter's screen: the new-session draft, with no session open.
    await browser.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', ctrlKey: true, bubbles: true, cancelable: true }))`)
    await browser.wait(8000)
    await shoot("90-draft")
    await record("draft")
    log("idle", idleSeconds, "s")
    await browser.wait(idleSeconds * 1000)
    await record("after-idle")
    await record("after-idle", { gc: true, raw: flag("raw") ? join(out, "memory-after-idle.json") : null })
    await sampled("after-idle")
    await heap("after-idle")
    await shoot("99-idle")

    // Reload gives the floor this same data set starts from after a long day.
    await settledLoad(() => browser.page.send("Page.reload"))
    await browser.wait(20_000)
    await record("after-reload")
    await record("after-reload", { gc: true })
    await heap("after-reload")
  } finally {
    save()
    if (browser) await browser.close()
    await stand.stop()
  }
}

await main()
