import { buildServer } from './app.js'
import { config } from './config.js'

const app = await buildServer()
await app.listen({ host: config.API_HOST, port: config.API_PORT })
