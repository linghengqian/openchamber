// The web server started the way `openchamber serve --foreground` runs it, with
// an import that a compiler can follow, so that it sees the whole program. The
// relative paths assume this file sits in study/ inside the repository.
import { createRequire } from 'node:module'
import { basename } from 'node:path'

const arg = (name: string, fallback: string): string => {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : process.argv[index + 1] ?? fallback
}

// The server also runs itself as if it were `node`. A compiled executable only
// runs its own entry, so the entry answers these calls and leaves the server
// unloaded in those processes. Git helpers: `process.execPath <script> ...`.
const gitHelpers: Record<string, () => Promise<unknown>> = {
  'credential-helper.js': () => import('../packages/web/server/lib/git/credential-helper-runtime.js'),
  'repository-credential-helper.js': () => import('../packages/web/server/lib/git/repository-credential-helper-runtime.js'),
  'ssh-wrapper.js': () => import('../packages/web/server/lib/git/ssh-wrapper-runtime.js'),
}
const gitHelper = gitHelpers[basename(process.argv[2] ?? '')]
// Other helper processes: `process.execPath -e <program>`.
const evaluate = process.argv.indexOf('-e')

if (gitHelper) {
  process.argv.splice(2, 1)
  await gitHelper()
} else if (evaluate === -1) {
  const { startWebUiServer } = await import('../packages/web/server/index.js')
  await startWebUiServer({ port: Number(arg('port', '4899')), host: '127.0.0.1', attachSignals: true, exitOnShutdown: true })
} else {
  new Function('require', process.argv[evaluate + 1] ?? '')(createRequire(import.meta.url))
}
