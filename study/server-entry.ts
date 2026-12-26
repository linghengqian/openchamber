// The web server started the way `openchamber serve --foreground` runs it, with
// an import that a compiler can follow, so that it sees the whole program. The
// relative path assumes this file sits in study/ inside the repository.
import { createRequire } from 'node:module'

const arg = (name: string, fallback: string): string => {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : process.argv[index + 1] ?? fallback
}

// The server starts some helper processes as `process.execPath -e <program>`.
// A compiled executable only runs its own entry, so the entry answers that and
// leaves the server unloaded in the helper.
const evaluate = process.argv.indexOf('-e')
if (evaluate === -1) {
  const { startWebUiServer } = await import('../packages/web/server/index.js')
  await startWebUiServer({ port: Number(arg('port', '4899')), host: '127.0.0.1', attachSignals: true, exitOnShutdown: true })
} else {
  new Function('require', process.argv[evaluate + 1] ?? '')(createRequire(import.meta.url))
}
