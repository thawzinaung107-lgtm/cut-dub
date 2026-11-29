import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { TourControls } from './TourControls'
import type { SpotlightRect } from './TourSpotlight'
import { tourSteps, type TourLocale } from './model'

export type TourPopoverProps = {
  step: number
  rect: SpotlightRect | null
  viewport: { width: number; height: number }
  saving: boolean
  saveError: boolean
  languageError: boolean
  locale: TourLocale
  onLocaleChange: (locale: TourLocale) => void | Promise<void>
  onBack: () => void
  onNext: () => void
  onComplete: () => void
}

export function TourPopover({ step, rect, viewport, saving, saveError, languageError, locale, onLocaleChange, onBack, onNext, onComplete }: TourPopoverProps) {
  const { t } = useTranslation('tour')
  const ref = useRef<HTMLElement>(null)
  const [height, setHeight] = useState(320)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const observer = new ResizeObserver(() => setHeight(element.getBoundingClientRect().height))
    observer.observe(element)
    setHeight(element.getBoundingClientRect().height)
    return () => observer.disconnect()
  }, [])
  const width = Math.min(400, viewport.width - 32)
  let left = (viewport.width - width) / 2
  let top = Math.max(16, (viewport.height - height) / 2)
  if (rect) {
    left = Math.max(16, Math.min(rect.left, viewport.width - width - 16))
    top = rect.top + rect.height + 20
    if (top + height > viewport.height - 16) top = rect.top - height - 20
    if (top < 16) top = Math.max(16, viewport.height - height - 16)
  }
  return <section ref={ref} className="tour-popover" style={viewport.width > 640 ? { width, left, top } : undefined} aria-busy={saving}>
    <div className="tour-heading-row">
      <span className="tour-eyebrow">{t('welcome')}</span>
      <div className="tour-language" role="group" aria-label={t('language')}>
        <button type="button" aria-pressed={locale === 'en'} onClick={() => void onLocaleChange('en')}>EN</button>
        <button type="button" aria-pressed={locale === 'my'} onClick={() => void onLocaleChange('my')} lang="my">MM</button>
      </div>
    </div>
    <p className="tour-progress" aria-live="polite">{t('progress', { current: step + 1, total: tourSteps.length })}</p>
    <h2 id="welcome-tour-title">{t(`steps.${tourSteps[step]}.title`)}</h2>
    <p id="welcome-tour-description">{t(`steps.${tourSteps[step]}.description`)}</p>
    {!rect && <p className="tour-target-note">{t('targetUnavailable')}</p>}
    {languageError && <p className="tour-error" role="alert">{t('languageError')}</p>}
    {saveError && <div className="tour-error" role="alert">
      <p>{t('saveError')}</p>
      <button type="button" className="project-secondary" onClick={onComplete} disabled={saving}>{t('retry')}</button>
    </div>}
    <TourControls step={step} count={tourSteps.length} saving={saving} onBack={onBack} onNext={onNext} onComplete={onComplete} />
  </section>
}
