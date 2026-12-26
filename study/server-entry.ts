// The web server started from a static import, the way `openchamber serve
// --foreground` runs it, so that a compiler sees the whole program.
// The relative path assumes this file sits in study/ inside the repository.
import { startWebUiServer } from '../packages/web/server/index.js'

const arg = (name: string, fallback: string): string => {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : process.argv[index + 1] ?? fallback
}

await startWebUiServer({ port: Number(arg('port', '4899')), host: '127.0.0.1', attachSignals: true, exitOnShutdown: true })
