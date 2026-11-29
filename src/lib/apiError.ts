import i18n from './i18n'

/** Keep API failures as keys in state, translating only when rendering. */
export function apiErrorKey(code: string, fallback = 'common:errors.unknown'): string {
  const key = `common:errors.${code}`
  return i18n.exists(key) ? key : fallback
}
