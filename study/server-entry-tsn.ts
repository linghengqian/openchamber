// The entry for tsn, which compiles a closed world without eval: static imports
// only, so it skips server/index.js (that one loads the server with import()).
// The relative path assumes this file sits in study/ inside the repository.
import { startWebUiServer } from '../packages/web/server/runtime.js'

const index = process.argv.indexOf('--port')
await startWebUiServer({ port: Number(index === -1 ? 4899 : process.argv[index + 1]), host: '127.0.0.1', attachSignals: true, exitOnShutdown: true })
