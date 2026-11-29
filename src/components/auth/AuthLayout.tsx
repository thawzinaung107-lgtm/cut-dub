import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { Locale } from '../../lib/i18n'

interface AuthLayoutProps {
  locale: Locale
  onLocaleChange: (locale: Locale) => void
  children: ReactNode
  onHome?: () => void
}

export default function AuthLayout({ locale, onLocaleChange, children, onHome }: AuthLayoutProps) {
  const { t } = useTranslation('auth')
  return (
    <div className="flex min-h-screen items-center justify-center bg-white px-5 py-10 text-[#111]">
      <div className="w-full max-w-[430px]">
        <div className="mb-8 flex items-center justify-between">
          <button type="button" onClick={onHome} aria-label={t('home')} className="flex items-center gap-3"><img src="/brand/david-logo.jpg" alt="David" className="h-9 w-9 rounded-lg object-cover" /><span className="text-[18px] font-bold">Cap &amp; Dub</span></button>
          <select aria-label={t('locale')} value={locale} onChange={(event) => onLocaleChange(event.target.value as Locale)} className="rounded-[8px] border border-[#e9e9e9] bg-white px-2 py-1.5 text-[12px] outline-none focus:border-[#55cff7]">
            <option value="en">EN</option>
            <option value="my">MM</option>
          </select>
        </div>
        <div className="rounded-[16px] border border-[#e9e9e9] bg-white p-6 shadow-[0_16px_50px_rgba(17,17,17,0.06)] sm:p-8">{children}</div>
      </div>
    </div>
  )
}
