import { useTranslation } from 'react-i18next'
import type { Locale } from '../lib/i18n'

export default function LanguageSwitch({ locale, onChange }: { locale: Locale; onChange: (locale: Locale) => void }) {
  const { t } = useTranslation('common')
  return <div className="language-switch" role="group" aria-label={t('language')}><button type="button" lang="en" aria-pressed={locale === 'en'} onClick={() => onChange('en')}>EN</button><button type="button" lang="my" aria-pressed={locale === 'my'} onClick={() => onChange('my')}>MM</button></div>
}
