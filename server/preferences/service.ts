import { eq } from 'drizzle-orm'
import { db } from '../../db/client.js'
import { userPreferences } from '../../db/schema.js'

export type PreferencePatch = {
  locale?: 'en' | 'my'
  tour?: { version: 1; completed: boolean }
}

function serialize(row?: typeof userPreferences.$inferSelect) {
  return {
    locale: row?.locale === 'en' ? 'en' as const : 'my' as const,
    tourVersion: row?.tourVersion ?? 0,
    tourCompletedAt: row?.tourCompletedAt?.toISOString() ?? null,
  }
}

export async function getPreferences(userId: string) {
  const [row] = await db.select().from(userPreferences).where(eq(userPreferences.userId, userId)).limit(1)
  return serialize(row)
}

export async function patchPreferences(userId: string, input: PreferencePatch) {
  const changes: Partial<typeof userPreferences.$inferInsert> = { updatedAt: new Date() }
  if (input.locale !== undefined) changes.locale = input.locale
  if (input.tour !== undefined) {
    changes.tourVersion = input.tour.version
    changes.tourCompletedAt = input.tour.completed ? new Date() : null
  }
  // A column-scoped atomic upsert preserves simultaneous locale/tour edits and
  // never reads or rewrites profile or project data.
  return db.transaction(async (tx) => {
    const [row] = await tx.insert(userPreferences).values({ userId, ...changes })
      .onConflictDoUpdate({ target: userPreferences.userId, set: changes }).returning()
    return serialize(row)
  })
}
