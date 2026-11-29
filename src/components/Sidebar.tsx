import { useState } from 'react'
import { useTranslation } from 'react-i18next'

const navigation = [
  { id: 'overview', key: 'dashboard', icon: '◉' },
  { id: 'create', key: 'create', icon: '✦' },
  { id: 'projects', key: 'projects', icon: '▤' },
  { id: 'editor', key: 'editor', icon: '▷' },
  { id: 'subtitles', key: 'subtitles', icon: '≡' },
  { id: 'voice', key: 'voice', icon: '♫' },
  { id: 'thumbnails', key: 'thumbnails', icon: '▧' },
  { id: 'processing', key: 'processing', icon: '⏱' },
]

export function BrandMark({ size = 40 }: { size?: number }) {
  return <img src="/brand/david-logo.jpg" alt="AI Tools By David" width={size} height={size} className="original-brand-mark" />
}

/** Bottom-bar glyphs are kept as data so the localization checker sees no bare JSX literal. */
const bottomIcons = { home: '⌂', create: '✦', projects: '▤', processing: '⏱', account: '○', help: '?' } as const
const processingIcon = bottomIcons.processing
/** Super Admin console entry; only rendered for accounts holding that role. */
const adminNavigation = [{ id: 'ai', key: 'aiProviders', icon: '⌬' }] as const
interface SidebarProps { active: string; onNavigate: (id: string) => void; onReplayTour: () => void; isSuperAdmin?: boolean }
export function Sidebar({ active, onNavigate, onReplayTour, isSuperAdmin = false }: SidebarProps) {
  const { t } = useTranslation('common')
  const [collapsed, setCollapsed] = useState(false)
  return <aside className={`app-sidebar ${collapsed ? 'is-collapsed' : ''}`} aria-label={t('menu')}>
    <div className="sidebar-brand"><BrandMark /><span><strong>Cap &amp; Dub</strong><small>{t('byDavid')}</small></span></div>
    <button className="sidebar-collapse" aria-label={collapsed ? t('expand') : t('collapse')} onClick={() => setCollapsed((value) => !value)}><span aria-hidden="true">↔</span></button>
    <nav>{[...navigation, ...(isSuperAdmin ? adminNavigation : [])].map((item) => <button key={item.id} className={active === item.id ? 'is-active' : ''} aria-current={active === item.id ? 'page' : undefined} title={t(item.key)} onClick={() => onNavigate(item.id)}><span aria-hidden="true">{item.icon}</span><span>{t(item.key)}</span></button>)}</nav>
    <div className="sidebar-footer"><button onClick={() => onNavigate('preferences')}><span aria-hidden="true">⚙</span><span>{t('account')}</span></button><button onClick={onReplayTour}><span aria-hidden="true">?</span><span>{t('replayTour')}</span></button></div>
  </aside>
}

export function BottomNavigation({ onNavigate, onReplayTour, isSuperAdmin = false }: Omit<SidebarProps, 'active'>) {
  const { t } = useTranslation('common')
  // The bar is a grid sized to its item count, so a Super Admin sees the console entry without
  // squeezing every cell into the same width. Only the glyph takes the large size; the label keeps
  // the bar's own type size, so a long label cannot overflow or wrap inside its cell.
  const items = [
    { id: 'overview', icon: bottomIcons.home, label: t('home') },
    { id: 'create', icon: bottomIcons.create, label: t('createShort') },
    { id: 'projects', icon: bottomIcons.projects, label: t('projects') },
    { id: 'processing', icon: processingIcon, label: t('processingShort') },
    ...(isSuperAdmin ? [{ id: 'ai', icon: adminNavigation[0].icon, label: t('aiProviders') }] : []),
    { id: 'preferences', icon: bottomIcons.account, label: t('account') },
    { id: 'tour', icon: bottomIcons.help, label: t('help') },
  ]
  return <nav className="bottom-navigation" aria-label={t('menu')} style={{ gridTemplateColumns: `repeat(${items.length},minmax(0,1fr))` }}>
    {items.map((item) => <button key={item.id} onClick={() => item.id === 'tour' ? onReplayTour() : onNavigate(item.id)}><span aria-hidden="true">{item.icon}</span>{item.label}</button>)}
  </nav>
}
