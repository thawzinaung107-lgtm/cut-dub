import { useTranslation } from 'react-i18next'
import type { Locale } from '../lib/i18n'
import LanguageSwitch from './LanguageSwitch'
import { Button, StatusBadge } from './ui/Controls'

interface Props { locale: Locale; onLocaleChange: (locale: Locale) => void; onSignIn: () => void; onGetStarted: () => void }
export default function Home({ locale, onLocaleChange, onSignIn, onGetStarted }: Props) {
  const { t } = useTranslation('home')
  const { t: common } = useTranslation('common')
  return <div className="public-home">
    <header className="home-nav"><a href="/" className="brand-lockup"><img src="/brand/david-logo.jpg" alt="AI Tools By David" width="52" height="52" /><span><strong>Cap &amp; Dub</strong><small>{common('byDavid')}</small></span></a><nav aria-label={common('menu')}><a href="#features">{t('featuresNav')}</a><LanguageSwitch locale={locale} onChange={onLocaleChange} /><Button variant="quiet" onClick={onSignIn}>{common('signIn')}</Button><Button onClick={onGetStarted}>{t('start')}</Button></nav></header>
    <main id="main-content" className="home-main">
      <section className="home-hero"><div className="home-copy"><p className="eyebrow">{t('eyebrow')}</p><h1>{t('title')}</h1><p className="home-description">{t('description')}</p><div className="home-actions"><Button onClick={onGetStarted}>{t('start')} <span aria-hidden="true">↗</span></Button><a className="ui-button ui-button-secondary" href="#product-preview">{t('preview')}</a></div><p className="home-privacy">{t('privacy')}</p></div>
      <section id="product-preview" className="home-product" aria-label={t('previewLabel')}><div className="preview-chrome"><span aria-hidden="true">● ● ●</span><span>Cap &amp; Dub</span></div><div className="preview-grid"><aside aria-hidden="true"><span>✦</span><span>▤</span><span>▷</span></aside><div className="preview-document"><p className="eyebrow">{t('step')}</p><h2>{t('draft')}</h2><p className="preview-meta">{t('draftType')}</p><ol>{[t('previewSource'),t('script'),t('previewVoice'),t('previewStyle'),t('previewReview')].map((label,index) => <li key={label}><b>{index + 1}</b><span>{label}</span></li>)}</ol><div className="preview-script"><h3>{t('script')}</h3><p>{t('sample')}</p><div aria-hidden="true" className="preview-lines"><span /><span /><span /></div></div><StatusBadge>{t('status')}</StatusBadge></div></div><p className="preview-note">{t('previewNote')}</p></section></section>
      <section id="features" className="home-features"><h2 className="sr-only">{t('features')}</h2>{(['recap','subtitles','voice'] as const).map((feature,index) => <article key={feature}><span className="feature-number">0{index + 1}</span><h2>{t(feature)}</h2><p>{t(`${feature}Body`)}</p></article>)}</section>
      <p className="home-availability">{t('honesty')}</p>
    </main><footer className="home-footer"><span>{t('footer')}</span><Button variant="quiet" onClick={onSignIn}>{common('signIn')}</Button></footer>
  </div>
}
