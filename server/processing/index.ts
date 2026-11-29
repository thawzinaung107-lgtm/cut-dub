import { pool } from '../../db/client.js'
import { startProcessingWorker } from './worker.js'
import { ProbeError } from './probe.js'

try {
  const runtime = await startProcessingWorker()
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    void runtime.close().then(() => pool.end()).catch(() => { console.error('PROCESSING_SHUTDOWN_FAILED'); process.exitCode = 1 })
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  console.log('PROCESSING_WORKER_READY')
  void runtime.closed.then(() => { if (!stopping) { process.exitCode = 1; return pool.end() } })
} catch (error) {
  console.error(error instanceof ProbeError ? error.code : 'PROCESSING_WORKER_START_FAILED')
  await pool.end()
  process.exitCode = 1
}
