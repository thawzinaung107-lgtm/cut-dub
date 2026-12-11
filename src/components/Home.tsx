import { useTranslation } from 'react-i18next'
import { useState } from 'react'
import { ArrowUpRight, AudioLines, Captions, Clapperboard, FileText, FolderOpen, LockKeyhole, Menu, X } from 'lucide-react'
import type { Locale } from '../lib/i18n'
import LanguageSwitch from './LanguageSwitch'
import { Button, StatusBadge } from './ui/Controls'
import { BrandMark } from './Sidebar'
import './Home.css'

interface Props { locale: Locale; onLocaleChange: (locale: Locale) => void; onSignIn: () => void; onGetStarted: () => void }
export default function Home({ locale, onLocaleChange, onSignIn, onGetStarted }: Props) {
  const { t } = useTranslation('home')
  const { t: common } = useTranslation('common')
  const [menuOpen, setMenuOpen] = useState(false)
  const featureIcons = [Clapperboard, Captions, AudioLines]
  return <div className="public-home">
    <header className="home-nav"><a href="/" className="brand-lockup"><BrandMark /><span><strong>Cap &amp; Dub</strong></span></a><button type="button" className="home-menu-toggle" aria-label={common('menu')} aria-expanded={menuOpen} aria-controls="home-navigation" onClick={() => setMenuOpen((value) => !value)}>{menuOpen ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}</button><nav id="home-navigation" className={menuOpen ? 'is-open' : ''} aria-label={common('menu')}><a href="#features" onClick={() => setMenuOpen(false)}>{t('featuresNav')}</a><LanguageSwitch locale={locale} onChange={onLocaleChange} /><Button variant="quiet" onClick={onSignIn}>{common('signIn')}</Button><Button onClick={onGetStarted}>{t('start')}</Button></nav></header>
    <main id="main-content" className="home-main">
      <section className="home-hero">
        <div className="home-copy"><p className="eyebrow">{t('eyebrow')}</p><h1>{t('title')}<span>{t('titleAccent')}</span></h1><div className="home-actions"><Button onClick={onGetStarted}>{t('start')}<ArrowUpRight size={18} aria-hidden="true" /></Button><a className="ui-button ui-button-secondary" href="#product-preview">{t('preview')}</a></div></div>
        <div className="home-hero-art" aria-hidden="true"><span className="home-wordmark">Cap &amp; Dub</span><img src="/images/clipmaster-hero.webp" alt="" width="1440" height="1008" fetchPriority="high" /><span className="home-art-tag"><Clapperboard size={18} />{t('previewSource')}</span><span className="home-art-tag"><Captions size={18} />{t('previewStyle')}</span><span className="home-art-tag"><AudioLines size={18} />{t('previewVoice')}</span></div>
      </section>
      <section className="home-showcase"><div className="home-showcase-copy"><p className="eyebrow">{t('featuresNav')}</p><h2>{t('showcaseTitle')}</h2><p className="home-description">{t('description')}</p><Button onClick={onGetStarted}>{t('start')}<ArrowUpRight size={18} aria-hidden="true" /></Button><p className="home-privacy"><LockKeyhole size={14} aria-hidden="true" />{t('privacy')}</p></div>
      <section id="product-preview" className="home-product" aria-label={t('previewLabel')}>
        <div className="preview-chrome"><BrandMark size={24} /><span>Cap &amp; Dub</span></div>
        <div className="preview-grid">
          <aside aria-hidden="true"><FolderOpen size={18} /><FileText size={18} /><Clapperboard size={18} /></aside>
          <div className="preview-document">
            <p className="eyebrow">{t('step')}</p><h2>{t('draft')}</h2><p className="preview-meta">{t('draftType')}</p>
            <ol>{[t('previewSource'), t('script'), t('previewVoice'), t('previewStyle'), t('previewReview')].map((label, index) => <li key={label}><b>{index + 1}</b><span>{label}</span></li>)}</ol>
            <div className="preview-script"><h3>{t('script')}</h3><p>{t('sample')}</p></div>
            <StatusBadge>{t('status')}</StatusBadge>
          </div>
        </div>
        <p className="preview-note">{t('previewNote')}</p>
      </section></section>
      <section id="features" className="home-features"><h2 className="home-section-title">{t('features')}</h2>{(['recap','subtitles','voice'] as const).map((feature,index) => { const Icon = featureIcons[index]; return <article key={feature}><span className="feature-icon"><Icon size={28} strokeWidth={1.5} aria-hidden="true" /></span><span className="feature-number">0{index + 1}</span><h2>{t(feature)}</h2><p>{t(`${feature}Body`)}</p></article> })}</section>
      <p className="home-availability">{t('honesty')}</p>
    </main><footer className="home-footer"><span>{t('footer')}</span><Button variant="quiet" onClick={onSignIn}>{common('signIn')}</Button></footer>
  </div>
}
