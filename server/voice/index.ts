import { pool } from '../../db/client.js'
import { startVoiceWorker } from './worker.js'
const runtime=await startVoiceWorker()
const stop=async()=>{await runtime.close();await pool.end()}
process.once('SIGINT',()=>void stop())
process.once('SIGTERM',()=>void stop())
await runtime.closed
