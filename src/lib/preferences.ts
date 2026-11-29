import type { Locale } from './i18n'

export interface Preferences { locale: Locale; tourVersion: number; tourCompletedAt: string | null }
export async function saveLocale(locale: Locale): Promise<void> {
  const csrf = document.cookie.split('; ').find((cookie) => cookie.startsWith('capdub_csrf='))?.slice('capdub_csrf='.length)
  const response = await fetch('/api/v1/preferences', { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) }, body: JSON.stringify({ locale }) })
  if (!response.ok) throw new Error('PREFERENCES_SAVE_FAILED')
}
