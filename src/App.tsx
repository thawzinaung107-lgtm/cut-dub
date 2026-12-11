import './lib/tourLocale'
import './components/AppTheme.css'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Sidebar, BottomNavigation } from './components/Sidebar'
import type { AuthPage } from './components/auth/AuthScreens'
import LanguageSwitch from './components/LanguageSwitch'
import { Button, Skeleton, Toast } from './components/ui/Controls'
import { WelcomeTourProvider, useWelcomeTour } from './components/tour'
import { authApi, type AuthUser } from './lib/auth'
import i18n, { type Locale } from './lib/i18n'
import { saveLocale } from './lib/preferences'
import type { ProjectType } from '../shared/projects'

const Home = lazy(() => import('./components/Home'))
const Dashboard = lazy(() => import('./components/Dashboard'))
const AuthScreens = lazy(() => import('./components/auth/AuthScreens'))
const ProjectWorkspace = lazy(() => import('./components/ProjectWorkspace'))
const TranscriptWorkspace = lazy(() => import('./components/TranscriptWorkspace'))
const ProcessingWorkspace = lazy(() => import('./components/ProcessingWorkspace'))
const AiProviderAdmin = lazy(() => import('./components/admin/AiProviderAdmin'))

function authPageFromPath(pathname: string): AuthPage {
  if (pathname === '/create-account') return 'register'
  if (pathname === '/verify-email') return 'verify-email'
  if (pathname === '/forgot-password') return 'forgot-password'
  if (pathname === '/reset-password') return 'reset-password'
  if (pathname === '/account') return 'profile'
  return 'sign-in'
}

export default function App() {
  const { t } = useTranslation('common')
  const [checked, setChecked] = useState(false)
  const [user, setUser] = useState<AuthUser | null>(null)
  const [path, setPath] = useState(window.location.pathname)
  const [locale, setLocale] = useState<Locale>(i18n.language === 'en' ? 'en' : 'my')
  const [preferenceFailed, setPreferenceFailed] = useState(false)
  const preferenceQueue = useRef(Promise.resolve())
  const authGeneration = useRef(0)

  const applyLocale = useCallback((next: Locale) => {
    setLocale(next)
    void i18n.changeLanguage(next)
    document.documentElement.lang = next
    try { localStorage.setItem('capdub_locale', next) } catch { /* Signed-in server preference still persists. */ }
  }, [])
  useEffect(() => {
    let active = true
    const generation = authGeneration.current
    authApi.current().then((result) => { if (active && generation === authGeneration.current) { setUser(result.user); applyLocale(result.user.locale) } }).catch(() => undefined).finally(() => { if (active) setChecked(true) })
    return () => { active = false }
  }, [applyLocale])
  useEffect(() => { document.documentElement.lang = locale }, [locale])

  function changeLocale(next: Locale) {
    applyLocale(next)
    if (!user) return
    const generation = authGeneration.current
    preferenceQueue.current = preferenceQueue.current.catch(() => undefined).then(() => saveLocale(next)).then(() => {
      if (generation === authGeneration.current) { setPreferenceFailed(false); setUser((current) => current ? { ...current, locale: next } : null) }
    }).catch(() => { if (generation === authGeneration.current) setPreferenceFailed(true) })
  }
  function rawNavigate(next: string) { window.history.pushState({}, '', next); setPath(next) }
  useEffect(() => { if (user) return; const pop = () => setPath(window.location.pathname); window.addEventListener('popstate', pop); return () => window.removeEventListener('popstate', pop) }, [user])
  function authenticated(next: AuthUser) { authGeneration.current += 1; setUser(next); applyLocale(next.locale) }
  function signedOut() { authGeneration.current += 1; setUser(null); setPreferenceFailed(false) }
  const fallback = <Skeleton label={t('loading')} />

  if (!user) {
    const publicRoute = path === '/' || path === '/home'
    return <Suspense fallback={fallback}>{publicRoute ? <Home locale={locale} onLocaleChange={changeLocale} onSignIn={() => rawNavigate('/sign-in')} onGetStarted={() => rawNavigate('/create-account')} /> : !checked ? fallback : <AuthScreens page={authPageFromPath(path)} locale={locale} onLocaleChange={changeLocale} user={null} token={new URLSearchParams(window.location.search).get('token') ?? ''} onPageChange={(page) => { const paths: Record<AuthPage, string> = { 'sign-in': '/sign-in', register: '/create-account', 'verify-email': '/verify-email', 'forgot-password': '/forgot-password', 'reset-password': '/reset-password', profile: '/account' }; rawNavigate(paths[page]) }} onAuthenticated={authenticated} onSignOut={() => undefined} onHome={() => rawNavigate('/home')} />}</Suspense>
  }
  return <WelcomeTourProvider key={user.id} userId={user.id} locale={locale} onLocaleChange={changeLocale}><AuthenticatedShell user={user} path={path} setPath={setPath} locale={locale} changeLocale={changeLocale} onAuthenticated={(next) => { setUser(next) }} onSignedOut={signedOut} preferenceFailed={preferenceFailed} /></WelcomeTourProvider>
}

interface ShellProps { user: AuthUser; path: string; setPath: (path: string) => void; locale: Locale; changeLocale: (locale: Locale) => void; onAuthenticated: (user: AuthUser) => void; onSignedOut: () => void; preferenceFailed: boolean }
function AuthenticatedShell({ user, path, setPath, locale, changeLocale, onAuthenticated, onSignedOut, preferenceFailed }: ShellProps) {
  const { t } = useTranslation('common')
  const tour = useWelcomeTour()
  const [creating, setCreating] = useState(false)
  const [createFailed, setCreateFailed] = useState(false)
  const [toast, setToast] = useState('')
  const pendingCreate = useRef<{ type: ProjectType; key: string; title: string } | null>(null)
  const createLock = useRef(false)
  const guard = useRef<(() => boolean) | null>(null)
  const redirected = useRef(false)
  const setGuard = useCallback((next: (() => boolean) | null) => { guard.current = next }, [])
  const projectId = /^\/projects\/([0-9a-f-]{36})$/.exec(path)?.[1]
  const transcriptProjectId = /^\/projects\/([0-9a-f-]{36})\/transcript$/.exec(path)?.[1]
  const processingView = path === '/processing'
  const aiAdminView = path === '/admin/ai' && user.roles.includes('super_admin')
  const activeNav = projectId || transcriptProjectId ? 'create' : processingView ? 'processing' : aiAdminView ? 'ai' : 'overview'
  function navigate(next: string, guarded = true) { if (guarded && guard.current && !guard.current()) return; window.history.pushState({}, '', next); setPath(next) }
  useEffect(() => { const pop = () => { if (guard.current && !guard.current()) { window.history.pushState({}, '', path); return } setPath(window.location.pathname) }; window.addEventListener('popstate', pop); return () => window.removeEventListener('popstate', pop) }, [path, setPath])
  useEffect(() => {
    if (redirected.current || !['/sign-in', '/create-account', '/verify-email', '/reset-password', '/forgot-password'].includes(path)) return
    redirected.current = true
    let saved: string | null = null
    try { saved = sessionStorage.getItem(`capdub:return:${user.id}`); sessionStorage.removeItem(`capdub:return:${user.id}`) } catch { /* Navigation can fall back to the dashboard. */ }
    navigate(saved && /^\/projects\/[0-9a-f-]{36}(?:\/transcript)?$/.test(saved) ? saved : '/', false)
  }, [])
  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(''), 4000); return () => clearTimeout(timer) }, [toast])
  async function createProject(type: ProjectType) {
    if (createLock.current || guard.current && !guard.current()) return
    createLock.current = true; setCreating(true); setCreateFailed(false)
    // A pending operation is only reused for the same type, so a failed create can never leak its
    // stale type into a different nav item; the retry button re-requests the stored type explicitly.
    const operation = pendingCreate.current?.type === type ? pendingCreate.current : { type, key: crypto.randomUUID(), title: t('untitled') }
    pendingCreate.current = operation
    try {
      const { projectsApi } = await import('./lib/projects')
      const detail = await projectsApi.create({ title: operation.title, type: operation.type }, operation.key)
      pendingCreate.current = null; navigate(`/projects/${detail.project.id}`, false)
    } catch { setCreateFailed(true) } finally { createLock.current = false; setCreating(false) }
  }
  function handleNav(id: string) {
    const types: Partial<Record<string, ProjectType>> = { create: 'movie_recap', editor: 'video_editor', subtitles: 'subtitles', voice: 'voice_dubbing', thumbnails: 'thumbnail' }
    const type = types[id]
    if (type) void createProject(type)
    else if (id === 'overview' || id === 'projects') navigate('/')
    else if (id === 'processing') navigate('/processing')
    else if (id === 'ai') navigate('/admin/ai')
    else if (id === 'preferences') navigate('/account')
    else setToast('unavailable')
  }
  async function signOut() {
    if (guard.current && !guard.current()) return
    try { await authApi.logout(); if (projectId || transcriptProjectId) sessionStorage.setItem(`capdub:return:${user.id}`, path); onSignedOut(); navigate('/sign-in', false) } catch { setToast('error') }
  }
  const fallback = <Skeleton label={t('loading')} />
  if (path === '/account') return <Suspense fallback={fallback}><AuthScreens page="profile" locale={locale} onLocaleChange={changeLocale} user={user} onPageChange={() => navigate('/')} onAuthenticated={(next) => { onAuthenticated(next); navigate('/', false) }} onSignOut={() => void signOut()} onReplayTour={tour.replay} onHome={() => navigate('/')} /></Suspense>
  return <div className="capdub-shell"><a className="skip-link" href="#main-content">{t('skipContent')}</a><Sidebar isSuperAdmin={user.roles.includes('super_admin')} active={activeNav} onNavigate={handleNav} onReplayTour={tour.replay} /><main id="main-content" className="app-main" tabIndex={-1}>
    <header className="app-topbar"><span className="topbar-title">{t('welcome')}</span><LanguageSwitch locale={locale} onChange={changeLocale} /><Button variant="quiet" onClick={tour.replay}>{t('help')}</Button><Button variant="quiet" onClick={() => navigate('/account')}>{t('account')}</Button><Button variant="quiet" onClick={() => void signOut()}>{t('signOut')}</Button></header>
    {preferenceFailed && <div role="alert" className="ui-notice ui-notice-error">{t('preferencesFailed')}<Button variant="secondary" onClick={() => changeLocale(locale)}>{t('retry')}</Button></div>}
    {creating && <p role="status" className="ui-notice">{t('pendingCreate')}</p>}
    {createFailed && <div role="alert" className="ui-notice ui-notice-error">{t('createFailed')}<Button variant="secondary" onClick={() => void createProject(pendingCreate.current?.type ?? 'movie_recap')}>{t('retryCreate')}</Button></div>}
    {transcriptProjectId ? <TranscriptWorkspace key={`${user.id}:${transcriptProjectId}`} projectId={transcriptProjectId} onExit={() => navigate(`/projects/${transcriptProjectId}`, false)} /> : projectId ? <ProjectWorkspace key={`${user.id}:${projectId}`} userId={user.id} projectId={projectId} onExit={() => navigate('/', false)} onGuard={setGuard} onOpenTranscript={() => navigate(`/projects/${projectId}/transcript`)} /> : aiAdminView ? <AiProviderAdmin key={user.id} /> : processingView ? <ProcessingWorkspace key={user.id} onOpenProject={(id) => navigate(`/projects/${id}`)} /> : <Dashboard key={user.id} onCreate={(type) => void createProject(type)} onOpenProject={(id) => navigate(`/projects/${id}`)} locale={locale} />}
  </main><BottomNavigation active={activeNav} isSuperAdmin={user.roles.includes('super_admin')} onNavigate={handleNav} onReplayTour={tour.replay} />{toast && <Toast>{t(toast)}</Toast>}</div>
}
