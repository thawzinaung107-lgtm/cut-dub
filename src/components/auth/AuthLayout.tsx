import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { Locale } from '../../lib/i18n'
import { BrandMark } from '../Sidebar'
import './Auth.css'

interface AuthLayoutProps {
  locale: Locale
  onLocaleChange: (locale: Locale) => void
  children: ReactNode
  onHome?: () => void
}

export default function AuthLayout({ locale, onLocaleChange, children, onHome }: AuthLayoutProps) {
  const { t } = useTranslation('auth')
  return (
    <main id="main-content" className="auth-layout">
      <div className="auth-container">
        <header className="auth-header">
          <button type="button" onClick={onHome} aria-label={t('home')} className="auth-brand"><BrandMark size={32} /><span>Cap &amp; Dub</span></button>
          <select aria-label={t('locale')} value={locale} onChange={(event) => onLocaleChange(event.target.value as Locale)} className="auth-locale">
            <option value="en">EN</option>
            <option value="my">MM</option>
          </select>
        </header>
        {children}
      </div>
    </main>
  )
}
