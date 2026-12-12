import { buildServer, closeServer } from './app.js'
import { config } from './config.js'

const app = await buildServer()
await app.listen({ host: config.API_HOST, port: config.API_PORT })

let stopping = false
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    if (stopping) return
    stopping = true
    const deadline = setTimeout(() => process.exit(1), 30_000)
    deadline.unref()
    void closeServer(app).catch(() => { process.exitCode = 1 }).finally(() => clearTimeout(deadline))
  })
}
