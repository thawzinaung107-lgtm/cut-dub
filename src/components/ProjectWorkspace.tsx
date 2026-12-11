import '../lib/workspaceLocale'
import { useEffect, useRef, useState } from 'react'
import { useProjectDraft } from '../lib/useProjectDraft'
import { projectsApi } from '../lib/projects'
import { useTranslation } from 'react-i18next'
import './Workspace.css'
import Wizard from './Wizard'
import Editor from './Editor'
import RenderWorkspace from './RenderWorkspace'

interface Props { userId: string; projectId: string; onExit: () => void; onGuard: (guard: (() => boolean) | null) => void; onOpenTranscript: () => void }
export default function ProjectWorkspace({ userId, projectId, onExit, onGuard, onOpenTranscript }: Props) {
  const { t, i18n } = useTranslation('workspace')
  const draft = useProjectDraft(userId, projectId)
  const guardRef = useRef(draft.isDirty)
  const [renderDirty, setRenderDirty] = useState(false)
  const renderDirtyRef = useRef(false)
  renderDirtyRef.current = renderDirty
  guardRef.current = draft.isDirty
  const [history, setHistory] = useState<Array<{ revision: number; createdAt: string }> | null>(null)
  const [historyError, setHistoryError] = useState(false)
  const [actionError, setActionError] = useState('')
  const historyRef = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = historyRef.current
    if (!history || !dialog) return
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    dialog.showModal()
    return () => { dialog.close(); previous?.focus() }
  }, [history])
  useEffect(() => { onGuard(() => !(guardRef.current() || renderDirtyRef.current) || window.confirm(t('leave'))); return () => onGuard(null) }, [onGuard, t])
  // Re-opening the same project within a few minutes shouldn't spam the server with
  // lock-and-log writes; only a genuinely fresh visit records the "opened" activity.
  const openedAt = useRef(0)
  useEffect(() => {
    if (Date.now() - openedAt.current < 5 * 60 * 1000) return
    openedAt.current = Date.now()
    void projectsApi.opened(projectId).catch(() => undefined)
  }, [projectId])
  if (draft.error) return <div className="p-6"><p role="alert">{t('failed')}</p><button className="project-secondary" onClick={() => void draft.load()}>{t('retry')}</button><button className="project-secondary" onClick={onExit}>{t('projects')}</button></div>
  if (!draft.detail) return <p className="p-6" role="status">{t('loading')}</p>
  const detail = draft.detail
  async function saveExit() { if (renderDirty && !window.confirm(t('leave'))) return; if (await draft.flush()) onExit() }
  async function showHistory() { try { setHistory((await projectsApi.revisions(projectId)).revisions); setHistoryError(false) } catch { setHistoryError(true) } }
  async function resolve(keepLocal: boolean) { try { await draft.resolveConflict(keepLocal); setActionError('') } catch { setActionError('conflictFailed') } }
  return <div className="workspace-root flex h-full min-h-0 flex-col">
    <header className="workspace-status-toolbar text-xs">
      <button className="project-secondary" onClick={() => { if (!(draft.isDirty() || renderDirty) || window.confirm(t('leave'))) onExit() }}>{t('projects')}</button>
      <span role="status" data-testid="save-status">{draft.status === 'saved' ? t('saved') : draft.status === 'saving' ? t('saving') : draft.status === 'unsaved' ? t('unsaved') : draft.status === 'failed' ? t('failedSave') : t('conflict')}</span>
      {draft.status === 'failed' && <button className="project-secondary" onClick={() => void draft.save()}>{t('retry')}</button>}
      <span className="ml-auto">{t('revision')} {detail.project.revision}</span><button className="project-secondary" onClick={() => void showHistory()}>{t('revisions')}</button><button className="project-primary" onClick={() => void saveExit()}>{t('saveExit')}</button>
    </header>
    {draft.storageError && <p role="alert" className="workspace-error p-3 text-xs">{t('storageFailure')}</p>}
    {(actionError || historyError) && <p role="alert" className="workspace-error p-3 text-xs">{t(actionError || 'historyFailed')}</p>}
    {draft.recovery && <section role="alert" className="workspace-notice flex flex-wrap items-center gap-3 p-3 text-xs"><p>{t('recovery')}</p><button className="project-secondary" onClick={() => draft.recover(true)}>{t('recover')}</button><button className="project-secondary" onClick={() => draft.recover(false)}>{t('discard')}</button></section>}
    {draft.status === 'conflict' && <section role="alert" className="workspace-warning flex flex-wrap gap-3 p-3 text-xs"><p>{t('conflict')}</p><button className="project-secondary" onClick={() => void resolve(false)}>{t('loadServer')}</button><button className="project-secondary" onClick={() => void resolve(true)}>{t('keepLocal')}</button></section>}
    <dialog ref={historyRef} aria-labelledby="workspace-history-title" className="workspace-history" onCancel={() => setHistory(null)}><div className="flex items-center justify-between gap-3"><h2 id="workspace-history-title">{t('revisions')}</h2><button className="project-secondary" onClick={() => setHistory(null)}>{t('close')}</button></div>{actionError === 'restoreFailed' && <p role="alert">{t(actionError)}</p>}{history?.map((entry) => <div className="workspace-history-row" key={entry.revision}><span>{t('revision')} {entry.revision}</span><time dateTime={entry.createdAt}>{new Intl.DateTimeFormat(i18n.resolvedLanguage || i18n.language, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(entry.createdAt))}</time><button disabled={entry.revision === detail.project.revision} className="project-secondary" onClick={() => void draft.restoreRevision(entry.revision).then(() => setHistory(null)).catch(() => setActionError('restoreFailed'))}>{t('restore')}</button></div>)}</dialog>
    <div className="min-h-0 flex-1 overflow-auto">{detail.state.screen === 'editor' ? <Editor detail={detail} update={draft.update} scopeKey={`${userId}:${projectId}`} /> : <Wizard detail={detail} update={draft.update} scopeKey={`${userId}:${projectId}`} onOpenTranscript={onOpenTranscript} onFinish={() => draft.update((value) => ({ ...value, state: { ...value.state, screen: 'editor' } }))} />}<div id="video-export"><RenderWorkspace key={`${userId}:${projectId}`} projectId={projectId} scopeKey={`${userId}:${projectId}`} onDirty={setRenderDirty} /></div></div>
  </div>
}
