// The entry for tsn, which has no eval: the server started from a static
// import. The relative path assumes this file sits in study/ inside the
// repository.
import { startWebUiServer } from '../packages/web/server/index.js'

const index = process.argv.indexOf('--port')
await startWebUiServer({ port: Number(index === -1 ? 4899 : process.argv[index + 1]), host: '127.0.0.1', attachSignals: true, exitOnShutdown: true })
