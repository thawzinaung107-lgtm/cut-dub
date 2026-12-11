import 'dotenv/config'
import { startRenderWorker } from './worker.js'
import { pool } from '../../db/client.js'
if (process.getuid?.() === 0) throw new Error('Run render worker as non-root')
const runtime = await startRenderWorker()
console.log('Render worker ready (concurrency 1)')
let closing = false
for (const event of ['SIGINT','SIGTERM']) process.on(event, async () => { if (closing) return; closing = true; await runtime.close(); await pool.end() })
