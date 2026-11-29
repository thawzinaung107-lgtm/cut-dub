import { useCallback, useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { projectDetailSchema, saveDraftSchema, type ProjectDetail, type SaveDraft } from '../../shared/projects'
import { projectsApi, ProjectApiError } from './projects'

export type SaveStatus = 'saved' | 'saving' | 'unsaved' | 'failed' | 'conflict'
const recoverySchema = z.object({ version: z.literal(1), userId: z.string().uuid(), projectId: z.string().uuid(), savedAt: z.number(), draft: saveDraftSchema })

export function useProjectDraft(userId: string, projectId: string) {
  const [detail, setDetail] = useState<ProjectDetail | null>(null)
  const [status, setStatus] = useState<SaveStatus>('saved')
  const [error, setError] = useState(false)
  const [storageError, setStorageError] = useState(false)
  const [recovery, setRecovery] = useState<SaveDraft | null>(null)
  const current = useRef<ProjectDetail | null>(null)
  const dirty = useRef(false)
  const blocked = useRef(false)
  const alive = useRef(true)
  const sequence = useRef(0)
  const inFlight = useRef<Promise<boolean> | null>(null)
  const pending = useRef<{ body: SaveDraft; key: string; sequence: number } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const loadGeneration = useRef(0)
  const key = `capdub:draft:v1:${userId}:${projectId}`

  const store = useCallback((value: ProjectDetail) => {
    const draft: SaveDraft = { expectedRevision: value.project.revision, title: value.project.title, description: value.project.description, status: value.project.status, settings: value.settings, state: value.state }
    try {
      localStorage.setItem(key, JSON.stringify({ version: 1, userId, projectId, savedAt: Date.now(), draft }))
      setStorageError(false)
    } catch { setStorageError(true) }
    return draft
  }, [key, userId, projectId])

  const load = useCallback(async () => {
    setError(false)
    const generation = ++loadGeneration.current
    try {
      const next = projectDetailSchema.parse(await projectsApi.get(projectId))
      if (!alive.current || generation !== loadGeneration.current || dirty.current) return
      current.current = next
      setDetail(next)
      try {
        const raw = localStorage.getItem(key)
        if (raw) {
          const parsed = recoverySchema.safeParse(JSON.parse(raw))
          if (parsed.success && parsed.data.userId === userId && parsed.data.projectId === projectId && Date.now() - parsed.data.savedAt < 7 * 86400000) {
            const saved = parsed.data.draft
            if (JSON.stringify([saved.title, saved.description, saved.status, saved.settings, saved.state]) !== JSON.stringify([next.project.title, next.project.description, next.project.status, next.settings, next.state])) {
              setRecovery(saved)
              blocked.current = true
            } else localStorage.removeItem(key)
          } else localStorage.removeItem(key)
        }
      } catch { setStorageError(true) }
    } catch { if (alive.current) setError(true) }
  }, [projectId, key, userId])

  const save = useCallback(async (): Promise<boolean> => {
    if (inFlight.current) return inFlight.current
    if (!current.current || blocked.current) return false
    if (!dirty.current) return true
    clearTimeout(timer.current)
    const snapshot = current.current
    const operation = pending.current ?? { body: store(snapshot), key: crypto.randomUUID(), sequence: sequence.current }
    pending.current = operation
    setStatus('saving')
    const run = async () => {
      try {
        const saved = await projectsApi.saveDraft(projectId, operation.body, operation.key)
        if (!alive.current) return false
        pending.current = null
        if (sequence.current === operation.sequence) {
          current.current = saved
          dirty.current = false
          setDetail(saved)
          setStatus('saved')
          try { localStorage.removeItem(key) } catch { setStorageError(true) }
        } else if (current.current) {
          current.current = { ...current.current, project: { ...current.current.project, revision: saved.project.revision, updatedAt: saved.project.updatedAt } }
          setDetail(current.current)
          store(current.current)
          setStatus('unsaved')
        }
        return true
      } catch (caught) {
        if (!alive.current) return false
        if (caught instanceof ProjectApiError && caught.status === 409) {
          blocked.current = true
          setStatus('conflict')
        } else setStatus('failed')
        return false
      } finally { inFlight.current = null }
    }
    const promise = run()
    inFlight.current = promise
    return promise
  }, [projectId, key, store])

  const update = useCallback((transform: (value: ProjectDetail) => ProjectDetail) => {
    if (!current.current) return
    const next = transform(current.current)
    if (JSON.stringify(next) === JSON.stringify(current.current)) return
    sequence.current += 1
    dirty.current = true
    current.current = next
    setDetail(next)
    store(next)
    if (!blocked.current) setStatus('unsaved')
  }, [store])

  useEffect(() => {
    alive.current = true
    void load()
    return () => { alive.current = false; loadGeneration.current += 1; clearTimeout(timer.current) }
  }, [load])

  useEffect(() => {
    if (status !== 'unsaved' || blocked.current) return
    timer.current = setTimeout(() => { void save() }, 800)
    return () => clearTimeout(timer.current)
  }, [detail, status, save])

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (dirty.current) { event.preventDefault(); event.returnValue = '' } }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [])

  async function flush(): Promise<boolean> {
    while (dirty.current && alive.current) { if (!await save()) return false }
    return !dirty.current
  }

  async function resolveConflict(keepLocal: boolean): Promise<void> {
    const latest = await projectsApi.get(projectId)
    if (!alive.current) return
    const local = current.current
    pending.current = null
    blocked.current = false
    sequence.current += 1
    current.current = keepLocal && local ? { ...local, project: { ...local.project, revision: latest.project.revision } } : latest
    dirty.current = keepLocal
    setDetail(current.current)
    setStatus(keepLocal ? 'unsaved' : 'saved')
    if (keepLocal) store(current.current)
    else { try { localStorage.removeItem(key) } catch { setStorageError(true) } }
  }

  function recover(accept: boolean): void {
    blocked.current = false
    if (accept && recovery) {
      update((value) => ({ ...value, project: { ...value.project, revision: recovery.expectedRevision, title: recovery.title, description: recovery.description, status: recovery.status }, settings: recovery.settings, state: recovery.state }))
    } else { try { localStorage.removeItem(key) } catch { setStorageError(true) } }
    setRecovery(null)
  }

  async function restoreRevision(revision: number): Promise<void> {
    if (!current.current || !await flush()) return
    const generation = sequence.current
    const next = await projectsApi.restoreRevision(projectId, revision, current.current.project.revision)
    if (!alive.current) return
    if (generation !== sequence.current && current.current) {
      current.current = { ...current.current, project: { ...current.current.project, revision: next.project.revision } }
      store(current.current)
      setDetail(current.current)
      setStatus('unsaved')
    } else {
      current.current = next
      setDetail(next)
      setStatus('saved')
    }
  }

  return { detail, status, error, storageError, recovery, load, update, save, flush, resolveConflict, recover, restoreRevision, isDirty: () => dirty.current }
}
