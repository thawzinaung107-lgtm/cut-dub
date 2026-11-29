import '../../lib/authLocale'
import { useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { authApi, AuthApiError, type AuthUser } from '../../lib/auth'
import type { Locale } from '../../lib/i18n'
import { useTranslation } from 'react-i18next'
import { apiErrorKey } from '../../lib/apiError'
import AuthLayout from './AuthLayout'

export type AuthPage = 'sign-in' | 'register' | 'verify-email' | 'forgot-password' | 'reset-password' | 'profile'

interface AuthScreensProps {
  page: AuthPage
  locale: Locale
  onLocaleChange: (locale: Locale) => void
  user: AuthUser | null
  token?: string
  onPageChange: (page: AuthPage) => void
  onAuthenticated: (user: AuthUser) => void
  onSignOut: () => void
  onReplayTour?: () => void
  onHome?: () => void
}

export default function AuthScreens({ page, locale, onLocaleChange, user, token = '', onPageChange, onAuthenticated, onSignOut, onReplayTour, onHome }: AuthScreensProps) {
  const { t } = useTranslation('auth')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [displayName, setDisplayName] = useState(user?.displayName ?? '')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const verification = useRef<{ token: string; request: Promise<{ status: string }> } | null>(null)
  const profileUser = useRef(user?.id)

  useEffect(() => {
    if (user && profileUser.current !== user.id) {
      profileUser.current = user.id
      setDisplayName(user.displayName)
    }
  }, [user])

  useEffect(() => {
    if (page !== 'verify-email' || !token) return
    let active = true
    if (verification.current?.token !== token) verification.current = { token, request: authApi.verifyEmail(token) }
    verification.current.request.then(() => { if (active) setNotice('verifySuccess') }).catch((caught: unknown) => { if (active) setError(apiErrorKey(caught instanceof AuthApiError ? caught.code : 'unknown')) })
    return () => { active = false }
  }, [page, token])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    setNotice('')
    const needsEmail = ['sign-in', 'register', 'forgot-password'].includes(page)
    const needsPassword = ['sign-in', 'register', 'reset-password'].includes(page)
    if (needsEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setError('requiredEmail'); return }
    if ((page === 'register' || page === 'profile') && !displayName.trim()) { setError('requiredName'); return }
    if (needsPassword && (password.length < 12 || password.length > 128)) { setError('invalidPassword'); return }
    setBusy(true)
    try {
      if (page === 'sign-in') {
        const result = await authApi.login(email, password)
        onAuthenticated(result.user)
      } else if (page === 'register') {
        await authApi.register(email, password, displayName)
        setNotice('registrationSent')
      } else if (page === 'forgot-password') {
        await authApi.forgotPassword(email)
        setNotice('resetSent')
      } else if (page === 'reset-password') {
        await authApi.resetPassword(token, password)
        setNotice('resetDone')
        onPageChange('sign-in')
      } else if (page === 'profile' && user) {
        const result = await authApi.updateProfile(displayName, locale)
        onAuthenticated(result.user)
        setNotice('saved')
      }
    } catch (caught) {
      const code = caught instanceof AuthApiError ? caught.code : 'unknown'
      setError(code === 'EMAIL_NOT_VERIFIED' ? 'verificationRequired' : apiErrorKey(code))
    } finally {
      setBusy(false)
    }
  }

  const title = page === 'sign-in' ? t('signIn') : page === 'register' ? t('createAccount') : page === 'verify-email' ? t('verifyTitle') : page === 'forgot-password' ? t('forgotPassword') : page === 'reset-password' ? t('resetTitle') : t('account')
  const field = (label: string, value: string, setValue: (value: string) => void, type = 'text', autoComplete?: string, hint?: string, disabled = false) => (
    <label className="block">
      <span className="mb-1.5 block text-[13px] font-semibold">{label}</span>
      <input required={!disabled} disabled={disabled} value={value} onChange={(event) => setValue(event.target.value)} type={type} autoComplete={autoComplete} minLength={type === 'password' ? 12 : undefined} maxLength={type === 'password' ? 128 : 320} className="w-full rounded-[9px] border border-[#e5e5e5] px-3.5 py-3 text-[14px] outline-none transition focus:border-[#55cff7] focus:ring-2 focus:ring-[#55cff7]/20 disabled:bg-[#f7f7f6] disabled:text-[#777]" />
      {hint && <span className="mt-1 block text-[11px] text-[#777]">{hint}</span>}
    </label>
  )

  let content: ReactNode
  if (page === 'verify-email') {
    content = <div><h1 className="text-[24px] font-bold">{title}</h1><p className="mt-3 text-[14px] leading-relaxed text-[#666a70]">{notice ? t(notice) : error ? t(error) : t('verifyMessage')}</p><button onClick={() => onPageChange('sign-in')} className="mt-6 text-[13px] font-semibold underline">{t('back')}</button></div>
  } else if (page === 'profile' && user) {
    content = <form noValidate onSubmit={submit} className="space-y-4"><h1 className="mb-5 text-[24px] font-bold">{title}</h1>{field(t('email'), user.email, () => undefined, 'email', 'email', undefined, true)}{field(t('displayName'), displayName, setDisplayName)}<p className="text-[12px] text-[#777]">{user.roles.map((role) => t(`roles.${role}`)).join(', ')}</p>{error && <p role="alert" className="rounded-[8px] bg-red-50 px-3 py-2 text-[12px] text-red-800">{t(error)}</p>}{notice && <p role="status" className="rounded-[8px] bg-[#e9f9ff] px-3 py-2 text-[12px]">{t(notice)}</p>}<button disabled={busy} className="w-full rounded-[9px] bg-[#111] px-4 py-3 text-[14px] font-semibold text-white disabled:opacity-60">{busy ? t('loading') : t('save')}</button><button type="button" onClick={onSignOut} className="w-full rounded-[9px] border border-[#e9e9e9] px-4 py-3 text-[14px] font-semibold">{t('signOut')}</button></form>
  } else {
    content = <form noValidate onSubmit={submit} className="space-y-4"><h1 className="mb-5 text-[24px] font-bold">{title}</h1>{page === 'register' && field(t('displayName'), displayName, setDisplayName, 'text', 'name')}{page !== 'reset-password' && field(t('email'), email, setEmail, 'email', 'email')}{(page === 'sign-in' || page === 'register' || page === 'reset-password') && field(t('password'), password, setPassword, 'password', page === 'sign-in' ? 'current-password' : 'new-password', t('passwordHint'))}{error && <p role="alert" className="rounded-[8px] bg-red-50 px-3 py-2 text-[12px] text-red-800">{t(error)}</p>}{notice && <p role="status" className="rounded-[8px] bg-[#e9f9ff] px-3 py-2 text-[12px]">{t(notice)}</p>}<button disabled={busy} className="w-full rounded-[9px] bg-[#111] px-4 py-3 text-[14px] font-semibold text-white transition hover:bg-[#252525] disabled:opacity-60">{busy ? t('loading') : page === 'forgot-password' ? t('continue') : title}</button>{page === 'sign-in' && <button type="button" onClick={() => onPageChange('forgot-password')} className="w-full text-[12px] font-semibold text-[#555]">{t('forgotPassword')}</button>}<p className="pt-2 text-center text-[12px] text-[#666a70]">{page === 'register' ? t('haveAccount') : t('noAccount')}{' '}<button type="button" onClick={() => onPageChange(page === 'register' ? 'sign-in' : 'register')} className="font-bold text-[#111] underline">{page === 'register' ? t('signIn') : t('createAccount')}</button></p></form>
  }

  return <AuthLayout locale={locale} onLocaleChange={onLocaleChange} onHome={onHome}>{content}{page === 'profile' && onReplayTour && <button type="button" onClick={onReplayTour} className="mt-4 w-full text-sm underline">{t('replayTour')}</button>}</AuthLayout>
}
