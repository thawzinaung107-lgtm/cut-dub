import { eq } from 'drizzle-orm'
import { db, pool } from './client.js'
import { roles, userRoles, users } from './schema.js'

const email = process.argv[2]?.trim().toLowerCase()
if (!email) throw new Error('Usage: npm run admin:bootstrap -- user@example.com')

const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1)
if (!user) throw new Error('User not found')
const [role] = await db.select({ id: roles.id }).from(roles).where(eq(roles.name, 'super_admin')).limit(1)
if (!role) throw new Error('Role seed missing; run npm run db:seed first')
await db.insert(userRoles).values({ userId: user.id, roleId: role.id }).onConflictDoNothing()
console.log(`Promoted ${email} to super_admin`)
await pool.end()
