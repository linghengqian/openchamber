// Memory measurements over CDP: per-process private footprint and allocator
// breakdown (memory-infra), page heap/DOM counters, and a heap snapshot
// summary. Uses the repository's scripts/perf/cdp.mjs client.

import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import process from "node:process"

const MB = 1024 * 1024
const round = (n) => Math.round(n * 10) / 10

export async function openBrowser({ repo, chrome, width = 1600, height = 900, dpr = 1.25, lang = "zh-CN", extraArgs = [], headless = false }) {
  const cdp = await import(pathToFileURL(join(repo, "scripts/perf/cdp.mjs")).href)
  const port = await cdp.reservePort()
  const profile = cdp.resolveProfileDir(null, "mem")
  const executable = cdp.resolveChrome(chrome)
  const child = cdp.launchChrome({
    chrome: executable,
    profileDir: profile.dir,
    port,
    headless,
    extraArgs: [`--window-size=${width},${height}`, `--force-device-scale-factor=${dpr}`, `--lang=${lang}`, `--accept-lang=${lang}`, ...extraArgs],
  })
  profile.removeAfter(child)
  const target = await cdp.createPageTarget(port)
  const version = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json())
  const browser = new cdp.CdpClient(version.webSocketDebuggerUrl)
  await browser.connect()
  const page = new cdp.CdpClient(target.webSocketDebuggerUrl)
  await page.connect()
  // No Runtime.enable: the inspector would keep every object the page logs.
  await page.send("Page.enable")
  await page.send("Performance.enable")
  const close = async () => {
    page.close()
    browser.close()
    child.kill("SIGTERM")
    await cdp.wait(1500)
    if (child.exitCode === null) child.kill("SIGKILL")
  }
  return { browser, page, close, version: version.Browser, evaluate: (expr) => cdp.evaluateValue(page, expr), wait: cdp.wait }
}

const hex = (value) => (typeof value === "string" ? Number.parseInt(value, 16) : Number(value ?? 0))

// Builds the allocator tree and reports each top-level allocator once: a node's
// effective_size when it has one, else the sum of its children.
const summarizeAllocators = (allocators) => {
  const root = { children: new Map() }
  for (const [name, dump] of Object.entries(allocators)) {
    let node = root
    for (const part of name.split("/")) {
      if (!node.children.has(part)) node.children.set(part, { children: new Map() })
      node = node.children.get(part)
    }
    const attrs = dump.attrs ?? {}
    const size = attrs.effective_size ?? attrs.size
    if (size) node.size = hex(size.value)
  }
  const value = (node) => {
    if (node.size !== undefined) return node.size
    let total = 0
    for (const child of node.children.values()) total += value(child)
    return total
  }
  const tree = (node, depth) => {
    const out = {}
    for (const [name, child] of node.children) {
      const own = value(child)
      if (own < 0.25 * MB) continue
      out[name] = depth > 0 && child.children.size > 0 ? { total: round(own / MB), ...tree(child, depth - 1) } : round(own / MB)
    }
    return out
  }
  return tree(root, 3)
}

export async function memoryDump(session, { raw = null } = {}) {
  const { browser } = session
  // Chrome now and then answers a dump request with success: false.
  let events
  for (let attempt = 1; ; attempt += 1) {
    events = []
    const off = browser.on("Tracing.dataCollected", (params) => events.push(...params.value))
    await browser.send("Tracing.start", {
      transferMode: "ReportEvents",
      traceConfig: { includedCategories: ["disabled-by-default-memory-infra"], excludedCategories: ["*"] },
    })
    const result = await browser.send("Tracing.requestMemoryDump", { levelOfDetail: "detailed" })
    const done = browser.once("Tracing.tracingComplete", 120_000)
    await browser.send("Tracing.end")
    await done
    off()
    if (result.success) break
    if (attempt === 5) throw new Error("memory dump failed five times")
    await new Promise((resolve) => setTimeout(resolve, 3000))
  }

  const { processInfo } = await browser.send("SystemInfo.getProcessInfo")
  const types = new Map(processInfo.map((p) => [p.id, p.type]))
  const byPid = new Map()
  for (const event of events) {
    if (event.ph !== "v") continue
    const dumps = event.args?.dumps
    if (!dumps) continue
    const entry = byPid.get(event.pid) ?? { pid: event.pid, allocators: {}, totals: {} }
    Object.assign(entry.allocators, dumps.allocators ?? {})
    Object.assign(entry.totals, dumps.process_totals ?? {})
    byPid.set(event.pid, entry)
  }
  const processes = [...byPid.values()].map((entry) => {
    let rollup = null
    try {
      const text = readFileSync(`/proc/${entry.pid}/smaps_rollup`, "utf8")
      const kb = (key) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(text)?.[1] ?? 0)
      rollup = { rssMB: round(kb("Rss") / 1024), pssMB: round(kb("Pss") / 1024), privateMB: round((kb("Private_Clean") + kb("Private_Dirty")) / 1024) }
    } catch {}
    return {
      pid: entry.pid,
      type: types.get(entry.pid) ?? "?",
      privateFootprintMB: round(hex(entry.totals.private_footprint_bytes) / MB),
      rollup,
      allocators: summarizeAllocators(entry.allocators),
    }
  }).sort((a, b) => b.privateFootprintMB - a.privateFootprintMB)
  if (raw) writeFileSync(raw, JSON.stringify([...byPid.values()]))
  return processes
}

export async function pageStats(session) {
  const { page, browser } = session
  const metrics = Object.fromEntries((await page.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]))
  const dom = await page.send("Memory.getDOMCounters")
  const { targetInfos } = await browser.send("Target.getTargets")
  const others = targetInfos.filter((t) => t.type !== "page" && t.type !== "browser").map((t) => ({ type: t.type, url: t.url.replace(/^https?:\/\/[^/]+/, "").slice(0, 80) }))
  return {
    jsHeapUsedMB: round(metrics.JSHeapUsedSize / MB),
    jsHeapTotalMB: round(metrics.JSHeapTotalSize / MB),
    nodes: dom.nodes,
    documents: dom.documents,
    listeners: dom.jsEventListeners,
    elementsInDocument: await session.evaluate("document.getElementsByTagName('*').length"),
    otherTargets: others,
  }
}

export async function measure(session, label, { gc = false, raw = null } = {}) {
  if (gc) {
    await session.page.send("HeapProfiler.collectGarbage")
    await session.page.send("HeapProfiler.collectGarbage")
    await session.wait(2000)
  }
  const stats = await pageStats(session)
  const processes = await memoryDump(session, { raw })
  const renderer = processes.find((p) => p.type === "renderer") ?? processes[0]
  const gpu = processes.find((p) => p.type === "GPU")
  return { label, gc, at: new Date().toISOString(), renderer, gpuFootprintMB: gpu?.privateFootprintMB ?? null, processes: processes.map(({ pid, type, privateFootprintMB }) => ({ pid, type, privateFootprintMB })), page: stats }
}

// Groups a heap snapshot by node type and constructor name. Strings and code
// are folded into one row each; the longest strings are listed separately.
export async function heapSummary(session, { top = 40, save = null } = {}) {
  const { page } = session
  const chunks = []
  const off = page.on("HeapProfiler.addHeapSnapshotChunk", (p) => chunks.push(p.chunk))
  await page.send("HeapProfiler.enable")
  await page.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false, captureNumericValue: false }, { timeoutMs: 600_000 })
  off()
  const text = chunks.join("")
  if (save) writeFileSync(save, text)
  const snap = JSON.parse(text)
  const fields = snap.snapshot.meta.node_fields
  const types = snap.snapshot.meta.node_types[0]
  const F = fields.length
  const iType = fields.indexOf("type")
  const iName = fields.indexOf("name")
  const iSize = fields.indexOf("self_size")
  const byType = new Map()
  const byName = new Map()
  const strings = []
  let total = 0
  const nodes = snap.nodes
  for (let i = 0; i < nodes.length; i += F) {
    const type = types[nodes[i + iType]]
    const name = snap.strings[nodes[i + iName]]
    const size = nodes[i + iSize]
    total += size
    byType.set(type, (byType.get(type) ?? 0) + size)
    let key
    if (type === "string" || type === "concatenated string" || type === "sliced string") {
      key = "(strings)"
      if (size > 64 * 1024) strings.push({ size, head: name.slice(0, 100) })
    } else if (type === "code") key = `(code) ${name.startsWith("(") ? name : ""}`.trim()
    else key = `${type} ${name.slice(0, 60)}`
    const row = byName.get(key) ?? [0, 0]
    row[0] += size
    row[1] += 1
    byName.set(key, row)
  }
  // Plain objects are grouped by their property names (thousands of objects
  // with the same keys are a catalog someone keeps), strings by the property
  // that references them.
  const edgeFields = snap.snapshot.meta.edge_fields
  const edgeTypes = snap.snapshot.meta.edge_types[0]
  const E = edgeFields.length
  const eType = edgeFields.indexOf("type")
  const eName = edgeFields.indexOf("name_or_index")
  const eTo = edgeFields.indexOf("to_node")
  const iEdges = fields.indexOf("edge_count")
  const edges = snap.edges
  const shapes = new Map()
  const stringOwner = new Map()
  let edge = 0
  for (let i = 0; i < nodes.length; i += F) {
    const count = nodes[i + iEdges]
    const isPlain = types[nodes[i + iType]] === "object" && snap.strings[nodes[i + iName]] === "Object"
    const names = []
    for (let k = 0; k < count; k += 1, edge += E) {
      if (edgeTypes[edges[edge + eType]] !== "property") continue
      const name = snap.strings[edges[edge + eName]]
      if (name === "__proto__") continue
      if (isPlain && names.length < 12) names.push(name)
      const to = edges[edge + eTo]
      const toType = types[nodes[to + iType]]
      if ((toType === "string" || toType === "concatenated string" || toType === "sliced string") && !stringOwner.has(to)) stringOwner.set(to, name)
    }
    if (isPlain && names.length > 0) {
      const shape = names.sort().join(",").slice(0, 160)
      const row = shapes.get(shape) ?? [0, 0]
      row[0] += nodes[i + iSize]
      row[1] += 1
      shapes.set(shape, row)
    }
  }
  const stringsByProperty = new Map()
  for (const [to, name] of stringOwner) {
    const key = name.length > 60 ? name.slice(0, 60) : name
    const row = stringsByProperty.get(key) ?? [0, 0]
    row[0] += nodes[to + iSize]
    row[1] += 1
    stringsByProperty.set(key, row)
  }
  const topRows = (map, n) => [...map].sort((a, b) => b[1][0] - a[1][0]).slice(0, n).map(([key, [size, count]]) => ({ key, MB: round(size / MB), count }))

  return {
    totalMB: round(total / MB),
    shapes: topRows(shapes, 30),
    stringsByProperty: topRows(stringsByProperty, 30),
    byType: Object.fromEntries([...byType].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, round(v / MB)])),
    top: [...byName].sort((a, b) => b[1][0] - a[1][0]).slice(0, top).map(([k, [size, count]]) => ({ key: k, MB: round(size / MB), count })),
    bigStrings: strings.sort((a, b) => b.size - a.size).slice(0, 25).map((s) => ({ KB: Math.round(s.size / 1024), head: s.head })),
  }
}

// Retained bytes by the script that allocated them, from V8's sampling heap
// profiler (started before navigation).
export async function samplingByScript(session, { top = 40 } = {}) {
  const { profile } = await session.page.send("HeapProfiler.getSamplingProfile")
  const byScript = new Map()
  const byFunction = new Map()
  let total = 0
  const walk = (node) => {
    const { url, functionName, lineNumber, columnNumber } = node.callFrame
    const size = node.selfSize
    total += size
    if (size > 0) {
      const script = url.replace(/^https?:\/\/[^/]+/, "").replace(/-[A-Za-z0-9_-]{8}\.(js|mjs)$/, ".$1") || "(native)"
      byScript.set(script, (byScript.get(script) ?? 0) + size)
      const fn = `${functionName || "(anonymous)"} ${script}:${lineNumber}:${columnNumber}`
      byFunction.set(fn, (byFunction.get(fn) ?? 0) + size)
    }
    for (const child of node.children) walk(child)
  }
  walk(profile.head)
  const rows = (map) => [...map].sort((a, b) => b[1] - a[1]).slice(0, top).map(([key, size]) => ({ key, MB: round(size / MB) }))
  return { sampledMB: round(total / MB), byScript: rows(byScript), byFunction: rows(byFunction) }
}

export const describe = (m) => {
  const a = m.renderer.allocators
  const total = (v) => (typeof v === "number" ? v : v?.total ?? 0)
  return `${m.label}${m.gc ? " (gc)" : ""}: renderer ${m.renderer.privateFootprintMB} MB, v8 ${total(a.v8)}, blink_gc ${total(a.blink_gc)}, PA ${total(a.partition_alloc)}, malloc ${total(a.malloc)}, gpu-proc ${m.gpuFootprintMB}, heap ${m.page.jsHeapUsedMB}/${m.page.jsHeapTotalMB}, DOM ${m.page.nodes}, listeners ${m.page.listeners}`
}

export const log = (...args) => process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${args.join(" ")}\n`)
