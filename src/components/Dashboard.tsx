import '../lib/projectLocale'
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { projectTypes, type Project, type ProjectType, type ProjectView } from '../../shared/projects'
import { useTranslation } from 'react-i18next'
import { ProjectApiError, projectsApi, type ProjectAction, type ProjectListOptions } from '../lib/projects'
import { apiErrorKey } from '../lib/apiError'
import './ProjectDashboard.css'
import { ArrowUpRight, CircleAlert, FolderOpen, LayoutGrid, List, MoreHorizontal, Plus, Trash2 } from 'lucide-react'
import './ClipmasterDashboard.css'

interface DashboardProps {
  onCreate: (type: ProjectType) => void
  onOpenProject: (id: string) => void
  locale: 'en' | 'my'
}

type DialogState = { kind: 'rename' | 'delete'; project: Project }
type Mutation = { project: Project; action: ProjectAction | 'rename'; title?: string }
const views: ProjectView[] = ['recent', 'all', 'archived', 'trash']
const pageSize = 12
const toolMarks: Record<ProjectType, ReactNode> = {
  movie_recap: <><path d="m9 5 11 7-11 7z" /><path d="M4 5v14" /></>,
  subtitles: <><rect x="3" y="5" width="18" height="14" rx="3" /><path d="M6 11h5m2 0h5M6 15h7m2 0h3" /></>,
  voice_dubbing: <><rect x="9" y="3" width="6" height="12" rx="3" /><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8" /></>,
  video_editor: <><path d="M4 6h16v12H4zM8 6v12m8-12v12M4 10h4m8 4h4" /></>,
  thumbnail: <><rect x="3" y="4" width="18" height="16" rx="3" /><circle cx="8" cy="9" r="1" /><path d="m4 17 5-5 4 4 3-4 5 5" /></>,
}

function ToolIcon({ type }: { type: ProjectType }) {
  return <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{toolMarks[type]}</svg>
}

export default function Dashboard({ onCreate, onOpenProject, locale }: DashboardProps) {
  const { t } = useTranslation('projects')
  const [query, setQuery] = useState<ProjectListOptions>({ view: 'recent', search: '', sort: 'updated', direction: 'desc', page: 1, pageSize })
  const [search, setSearch] = useState('')
  const [layout, setLayout] = useState<'grid' | 'list'>('grid')
  const [projects, setProjects] = useState<Project[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [actionError, setActionError] = useState<unknown>(null)
  const [announcement, setAnnouncement] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [busy, setBusy] = useState<string | null>(null)
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [title, setTitle] = useState('')
  const [titleError, setTitleError] = useState('')
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleRef = useRef<HTMLInputElement>(null)
  const busyRef = useRef(false)
  const retryMutation = useRef<Mutation | null>(null)
  const mutationKeys = useRef(new Map<string, string>())
  const returnFocus = useRef<HTMLElement | null>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery((current) => current.search === search.trim() ? current : { ...current, search: search.trim(), page: 1 }), 300)
    return () => window.clearTimeout(timer)
  }, [search])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setLoadError(null)
    projectsApi.list(query, controller.signal).then((result) => {
      if (controller.signal.aborted) return
      const lastPage = Math.max(1, Math.ceil(result.total / pageSize))
      if ((query.page ?? 1) > lastPage) { setQuery((current) => ({ ...current, page: lastPage })); return }
      setProjects(result.projects)
      setTotal(result.total)
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setLoadError(error)
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [query, refresh])

  useEffect(() => {
    if (dialog && dialogRef.current && !dialogRef.current.open) {
      dialogRef.current.showModal()
      if (dialog.kind === 'rename') { titleRef.current?.focus(); titleRef.current?.select() }
    }
  }, [dialog])

  useEffect(() => {
    function closeMenus(event: MouseEvent | globalThis.KeyboardEvent) {
      const escape = event instanceof globalThis.KeyboardEvent && event.key === 'Escape'
      if (event instanceof globalThis.KeyboardEvent && !escape) return
      document.querySelectorAll<HTMLDetailsElement>('.pd-project-actions[open]').forEach((menu) => {
        if (escape || (event.target instanceof Node && !menu.contains(event.target))) {
          menu.open = false
          if (escape) menu.querySelector('summary')?.focus()
        }
      })
    }
    document.addEventListener('click', closeMenus)
    document.addEventListener('keydown', closeMenus)
    return () => { document.removeEventListener('click', closeMenus); document.removeEventListener('keydown', closeMenus) }
  }, [])

  function errorMessage(error: unknown, fallback: string) {
    if (!(error instanceof ProjectApiError)) return fallback
    const key = apiErrorKey(error.code, '')
    return key ? t(key) : fallback
  }

  function changeQuery(patch: Partial<ProjectListOptions>) {
    setQuery((current) => ({ ...current, ...patch, page: 1 }))
    setActionError(null)
    setAnnouncement('')
  }

  function clearFilters() {
    setSearch('')
    changeQuery({ search: '', type: undefined, status: undefined })
  }

  function closeDialog() {
    if (busyRef.current) return
    dialogRef.current?.close()
    setDialog(null)
    setTitleError('')
    setActionError(null)
    const target = returnFocus.current
    if (target?.isConnected) target.focus()
    else headingRef.current?.focus()
  }

  function showDialog(kind: DialogState['kind'], project: Project, trigger: HTMLElement) {
    returnFocus.current = trigger
    setTitle(project.title)
    setTitleError('')
    setActionError(null)
    setDialog({ kind, project })
  }

  async function mutate(change: Mutation) {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(change.project.id)
    setActionError(null)
    setAnnouncement('')
    const identity = JSON.stringify([change.project.id, change.project.revision, change.action, change.title])
    const key = mutationKeys.current.get(identity) ?? crypto.randomUUID()
    mutationKeys.current.set(identity, key)
    retryMutation.current = change
    try {
      const { id, revision } = change.project
      switch (change.action) {
        case 'rename': await projectsApi.rename(id, revision, change.title!, key); break
        case 'duplicate': await projectsApi.duplicate(id, revision, undefined, key); break
        case 'archive': await projectsApi.archive(id, revision, key); break
        case 'unarchive': await projectsApi.unarchive(id, revision, key); break
        case 'delete': await projectsApi.remove(id, revision, key); break
        case 'restore': await projectsApi.restore(id, revision, key); break
      }
      mutationKeys.current.delete(identity)
      retryMutation.current = null
      setAnnouncement(({ rename: 'changed', duplicate: 'duplicated', archive: 'archived', unarchive: 'unarchived', delete: 'deleted', restore: 'restored' })[change.action])
      setRefresh((current) => current + 1)
      busyRef.current = false
      if (dialog) closeDialog()
    } catch (error) {
      setActionError(error)
    } finally {
      busyRef.current = false
      setBusy(null)
    }
  }

  function submitRename(event: FormEvent) {
    event.preventDefault()
    const trimmed = title.trim()
    if (!trimmed || trimmed.length > 160) {
      setTitleError(!trimmed ? 'titleRequired' : 'titleTooLong')
      titleRef.current?.focus()
      return
    }
    if (dialog) void mutate({ project: dialog.project, action: 'rename', title: trimmed })
  }

  function menuKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
    if (!buttons.length) return
    event.preventDefault()
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length
    buttons[next].focus()
  }

  function selectAction(event: ReactMouseEvent<HTMLButtonElement>, project: Project, action: ProjectAction | 'rename') {
    const menu = event.currentTarget.closest('details')
    const trigger = menu?.querySelector('summary') ?? event.currentTarget
    if (menu) menu.open = false
    if (action === 'rename' || action === 'delete') showDialog(action, project, trigger)
    else { trigger.focus(); void mutate({ project, action }) }
  }

  const activeView = query.view ?? 'recent'
  const filtered = Boolean(query.search || query.type || query.status)
  const pages = Math.max(1, Math.ceil(total / pageSize))
  const page = query.page ?? 1
  const emptyTitle = filtered ? t('projects:noMatchesTitle') : activeView === 'archived' ? t('projects:archiveEmptyTitle') : activeView === 'trash' ? t('projects:trashEmptyTitle') : t('projects:emptyTitle')
  const emptyDescription = filtered ? t('projects:noMatchesDescription') : activeView === 'archived' ? t('projects:archiveEmptyDescription') : activeView === 'trash' ? t('projects:trashEmptyDescription') : t('projects:emptyDescription')
  const dateFormatter = new Intl.DateTimeFormat(locale === 'my' ? 'my-MM' : 'en', { month: 'short', day: 'numeric', year: 'numeric' })

  return (
    <div className="pd-dashboard" lang={locale} data-layout={layout}>
      <header className="pd-header">
        <p className="pd-breadcrumb">{t('projects:workspace')}<span aria-hidden="true">/</span><span>{t('projects:overview')}</span></p>
        <div className="pd-heading"><div><h1>{t('projects:greeting')}</h1><p>{t('projects:subtitle')}</p></div></div>
      </header>

      <section className="pd-create-bar" aria-labelledby="pd-hero-title">
        <div className="pd-hero-copy"><p className="pd-eyebrow">{t('projects:eyebrow')}</p><h2 id="pd-hero-title">{t('projects:heroTitle')}</h2><p className="pd-hero-description">{t('projects:heroDescription')}</p>
          <div className="pd-hero-buttons"><button data-tour="create" className="pd-button pd-primary" onClick={() => onCreate('movie_recap')}><Plus size={18} aria-hidden="true" />{t('projects:create')}</button><button data-tour="editor" className="pd-button pd-secondary" onClick={() => onCreate('video_editor')}>{t('projects:openEditor')}<ArrowUpRight size={18} aria-hidden="true" /></button></div>
          <p data-tour="export" className="pd-export-note">{t('projects:exportTitle')} · {t('projects:exportBody')}</p>
        </div>
      </section>


      <section className="pd-tools" aria-labelledby="pd-tools-title">
        <div className="pd-section-heading">
          <h2 id="pd-tools-title">{t('projects:preparation')}</h2>
          <span>{t('projects:toolsHint')}</span>
        </div>
        <div className="pd-tool-grid">
          {projectTypes.filter((type) => type !== 'video_editor').map((type, index) => (
            <button className={`pd-tool pd-theme-${type}`} key={type} onClick={() => onCreate(type)}>
              <span className="pd-tool-top">
                <span className="pd-tool-icon"><ToolIcon type={type} /></span>
                <span className="pd-tool-number" aria-hidden="true">0{index + 1}</span>
              </span>
              <span className="pd-tool-title">{t(`projects:types.${type}`)}<ArrowUpRight size={16} aria-hidden="true" /></span>
              <span className="pd-tool-description">{t(`projects:typeDescriptions.${type}`)}</span>
            </button>
          ))}
        </div>
      </section>

      <section data-tour="projects" className="pd-library" aria-labelledby="pd-projects-title">
        <div className="pd-section-heading pd-library-heading"><h2 id="pd-projects-title" tabIndex={-1} ref={headingRef}>{t('projects:projects')}</h2><button className="pd-icon-button" aria-label={t('projects:refresh')} title={t('projects:refresh')} disabled={loading || Boolean(busy)} onClick={() => { setActionError(null); setRefresh((current) => current + 1) }}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5" /><path d="M6 7a7 7 0 0 1 12-1l2 6M4 12l2 6a7 7 0 0 0 12-1" /></svg></button></div>
        <div className="pd-library-toolbar">
          <div className="pd-layout-switch" role="group" aria-label={t('projects:layout')}>
            <button aria-label={t('projects:gridView')} title={t('projects:gridView')} aria-pressed={layout === 'grid'} onClick={() => setLayout('grid')}><LayoutGrid size={20} aria-hidden="true" /></button>
            <button aria-label={t('projects:listView')} title={t('projects:listView')} aria-pressed={layout === 'list'} onClick={() => setLayout('list')}><List size={20} aria-hidden="true" /></button>
          </div>
          <nav className="pd-views" aria-label={t('projects:projectLibrary')}>
            {views.map((view) => (
              <button
                key={view}
                aria-current={activeView === view ? 'page' : undefined}
                className={activeView === view ? 'pd-view-active' : ''}
                onClick={() => changeQuery({ view })}
              >{t(`projects:views.${view}`)}</button>
            ))}
          </nav>
          <div className="pd-search">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><circle cx="10" cy="10" r="6" /><path d="m15 15 5 5" /></svg>
            <input aria-label={t('projects:search')} placeholder={t('projects:searchPlaceholder')} type="search" value={search} onChange={(event) => setSearch(event.target.value)} />
          </div>
        </div>
        <div className="pd-filters">
          <label>
            <span className="pd-sr-only">{t('projects:typeFilter')}</span>
            <select value={query.type ?? ''} onChange={(event) => changeQuery({ type: event.target.value ? event.target.value as ProjectType : undefined })}>
              <option value="">{t('projects:allTypes')}</option>
              {projectTypes.map((type) => <option key={type} value={type}>{t(`projects:types.${type}`)}</option>)}
            </select>
          </label>
          <label>
            <span className="pd-sr-only">{t('projects:statusFilter')}</span>
            <select value={query.status ?? ''} onChange={(event) => changeQuery({ status: event.target.value ? event.target.value as ProjectListOptions['status'] : undefined })}>
              <option value="">{t('projects:allStatuses')}</option>
              {(['draft', 'in_progress', 'ready'] as const).map((status) => <option key={status} value={status}>{t(`projects:statuses.${status}`)}</option>)}
            </select>
          </label>
          <label className="pd-sort">
            <span className="pd-sr-only">{t('projects:sort')}</span>
            <select value={query.sort} onChange={(event) => changeQuery({ sort: event.target.value as ProjectListOptions['sort'], direction: event.target.value === 'title' ? 'asc' : 'desc' })}>
              {(['updated', 'created', 'title', 'opened'] as const).map((sort) => <option value={sort} key={sort}>{t(`projects:${sort}`)}</option>)}
            </select>
          </label>
          {filtered && <button className="pd-text-button" onClick={clearFilters}>{t('projects:resetFilters')}</button>}
        </div>
        <p className="pd-sr-only" role="status" aria-live="polite">{announcement && t(`projects:${announcement}`)}</p>
        {Boolean(actionError) && !dialog && (
          <div className="pd-error pd-action-error" role="alert">
            <p>{errorMessage(actionError, t('projects:mutationError'))}</p>
            <button className="pd-text-button" disabled={Boolean(busy)} onClick={() => {
              if (actionError instanceof ProjectApiError && [409, 404].includes(actionError.status)) {
                setActionError(null)
                setRefresh((current) => current + 1)
              } else if (retryMutation.current) void mutate(retryMutation.current)
            }}>
              {actionError instanceof ProjectApiError && [409, 404].includes(actionError.status) ? t('projects:refresh') : t('projects:retry')}
            </button>
          </div>
        )}
        <div className="pd-project-scroll" aria-busy={loading}>
          {loading ? (
            <div className="pd-loading" role="status"><span className="pd-spinner" aria-hidden="true" />{t('projects:loading')}</div>
          ) : loadError ? (
            <div className="pd-empty" role="alert">
              <span className="pd-empty-symbol"><CircleAlert size={24} aria-hidden="true" /></span>
              <h3>{t('projects:loadError')}</h3>
              <p>{errorMessage(loadError, t('projects:loadError'))}</p>
              <button className="pd-button pd-primary" onClick={() => setRefresh((current) => current + 1)}>{t('projects:retry')}</button>
            </div>
          ) : projects.length === 0 ? (
            <div className="pd-empty">
              <span className="pd-empty-symbol">{activeView === 'trash' ? <Trash2 size={24} aria-hidden="true" /> : <FolderOpen size={24} aria-hidden="true" />}</span>
              <h3>{emptyTitle}</h3>
              <p>{emptyDescription}</p>
              {filtered ? (
                <button className="pd-button pd-secondary" onClick={clearFilters}>{t('projects:resetFilters')}</button>
              ) : activeView !== 'trash' && activeView !== 'archived' && (
                <button className="pd-button pd-primary" onClick={() => onCreate('movie_recap')}>{t('projects:create')}</button>
              )}
            </div>
          ) : (
            <div className="pd-project-grid">
              {projects.map((project) => (
                <article className={`pd-project-card pd-theme-${project.type}`} key={project.id} aria-busy={busy === project.id}>
                  <button
                    className="pd-project-open"
                    disabled={Boolean(project.deletedAt) || Boolean(busy)}
                    onClick={() => onOpenProject(project.id)}
                    aria-label={`${t('projects:open')}: ${project.title}`}
                  >
                    <div className="pd-project-cover">
                      <div className="pd-cover-lines" aria-hidden="true" />
                      <span className="pd-cover-icon"><ToolIcon type={project.type} /></span>
                      <span className="pd-cover-type">{t(`projects:types.${project.type}`)}</span>
                      <span className="pd-cover-arrow"><ArrowUpRight size={18} aria-hidden="true" /></span>
                    </div>
                    <div className="pd-project-info">
                      <span className="pd-project-title" title={project.title}>{project.title}</span>
                      <span className="pd-project-date">{t('projects:updatedLabel')} <time dateTime={project.updatedAt}>{dateFormatter.format(new Date(project.updatedAt))}</time></span>
                    </div>
                  </button>
                  <div className="pd-project-footer">
                    <span className={`pd-status pd-status-${project.status}`}>
                      <span aria-hidden="true" />
                      {project.deletedAt ? t('projects:trashBadge') : project.archivedAt ? t('projects:archivedBadge') : t(`projects:statuses.${project.status}`)}
                    </span>
                    <details className="pd-project-actions" onToggle={(event) => {
                      if (!event.currentTarget.open) return
                      const current = event.currentTarget
                      document.querySelectorAll<HTMLDetailsElement>('.pd-project-actions[open]').forEach((menu) => { if (menu !== current) menu.open = false })
                    }}>
                      <summary
                        aria-label={`${t('projects:actions')}: ${project.title}`}
                        aria-disabled={Boolean(busy)}
                        onClick={(event) => { if (busy) event.preventDefault() }}
                        onKeyDown={(event) => {
                          if (event.key !== 'ArrowDown' || busy) return
                          event.preventDefault()
                          const menu = event.currentTarget.parentElement as HTMLDetailsElement
                          menu.open = true
                          menu.querySelector('button')?.focus()
                        }}
                      ><MoreHorizontal size={20} aria-hidden="true" /></summary>
                      <div className="pd-menu" onKeyDown={menuKeys}>
                        {(project.deletedAt ? ['restore'] as const : ['rename', 'duplicate', ...(project.archivedAt ? ['unarchive'] as const : ['archive'] as const), 'delete'] as const).map((action) => (
                          <button
                            className={action === 'delete' ? 'pd-menu-danger' : ''}
                            disabled={Boolean(busy)}
                            key={action}
                            onClick={(event) => selectAction(event, project, action)}
                          >{action === 'delete' ? t('projects:remove') : t(`projects:${action}`)}</button>
                        ))}
                      </div>
                    </details>
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>
        <footer className="pd-pagination">
          <span>{loading || loadError ? '—' : `${total.toLocaleString(locale === 'my' ? 'my-MM' : 'en')} ${t('projects:results')}`}</span>
          <div>
            <button className="pd-icon-button" aria-label={t('projects:previous')} disabled={loading || Boolean(loadError) || page <= 1} onClick={() => setQuery((current) => ({ ...current, page: page - 1 }))}><span aria-hidden="true">←</span></button>
            <span>{t('projects:page')} {page} {t('projects:of')} {pages}</span>
            <button className="pd-icon-button" aria-label={t('projects:next')} disabled={loading || Boolean(loadError) || page >= pages} onClick={() => setQuery((current) => ({ ...current, page: page + 1 }))}><span aria-hidden="true">→</span></button>
          </div>
        </footer>
      </section>

      {dialog && (
        <dialog
          ref={dialogRef}
          className="pd-dialog"
          aria-labelledby="pd-dialog-title"
          aria-describedby="pd-dialog-description"
          onCancel={(event) => { event.preventDefault(); closeDialog() }}
          onClick={(event) => {
            if (event.target !== event.currentTarget) return
            const rect = event.currentTarget.getBoundingClientRect()
            if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeDialog()
          }}
        >
          <form onSubmit={dialog.kind === 'rename' ? submitRename : (event) => {
            event.preventDefault()
            void mutate({ project: dialog.project, action: 'delete' })
          }} noValidate>
            <div className="pd-dialog-heading">
              <h2 id="pd-dialog-title">{dialog.kind === 'rename' ? t('projects:renameTitle') : t('projects:deleteTitle')}</h2>
              <button className="pd-icon-button" type="button" aria-label={t('projects:close')} disabled={Boolean(busy)} onClick={closeDialog}>×</button>
            </div>
            <p id="pd-dialog-description">{dialog.kind === 'rename' ? t('projects:titleHint') : t('projects:deleteDescription')}</p>
            {dialog.kind === 'rename' ? (
              <div className="pd-title-field">
                <label htmlFor="pd-project-title">{t('projects:titleLabel')}</label>
                <input
                  ref={titleRef}
                  id="pd-project-title"
                  value={title}
                  disabled={Boolean(busy)}
                  aria-invalid={Boolean(titleError)}
                  aria-describedby={titleError ? 'pd-title-error' : 'pd-dialog-description'}
                  onChange={(event) => { setTitle(event.target.value); setTitleError('') }}
                  autoComplete="off"
                />
                {titleError && <p id="pd-title-error" role="alert" className="pd-field-error">{t(`projects:${titleError}`)}</p>}
              </div>
            ) : <p className="pd-delete-project-title">{dialog.project.title}</p>}
            {Boolean(actionError) && (
              <div className="pd-error" role="alert">
                <p>{errorMessage(actionError, t('projects:mutationError'))}</p>
                {actionError instanceof ProjectApiError && [409, 404].includes(actionError.status) && (
                  <button className="pd-text-button" type="button" onClick={() => { closeDialog(); setRefresh((current) => current + 1) }}>{t('projects:refresh')}</button>
                )}
              </div>
            )}
            <div className="pd-dialog-buttons">
              <button className="pd-button pd-secondary" type="button" disabled={Boolean(busy)} onClick={closeDialog}>{t('projects:cancel')}</button>
              <button className={`pd-button ${dialog.kind === 'delete' ? 'pd-danger' : 'pd-primary'}`} type="submit" disabled={Boolean(busy)}>
                {busy ? t('projects:saving') : dialog.kind === 'rename' ? t('projects:save') : t('projects:remove')}
              </button>
            </div>
          </form>
        </dialog>
      )}
    </div>
  )
}
