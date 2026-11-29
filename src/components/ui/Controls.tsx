import { useEffect, useRef, type ButtonHTMLAttributes, type InputHTMLAttributes, type SelectHTMLAttributes, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

export function Button({ variant = 'primary', className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'quiet' }) {
  return <button {...props} className={`ui-button ui-button-${variant} ${className}`} />
}
export function Input({ className = '', ...props }: InputHTMLAttributes<HTMLInputElement>) { return <input {...props} className={`ui-input ${className}`} /> }
export function Select({ className = '', ...props }: SelectHTMLAttributes<HTMLSelectElement>) { return <select {...props} className={`ui-input ${className}`} /> }
export function Field({ label, children }: { label: string; children: ReactNode }) { return <label className="ui-field"><span>{label}</span>{children}</label> }
export function StatusBadge({ children }: { children: ReactNode }) { return <span className="ui-status">{children}</span> }
export function Toast({ children }: { children: ReactNode }) { return <div className="ui-toast" role="status" aria-live="polite">{children}</div> }
export function Skeleton({ label }: { label: string }) { return <div role="status" aria-label={label} className="ui-skeleton"><span /><span /><span /><span className="sr-only">{label}</span></div> }
export function EmptyState({ title, children }: { title: string; children?: ReactNode }) { return <section className="ui-empty"><h2>{title}</h2>{children}</section> }
export function ErrorState({ title, onRetry, retryLabel }: { title: string; onRetry: () => void; retryLabel: string }) { return <section className="ui-empty" role="alert"><h2>{title}</h2><Button variant="secondary" onClick={onRetry}>{retryLabel}</Button></section> }
export function Tooltip({ label, children }: { label: string; children: ReactNode }) { return <span className="ui-tooltip-wrap">{children}<span className="ui-tooltip" role="tooltip">{label}</span></span> }
export function Dialog({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: ReactNode }) {
  const { t } = useTranslation('common')
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = ref.current
    const previous = document.activeElement
    if (open && !element?.open) element?.showModal()
    if (!open && element?.open) element.close()
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus() }
  }, [open])
  return <dialog ref={ref} className="ui-dialog" aria-label={title} onCancel={(event) => { event.preventDefault(); onClose() }}><header><h2>{title}</h2><Button variant="quiet" aria-label={t('close')} onClick={onClose}>×</Button></header>{children}</dialog>
}
