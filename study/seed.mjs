// Synthetic data at a heavy user's scale: many repositories and git worktrees,
// and many sessions. A few template sessions are produced for real through
// OpenCode (against the fixture provider) and then cloned in its database.

import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { randomBytes } from "node:crypto"

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=perf", "-c", "user.email=perf@example.invalid", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: "pipe" })

export function makeRepositories(base, { projects, worktrees }) {
  const repos = []
  for (let i = 0; i < projects; i += 1) {
    const name = `service-${String(i).padStart(2, "0")}`
    const dir = join(base, "repos", name)
    mkdirSync(join(dir, "src"), { recursive: true })
    git(dir, "init", "-q")
    writeFileSync(join(dir, "README.md"), `# ${name}\n\nRepository number ${i}.\n`)
    for (let f = 0; f < 12; f += 1) {
      writeFileSync(join(dir, "src", `module-${f}.ts`), `export const ${name.replace("-", "_")}_${f} = ${f}\n`.repeat(30))
    }
    git(dir, "add", ".")
    git(dir, "commit", "-qm", `seed ${name}`)
    repos.push({ dir, name, worktrees: [] })
  }
  for (let w = 0; w < worktrees; w += 1) {
    // Skewed: a few repositories carry most worktrees, as long-lived installs do.
    const repo = repos[Math.floor(repos.length * ((w * 0.6180339887) % 1) ** 2)]
    const dir = join(base, "worktrees", `${repo.name}-wt-${String(w).padStart(3, "0")}`)
    git(repo.dir, "worktree", "add", "-q", "-b", `wt-${w}`, dir)
    repo.worktrees.push(dir)
  }
  return repos
}

// Extra providers so the model catalog has the size of a few real providers.
export function syntheticProviders(fixturePort, { providers = 3, models = 170 } = {}) {
  const out = {}
  for (let p = 0; p < providers; p += 1) {
    out[`router${p}`] = {
      npm: "@ai-sdk/openai-compatible",
      name: `Synthetic router ${p}`,
      options: { baseURL: `http://127.0.0.1:${fixturePort}/v1`, apiKey: "unused" },
      models: Object.fromEntries(Array.from({ length: models }, (_, m) => [
        `vendor-${m % 23}/model-${p}-${m}-instruct`,
        {
          name: `Vendor ${m % 23} Model ${p}.${m} Instruct (long context)`,
          family: `family-${m % 40}`,
          reasoning: m % 2 === 0,
          tool_call: true,
          attachment: m % 3 === 0,
          temperature: true,
          release_date: "2026-06-01",
          modalities: { input: ["text", "image", "pdf"], output: ["text"] },
          cost: { input: 0.25 + (m % 17), output: 1 + (m % 31), cache_read: 0.1, cache_write: 0.3 },
          limit: { context: 200000 + m, output: 64000 },
        },
      ])),
    }
  }
  return out
}

const hex12 = (value) => value.toString(16).padStart(12, "0")
const MASK = 0xffffffffffffn
let counter = 0n
const idKey = (ms) => (BigInt(ms) * 4096n + (counter++ % 4096n)) & MASK
const suffix = () => randomBytes(10).toString("base64url").replace(/[-_]/g, "a").slice(0, 14)
const sessionId = (ms) => `ses_${hex12(MASK ^ idKey(ms))}${suffix()}`
const messageId = (ms) => `msg_${hex12(idKey(ms))}${suffix()}`

// A small deterministic generator keeps two seeds of one build comparable.
const random = (seed) => () => {
  seed = (seed * 48271) % 2147483647
  return seed / 2147483647
}

const columns = (db, table) => db.prepare(`pragma table_info("${table}")`).all().map((c) => c.name)

const inserter = (db, table) => {
  const names = columns(db, table)
  const statement = db.prepare(`insert into "${table}" (${names.map((n) => `"${n}"`).join(",")}) values (${names.map(() => "?").join(",")})`)
  return (row) => statement.run(...names.map((n) => row[n] ?? null))
}

export function cloneSessions(dbPath, { templates, repos, projectIds, sessions, children, archived, inWork, seed = 7 }) {
  const db = new DatabaseSync(dbPath)
  db.exec("PRAGMA busy_timeout=20000")
  const rand = random(seed)
  const loaded = templates.map(({ id, weight }) => ({
    weight,
    row: db.prepare("select * from session_v2 where id = ?").get(id),
    messages: db.prepare("select * from session_message where session_id = ? order by seq").all(id),
    parts: db.prepare("select * from session_part where session_id = ?").all(id),
    sequence: db.prepare("select * from event_sequence where aggregate_id = ?").get(id),
  }))
  const totalWeight = loaded.reduce((sum, t) => sum + t.weight, 0)
  const pickTemplate = () => {
    let at = rand() * totalWeight
    for (const t of loaded) if ((at -= t.weight) <= 0) return t
    return loaded[0]
  }
  const pickPlace = () => {
    const index = Math.floor(repos.length * rand() ** 1.7)
    const repo = repos[index]
    const inWorktree = repo.worktrees.length > 0 && rand() < 0.55
    return { projectId: projectIds[index], directory: inWorktree ? repo.worktrees[Math.floor(rand() * repo.worktrees.length)] : repo.dir }
  }

  const insertSession = inserter(db, "session_v2")
  const insertMessage = inserter(db, "session_message")
  const insertPart = inserter(db, "session_part")
  const insertSequence = inserter(db, "event_sequence")

  const now = Date.now()
  const span = 90 * 24 * 3600 * 1000
  const roots = []
  const made = []
  let messageCount = 0
  const rootCount = sessions - children
  const archivedRoots = Math.max(0, archived - Math.round(children * 0.29))
  db.exec("BEGIN")
  for (let i = 0; i < sessions; i += 1) {
    const isChild = i >= rootCount
    const template = pickTemplate()
    const created = Math.floor(now - rand() * span)
    const updated = created + Math.floor(rand() * 3600_000)
    const parent = isChild ? roots[Math.floor(rand() * roots.length)] : null
    const place = parent ?? pickPlace()
    const id = sessionId(created)
    const working = !isChild && i < inWork
    const metadata = JSON.parse(template.row.metadata ?? "{}")
    if (working) metadata.openchamber = { ...metadata.openchamber, work: { state: "open", openedAt: now - i * 60_000, openedBy: "auto" } }
    else if (metadata.openchamber) delete metadata.openchamber.work
    const isArchived = !working && (isChild ? rand() < 0.29 : i >= rootCount - archivedRoots)
    insertSession({
      ...template.row,
      id,
      project_id: place.projectId,
      parent_id: parent?.id ?? null,
      directory: place.directory,
      slug: `clone-${i}`,
      title: `${isChild ? "Subtask" : "Task"} ${i}: tighten retry handling in module ${i % 97}`,
      metadata: JSON.stringify(metadata),
      time_created: created,
      time_updated: working ? now - i * 60_000 : updated,
      time_idle: updated,
      time_busy: created,
      time_archived: isArchived ? updated : null,
    })
    const ids = new Map()
    for (const message of template.messages) {
      const next = messageId(created + Number(message.seq))
      ids.set(message.id, next)
      insertMessage({ ...message, id: next, session_id: id })
    }
    for (const part of template.parts) insertPart({ ...part, message_id: ids.get(part.message_id), session_id: id })
    if (template.sequence) insertSequence({ ...template.sequence, aggregate_id: id })
    messageCount += template.messages.length
    const record = { id, directory: place.directory, projectId: place.projectId, archived: isArchived, child: isChild, working }
    made.push(record)
    if (!isChild) roots.push(record)
  }
  db.exec("COMMIT")
  db.close()
  return { sessions: made, messageCount }
}
