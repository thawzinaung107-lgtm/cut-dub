import { db, pool } from './client.js'
import { roles } from './schema.js'

await db.insert(roles).values([
  { name: 'user' },
  { name: 'admin' },
  { name: 'super_admin' },
]).onConflictDoNothing()
await pool.end()
