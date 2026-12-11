import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AudioLines, Captions, CircleHelp, Clapperboard, Clock, FolderOpen, House, Image, LayoutDashboard, Plus, Settings, Shield, User, PanelLeftClose } from 'lucide-react'

const icons = { overview: House, create: Plus, projects: FolderOpen, editor: Clapperboard, subtitles: Captions, voice: AudioLines, thumbnails: Image, processing: Clock, ai: Shield, preferences: User, tour: CircleHelp } as const
function NavIcon({ id }: { id: string }) {
  const Icon = icons[id as keyof typeof icons] ?? LayoutDashboard
  return <Icon size={21} strokeWidth={1.6} aria-hidden="true" />
}

const navigation = [
  { id: 'overview', key: 'dashboard' },
  { id: 'create', key: 'create' },
  { id: 'projects', key: 'projects' },
  { id: 'editor', key: 'editor' },
  { id: 'subtitles', key: 'subtitles' },
  { id: 'voice', key: 'voice' },
  { id: 'thumbnails', key: 'thumbnails' },
  { id: 'processing', key: 'processing' },
]

export function BrandMark({ size = 40 }: { size?: number }) {
  return <span className="capdub-brand-mark" style={{ width: size, height: size }} aria-hidden="true"><Clapperboard size={size * 0.55} strokeWidth={1.7} /></span>
}

/** Super Admin console entry; only rendered for accounts holding that role. */
const adminNavigation = [{ id: 'ai', key: 'aiProviders' }] as const
interface SidebarProps { active: string; onNavigate: (id: string) => void; onReplayTour: () => void; isSuperAdmin?: boolean }
export function Sidebar({ active, onNavigate, onReplayTour, isSuperAdmin = false }: SidebarProps) {
  const { t } = useTranslation('common')
  const [collapsed, setCollapsed] = useState(false)
  return <aside className={`app-sidebar ${collapsed ? 'is-collapsed' : ''}`} aria-label={t('menu')}>
    <div className="sidebar-brand"><BrandMark /><span><strong>Cap &amp; Dub</strong><small>{t('byDavid')}</small></span></div>
    <button className="sidebar-collapse" title={collapsed ? t('expand') : t('collapse')} aria-label={collapsed ? t('expand') : t('collapse')} onClick={() => setCollapsed((value) => !value)}><PanelLeftClose size={20} aria-hidden="true" /></button>
    <nav>{[...navigation, ...(isSuperAdmin ? adminNavigation : [])].map((item) => <button key={item.id} className={active === item.id ? 'is-active' : ''} aria-current={active === item.id ? 'page' : undefined} title={t(item.key)} onClick={() => onNavigate(item.id)}><NavIcon id={item.id} /><span>{t(item.key)}</span></button>)}</nav>
    <div className="sidebar-footer"><button title={t('account')} onClick={() => onNavigate('preferences')}><Settings size={21} aria-hidden="true" /><span>{t('account')}</span></button><button title={t('replayTour')} onClick={onReplayTour}><CircleHelp size={21} aria-hidden="true" /><span>{t('replayTour')}</span></button></div>
  </aside>
}

export function BottomNavigation({ active, onNavigate, onReplayTour, isSuperAdmin = false }: SidebarProps) {
  const { t } = useTranslation('common')
  const items = [
    { id: 'overview', label: t('home') },
    { id: 'create', label: t('createShort') },
    { id: 'projects', label: t('projects') },
    { id: 'processing', label: t('processingShort') },
    ...(isSuperAdmin ? [{ id: 'ai', label: t('aiProviders') }] : []),
    { id: 'preferences', label: t('account') },
    { id: 'tour', label: t('help') },
  ]
  return <nav className="bottom-navigation" aria-label={t('menu')} style={{ gridTemplateColumns: `repeat(${items.length},minmax(0,1fr))` }}>
    {items.map((item) => <button key={item.id} data-nav={item.id} title={item.label} aria-label={item.label} aria-current={active === item.id ? 'page' : undefined} onClick={() => item.id === 'tour' ? onReplayTour() : onNavigate(item.id)}><NavIcon id={item.id} /><span className="bottom-nav-label">{item.label}</span></button>)}
  </nav>
}
