import 'dotenv/config'
import { loadConfig } from './runtime-config.js'

export const config = loadConfig(process.env)
