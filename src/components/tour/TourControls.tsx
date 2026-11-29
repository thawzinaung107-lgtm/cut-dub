import { useTranslation } from 'react-i18next'

export function TourControls({ step, count, saving, onBack, onNext, onComplete }: {
  step: number
  count: number
  saving: boolean
  onBack: () => void
  onNext: () => void
  onComplete: () => void
}) {
  const { t } = useTranslation('tour')
  return <div className="tour-controls">
    <button type="button" className="tour-skip" onClick={onComplete} disabled={saving}>{t('skip')}</button>
    <div className="tour-controls-main">
      <button type="button" className="project-secondary" onClick={onBack} disabled={step === 0 || saving}>{t('back')}</button>
      {step === count - 1
        ? <button type="button" className="project-primary" onClick={onComplete} disabled={saving}>{t(saving ? 'saving' : 'finish')}</button>
        : <button type="button" className="project-primary" onClick={onNext} disabled={saving}>{t('next')}</button>}
    </div>
  </div>
}
