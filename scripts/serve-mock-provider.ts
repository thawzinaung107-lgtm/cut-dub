import { startMockProvider } from '../tests/ai/mock-provider.js'

/**
 * Development review helper: runs the deterministic mock provider on a fixed loopback port so an
 * isolated review API can name it in `AI_INTERNAL_ALLOWLIST`. It is not a production service and
 * every response is labelled `[MOCK_AI_OUTPUT]` / `x-mock-provider: true`.
 */
const port = Number(process.argv[2] ?? 9010)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Usage: tsx scripts/serve-mock-provider.ts [port]')
const mock = await startMockProvider({ port })
console.log(`mock AI provider listening on ${mock.url}`)
const stop = async () => { await mock.close(); process.exit(0) }
process.on('SIGTERM', () => void stop())
process.on('SIGINT', () => void stop())
