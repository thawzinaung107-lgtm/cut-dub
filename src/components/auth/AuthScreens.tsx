import '../../lib/authLocale'
import { useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { authApi, AuthApiError, type AuthUser } from '../../lib/auth'
import type { Locale } from '../../lib/i18n'
import { useTranslation } from 'react-i18next'
import { apiErrorKey } from '../../lib/apiError'
import AuthLayout from './AuthLayout'
import { ArrowRight, Eye, EyeOff, LockKeyhole } from 'lucide-react'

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
  const [showPassword, setShowPassword] = useState(false)
  const verification = useRef<{ token: string; request: Promise<{ status: string }> } | null>(null)
  const profileUser = useRef(user?.id)

  useEffect(() => { setError(''); setNotice(''); setPassword(''); setShowPassword(false) }, [page])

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
    <div className="auth-field">
      <div className={`auth-input-wrap ${type === 'password' ? 'auth-password' : ''}`}>
        <label>
          <span>{label}</span>
          <input required={!disabled} disabled={disabled} value={value} onChange={(event) => setValue(event.target.value)} type={type === 'password' && showPassword ? 'text' : type} autoComplete={autoComplete} minLength={type === 'password' ? 12 : undefined} maxLength={type === 'password' ? 128 : 320} aria-describedby={hint ? 'password-hint' : undefined} />
        </label>
        {type === 'password' && <button type="button" className="auth-password-toggle" aria-label={t(showPassword ? 'hidePassword' : 'showPassword')} aria-pressed={showPassword} onClick={() => setShowPassword((value) => !value)}>{showPassword ? <Eye size={20} aria-hidden="true" /> : <EyeOff size={20} aria-hidden="true" />}</button>}
      </div>
      {hint && <span id="password-hint" className="auth-hint">{hint}</span>}
    </div>
  )

  const messages = <>{error && <p role="alert" className="auth-message auth-error">{t(error)}</p>}{notice && <p role="status" className="auth-message">{t(notice)}</p>}</>
  const isEntry = page === 'sign-in' || page === 'register'
  let content: ReactNode
  if (page === 'verify-email') {
    content = <div className="auth-panel auth-utility"><h1>{title}</h1><p role={error ? 'alert' : 'status'} className="auth-description">{notice ? t(notice) : error ? t(error) : t('verifyMessage')}</p><button onClick={() => onPageChange('sign-in')} className="auth-submit">{t('back')}<ArrowRight size={18} aria-hidden="true" /></button></div>
  } else if (page === 'profile' && user) {
    content = <form noValidate onSubmit={submit} className="auth-panel auth-form auth-utility"><h1>{title}</h1>{field(t('email'), user.email, () => undefined, 'email', 'email', undefined, true)}{field(t('displayName'), displayName, setDisplayName)}<p className="auth-hint">{user.roles.map((role) => t(`roles.${role}`)).join(', ')}</p>{messages}<button disabled={busy} className="auth-submit">{busy ? t('loading') : t('save')}</button><button type="button" onClick={onSignOut} className="auth-secondary">{t('signOut')}</button>{onReplayTour && <button type="button" onClick={onReplayTour} className="auth-text-button">{t('replayTour')}</button>}</form>
  } else {
    content = <>
      <div className="auth-intro"><h1>{isEntry ? t(page === 'register' ? 'joinTitle' : 'welcomeTitle') : title}</h1><p>{t(isEntry ? 'welcomeDescription' : page === 'forgot-password' ? 'forgotDescription' : 'resetDescription')}</p></div>
      <section className="auth-panel" aria-label={title}>
        {isEntry && <nav className="auth-tabs" aria-label={t('accountAccess')}><button type="button" aria-current={page === 'sign-in' ? 'page' : undefined} onClick={() => onPageChange('sign-in')}>{t('signIn')}</button><button type="button" aria-current={page === 'register' ? 'page' : undefined} onClick={() => onPageChange('register')}>{t('signUp')}</button></nav>}
        <form noValidate onSubmit={submit} className="auth-form" aria-label={title}>
          {page === 'register' && field(t('displayName'), displayName, setDisplayName, 'text', 'name')}
          {page !== 'reset-password' && field(t('email'), email, setEmail, 'email', 'email')}
          {(isEntry || page === 'reset-password') && field(t('password'), password, setPassword, 'password', page === 'sign-in' ? 'current-password' : 'new-password', page === 'sign-in' ? undefined : t('passwordHint'))}
          {page === 'sign-in' && <button type="button" onClick={() => onPageChange('forgot-password')} className="auth-forgot">{t('forgotPassword')}</button>}
          {messages}
          <button disabled={busy} className="auth-submit">{busy ? t('loading') : page === 'forgot-password' ? t('continue') : title}</button>
          <p className="auth-account-prompt">{page === 'register' ? t('haveAccount') : isEntry ? t('noAccount') : ''}{' '}<button type="button" onClick={() => onPageChange(page === 'sign-in' ? 'register' : 'sign-in')}>{page === 'sign-in' ? t('signUp') : t('signIn')}</button></p>
        </form>
        <p className="auth-privacy"><LockKeyhole size={14} aria-hidden="true" />{t('privacy')}</p>
      </section>
    </>
  }

  return <AuthLayout locale={locale} onLocaleChange={onLocaleChange} onHome={onHome}>{content}</AuthLayout>
}
