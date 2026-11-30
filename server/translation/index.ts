import { pool } from '../../db/client.js'
import { startTranslationWorker } from './worker.js'
try {
 const runtime = await startTranslationWorker()
 let stopping = false
 const stop = () => {
  if (stopping) return
  stopping = true
  void runtime.close().then(() => pool.end()).catch(() => { console.error('TRANSLATION_SHUTDOWN_FAILED'); process.exitCode = 1 })
 }
 process.once('SIGTERM', stop)
 process.once('SIGINT', stop)
 console.log('TRANSLATION_WORKER_READY')
 void runtime.closed.then(() => { if (!stopping) { process.exitCode = 1; return pool.end() } })
} catch {
 console.error('TRANSLATION_WORKER_START_FAILED')
 await pool.end()
 process.exitCode = 1
}
