// The same entry as server-entry.ts over the built server, for plain Node.
import { startWebUiServer } from '../packages/web/build/server/index.js'

const index = process.argv.indexOf('--port')
await startWebUiServer({ port: Number(index === -1 ? 4899 : process.argv[index + 1]), host: '127.0.0.1', attachSignals: true, exitOnShutdown: true })
