// An isolated OpenChamber + OpenCode stand on the fixture model provider.
// Nothing here reads the caller's OpenChamber or OpenCode state: every child
// gets a fresh HOME under --root and a clean environment.

import { spawn, execFileSync } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync, openSync, readdirSync, readFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { connect } from "node:net"
import { pathToFileURL } from "node:url"
import process from "node:process"

export const wait = (ms) => new Promise((r) => setTimeout(r, ms))

const portBusy = (port) => new Promise((done) => {
  const socket = connect({ port, host: "127.0.0.1" })
  socket.once("connect", () => { socket.destroy(); done(true) })
  socket.once("error", () => done(false))
})

const descendants = (root) => {
  const children = new Map()
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      const ppid = Number(/^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${name}/status`, "utf8"))?.[1])
      children.set(ppid, [...(children.get(ppid) ?? []), Number(name)])
    } catch {}
  }
  const out = []
  const queue = [root]
  while (queue.length) {
    const pid = queue.shift()
    out.push(pid)
    queue.push(...(children.get(pid) ?? []))
  }
  return out
}

// The program's file name and the start of its arguments; long install paths
// would otherwise push the arguments out of a shortened command line.
function commandLine(pid) {
  const [program = "", ...args] = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean)
  return { program: program.split("/").pop(), cmd: args.join(" ").slice(0, 120) }
}

// Memory and CPU of one process, from /proc.
export function processMemory(pid) {
  try {
    const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8")
    const kb = (key) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(rollup)?.[1] ?? 0)
    const status = readFileSync(`/proc/${pid}/status`, "utf8")
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    const mb = (value) => Math.round(value / 102.4) / 10
    return {
      pid,
      ...commandLine(pid),
      rssMB: mb(kb("Rss")),
      pssMB: mb(kb("Pss")),
      privateMB: mb(kb("Private_Clean") + kb("Private_Dirty")),
      swapMB: mb(kb("Swap")),
      peakRssMB: mb(Number(/^VmHWM:\s+(\d+) kB/m.exec(status)?.[1] ?? 0)),
      threads: Number(/^Threads:\s+(\d+)/m.exec(status)?.[1] ?? 0),
      cpuSeconds: (Number(fields[11]) + Number(fields[12])) / 100,
    }
  } catch {
    return null
  }
}

// The server's own process and everything it started.
const treeMemory = (pid) => {
  const [own, ...rest] = descendants(pid)
  return { server: processMemory(own), children: rest.map(processMemory).filter(Boolean).sort((a, b) => b.pssMB - a.pssMB).slice(0, 8) }
}

export async function startStand({ repo, cli, dist, root, port, fixturePort, opencode, projects = null, extraProviders = {}, extraEnv = {}, extraServers = [], serverCommand = null }) {
  for (const p of [port, fixturePort]) if (await portBusy(p)) throw new Error(`port ${p} is in use`)
  const fixtureModule = await import(pathToFileURL(join(repo, "scripts/perf/fixture-provider.mjs")).href)
  const home = join(root, "home")
  const data = join(root, "oc-data")
  const projectList = projects ?? [join(root, "project")]
  const project = projectList[0]
  for (const dir of [home, data, project]) mkdirSync(dir, { recursive: true })

  if (!existsSync(join(project, ".git"))) {
    execFileSync("git", ["init", "-q"], { cwd: project })
    for (let i = 0; i < 40; i += 1) {
      writeFileSync(join(project, `file-${i}.ts`), `export const value${i} = ${i}\n`.repeat(40))
    }
    execFileSync("git", ["-c", "user.name=perf", "-c", "user.email=perf@example.invalid", "add", "."], { cwd: project })
    execFileSync("git", ["-c", "user.name=perf", "-c", "user.email=perf@example.invalid", "commit", "-qm", "seed"], { cwd: project })
  }

  const settings = join(data, "settings.json")
  if (!existsSync(settings)) {
    const now = Date.now()
    const entries = projectList.map((path, index) => ({
      id: `path_${Buffer.from(path).toString("base64url")}`,
      path,
      label: basename(path),
      addedAt: now,
      lastOpenedAt: now - index * 1000,
      sidebarCollapsed: index > 2,
    }))
    writeFileSync(settings, JSON.stringify({
      homeDirectory: home,
      projects: entries,
      activeProjectId: entries[0].id,
      lastDirectory: project,
      defaultModel: "perf/stream-300cps",
    }, null, 2))
  }

  const fixtureConfig = fixtureModule.fixtureProviderConfig(fixturePort)
  const config = {
    provider: { ...fixtureConfig.provider, ...extraProviders },
    model: "perf/stream-300cps",
    small_model: "perf/stream-1200cps",
    autoupdate: false,
    share: "disabled",
  }
  // A catalog of a few hundred models is larger than one environment variable
  // may be (128 KB), so it goes into the stand's global OpenCode config.
  mkdirSync(join(home, ".config/opencode"), { recursive: true })
  writeFileSync(join(home, ".config/opencode/opencode.json"), JSON.stringify(config))
  const env = {
    HOME: home,
    USER: process.env.USER ?? "perf",
    PATH: process.env.PATH,
    SHELL: "/bin/sh",
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    LANG: "C.UTF-8",
    // A blank (whitespace) password keeps the login-shell snapshot, which the
    // server merges into its environment, from switching UI auth on.
    OPENCHAMBER_UI_PASSWORD: " ",
    OPENCHAMBER_DATA_DIR: data,
    OPENCHAMBER_SKIP_ONBOARDING: "1",
    ...(dist ? { OPENCHAMBER_DIST_DIR: dist } : {}),
    ...(opencode ? { OPENCODE_BINARY: opencode } : {}),
    ...extraEnv,
  }
  const cliPath = cli ?? join(repo, "packages/web/bin/cli.js")
  const resolver = resolve(cliPath, "../../scripts/register-server-sources.mjs")
  const preload = cli ? [] : existsSync(resolver) ? ["--import", pathToFileURL(resolver).href] : []

  const fixture = spawn(process.execPath, [join(repo, "scripts/perf/fixture-provider.mjs"), String(fixturePort)], {
    stdio: ["ignore", openSync(join(root, "fixture.log"), "a"), openSync(join(root, "fixture.log"), "a")],
  })
  const helpers = extraServers.map(([script, ...args]) => spawn(process.execPath, [script, ...args.map(String)], {
    stdio: ["ignore", openSync(join(root, "fixture.log"), "a"), openSync(join(root, "fixture.log"), "a")],
  }))
  const [command, ...commandArgs] = serverCommand
    ? [...serverCommand, "--port", String(port)]
    : [process.execPath, ...preload, cliPath, "serve", "--port", String(port), "--foreground"]
  const spawnedAt = Date.now()
  const server = spawn(command, commandArgs, {
    cwd: project,
    env,
    detached: true,
    stdio: ["ignore", openSync(join(root, "server.log"), "a"), openSync(join(root, "server.log"), "a")],
  })

  const stop = async () => {
    // OpenCode runs in its own process group, so collect the whole tree first.
    const tree = descendants(server.pid)
    for (const child of [server, fixture]) {
      if (child.exitCode !== null) continue
      try { process.kill(child === server ? -child.pid : child.pid, "SIGTERM") } catch {}
    }
    for (const helper of helpers) helper.kill("SIGTERM")
    await wait(5000)
    for (const pid of [...tree, fixture.pid, ...helpers.map((h) => h.pid)]) {
      try { process.kill(pid, "SIGKILL") } catch {}
    }
  }

  const url = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 180_000
  let last = "no answer"
  for (;;) {
    if (server.exitCode !== null) { await stop(); throw new Error(`server exited ${server.exitCode}; see ${root}/server.log`) }
    const ok = await fetch(`${url}/api/session?limit=1&directory=${encodeURIComponent(project)}`).then((r) => { last = `HTTP ${r.status}`; return r.ok }, () => false)
    if (ok) break
    if (Date.now() - spawnedAt < 20_000) { await wait(100); continue }
    if (Date.now() > deadline) { await stop(); throw new Error(`server did not become ready (${last}); see ${root}/server.log`) }
    await wait(1000)
  }

  const readyMs = Date.now() - spawnedAt

  const session = (args, timeoutMs = 180_000) => new Promise((done, fail) => {
    const dirArgs = args.includes("--dir") ? [] : ["--dir", project]
    const child = spawn(process.execPath, [...preload, cliPath, "session", ...args, "--port", String(port), ...dirArgs, "--json"], { env, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let err = ""
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs)
    child.stdout.on("data", (c) => { out += c })
    child.stderr.on("data", (c) => { err += c })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code !== 0) return fail(new Error(`session ${args[0]} -> ${code}: ${(err || out).slice(0, 400)}`))
      try { done(JSON.parse(out)) } catch { done(out) }
    })
  })

  return { url, project, env, session, stop, root, serverPid: server.pid, readyMs, serverMemory: () => treeMemory(server.pid) }
}
