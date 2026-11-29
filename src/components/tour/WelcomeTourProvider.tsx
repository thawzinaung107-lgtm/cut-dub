import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { TourOverlay } from './TourOverlay'
import './tour.css'
import { TOUR_VERSION, tourSteps, type TourLocale } from './model'

type Preferences = { locale: TourLocale; tourVersion: number; tourCompletedAt: string | null }
type TourContextValue = { replay: () => void; isOpen: boolean }
const TourContext = createContext<TourContextValue | null>(null)

async function preferences(method: 'GET' | 'PATCH', signal?: AbortSignal): Promise<Preferences> {
  const headers = new Headers()
  if (method === 'PATCH') {
    headers.set('Content-Type', 'application/json')
    const csrf = document.cookie.split('; ').find((cookie) => cookie.startsWith('capdub_csrf='))?.slice('capdub_csrf='.length)
    if (csrf) headers.set('X-CSRF-Token', csrf)
  }
  const response = await fetch('/api/v1/preferences', {
    method, credentials: 'include', headers, signal,
    ...(method === 'PATCH' ? { body: JSON.stringify({ tour: { version: TOUR_VERSION, completed: true } }) } : {}),
  })
  if (!response.ok) throw new Error('PREFERENCES_REQUEST_FAILED')
  return response.json() as Promise<Preferences>
}

export type WelcomeTourProviderProps = {
  userId: string
  children: ReactNode
  locale?: TourLocale
  onLocaleChange?: (locale: TourLocale) => void | Promise<void>
}

export function WelcomeTourProvider({ userId, children, locale, onLocaleChange }: WelcomeTourProviderProps) {
  const { t, i18n } = useTranslation('tour')
  const [openedFor, setOpenedFor] = useState<string | null>(null)
  const [step, setStep] = useState(0)
  const [autoPending, setAutoPending] = useState(false)
  const [loadingError, setLoadingError] = useState(false)
  const [saveError, setSaveError] = useState(false)
  const [languageError, setLanguageError] = useState(false)
  const [saving, setSaving] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const generation = useRef(0)
  const savingRef = useRef(false)
  const hasOpened = useRef(false)
  const returnFocus = useRef<HTMLElement | null>(null)
  const activeUser = useRef(userId)
  activeUser.current = userId
  const isOpen = openedFor === userId
  useEffect(() => {
    if (!isOpen && returnFocus.current?.isConnected) returnFocus.current.focus({ preventScroll: true })
  }, [isOpen])

  const open = useCallback(() => {
    hasOpened.current = true
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setStep(0)
    setLoadingError(false)
    setSaveError(false)
    setLanguageError(false)
    setOpenedFor(userId)
    setAutoPending(false)
  }, [userId])

  useEffect(() => {
    const current = ++generation.current
    const controller = new AbortController()
    setOpenedFor(null)
    setStep(0)
    setAutoPending(false)
    setLoadingError(false)
    setSaveError(false)
    setSaving(false)
    savingRef.current = false
    hasOpened.current = false
    void preferences('GET', controller.signal).then((value) => {
      if (current === generation.current && !hasOpened.current) setAutoPending(value.tourVersion < TOUR_VERSION || value.tourCompletedAt === null)
    }).catch(() => {
      if (!controller.signal.aborted && current === generation.current && !hasOpened.current) setLoadingError(true)
    })
    return () => { controller.abort(); generation.current++ }
  }, [userId, loadAttempt])

  useEffect(() => {
    if (!autoPending || isOpen) return
    const check = () => {
      // First-visit tours start only on a mounted dashboard. Other routes remain untouched.
      if (document.querySelector('[data-tour="create"], [data-tour="projects"]')) open()
    }
    const observer = new MutationObserver(check)
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-tour'] })
    check()
    return () => observer.disconnect()
  }, [autoPending, isOpen, open])

  const complete = useCallback(async () => {
    if (savingRef.current) return
    const current = generation.current
    const owner = userId
    savingRef.current = true
    setSaving(true)
    setSaveError(false)
    try {
      await preferences('PATCH')
      if (current !== generation.current || activeUser.current !== owner) return
      setOpenedFor(null)
      setAutoPending(false)
    } catch {
      if (current === generation.current && activeUser.current === owner) setSaveError(true)
    } finally {
      if (current === generation.current && activeUser.current === owner) {
        savingRef.current = false
        setSaving(false)
      }
    }
  }, [userId])

  const changeLocale = async (next: TourLocale) => {
    setLanguageError(false)
    try {
      if (onLocaleChange) await onLocaleChange(next)
      else {
        await i18n.changeLanguage(next)
        localStorage.setItem('capdub_locale', next)
      }
    } catch { setLanguageError(true) }
  }

  return <TourContext.Provider value={{ replay: open, isOpen }}>
    {children}
    {loadingError && <div className="tour-load-error" role="alert">
      <span>{t('loadError')}</span>
      <button className="project-secondary" type="button" onClick={() => setLoadAttempt((value) => value + 1)}>{t('retry')}</button>
    </div>}
    {isOpen && <TourOverlay
      step={step} saving={saving} saveError={saveError} languageError={languageError}
      locale={locale ?? (i18n.resolvedLanguage?.startsWith('en') ? 'en' : 'my')}
      onLocaleChange={changeLocale}
      onBack={() => { setSaveError(false); setStep((value) => Math.max(0, value - 1)) }}
      onNext={() => { setSaveError(false); setStep((value) => Math.min(tourSteps.length - 1, value + 1)) }}
      onComplete={() => void complete()}
    />}
  </TourContext.Provider>
}

export function useWelcomeTour(): TourContextValue {
  const value = useContext(TourContext)
  if (!value) throw new Error('useWelcomeTour requires WelcomeTourProvider')
  return value
}
