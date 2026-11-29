import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import './TranscriptStudio.css'

/** A single timed transcript line. Times are in seconds from the start of the source media. */
export interface TranscriptSegment {
  id: string
  start: number
  end: number
  text: string
}

export type TranscriptStudioStatus = 'idle' | 'loading' | 'processing' | 'partial' | 'ready' | 'error' | 'empty'

/** Every label is supplied by the caller; nothing here reads global translation state,
 * so changing the UI locale never rewrites transcript text held in `segments`. */
export interface TranscriptStudioLabels {
  title?: string
  source?: string
  transcript?: string
  start?: string
  cancel?: string
  retry?: string
  save?: string
  edit?: string
  restore?: string
  history?: string
  search?: string
  searchPlaceholder?: string
  loading?: string
  empty?: string
  error?: string
  partial?: string
  ready?: string
  noResults?: string
  progress?: string
  chunk?: string
  play?: string
  startTime?: string
  endTime?: string
  cancelEdit?: string
  invalidTime?: string
}

export interface TranscriptStudioProps {
  /** Direct media URL (signed or local blob). Omit to render the source placeholder. */
  sourceUrl?: string | null
  sourceKind?: 'audio' | 'video'
  segments: readonly TranscriptSegment[]
  /** Zero to one hundred, for the whole transcription job. */
  progress?: number
  status?: TranscriptStudioStatus
  currentChunk?: number
  totalChunks?: number
  languageLabel?: string
  providerLabel?: string
  labels?: TranscriptStudioLabels
  onStart?: () => void
  onCancel?: () => void
  onRetry?: () => void
  onSeek?: (seconds: number, segment: TranscriptSegment) => void
  onEdit?: (segment: TranscriptSegment) => void
  onSave?: (segment: TranscriptSegment) => void
  onSearch?: (query: string) => void
  onRestoreOriginal?: () => void
  onOpenHistory?: () => void
}

const defaultLabels: Required<TranscriptStudioLabels> = {
  title: 'Transcript studio',
  source: 'Source media',
  transcript: 'Transcript',
  start: 'Start transcription',
  cancel: 'Cancel',
  retry: 'Retry',
  save: 'Save',
  edit: 'Edit',
  restore: 'Restore original',
  history: 'History',
  search: 'Search transcript',
  searchPlaceholder: 'Find in transcript',
  loading: 'Loading transcript…',
  empty: 'No transcript yet',
  error: 'Transcription failed',
  partial: 'Transcript is still being generated',
  ready: 'Transcript ready',
  noResults: 'No matching segments',
  progress: 'Transcription progress',
  chunk: 'Chunk',
  play: 'Play from',
  startTime: 'Start time',
  endTime: 'End time',
  cancelEdit: 'Cancel edit',
  invalidTime: 'End time must not be before start time',
}

/** Clock-style timecode: `m:ss`, or `h:mm:ss` past an hour. */
function timecode(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const whole = Math.floor(seconds)
  const hours = Math.floor(whole / 3600)
  const minutes = Math.floor((whole % 3600) / 60)
  const rest = whole % 60
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
    : `${minutes}:${String(rest).padStart(2, '0')}`
}

/** Accepts `ss`, `m:ss` or `h:mm:ss`. Returns NaN for anything unusable. */
function parseTimecode(value: string): number {
  const parts = value.trim().split(':')
  if (parts.length === 0 || parts.length > 3) return NaN
  const numbers = parts.map((part) => (part.trim() === '' ? NaN : Number(part)))
  if (numbers.some((part) => !Number.isFinite(part) || part < 0)) return NaN
  if (numbers.length === 1) return numbers[0]
  if (numbers.length === 2) return numbers[0] * 60 + numbers[1]
  return numbers[0] * 3600 + numbers[1] * 60 + numbers[2]
}

export default function TranscriptStudio({
  sourceUrl,
  sourceKind = 'video',
  segments,
  progress = 0,
  status = 'idle',
  currentChunk,
  totalChunks,
  languageLabel,
  providerLabel,
  labels: suppliedLabels,
  onStart,
  onCancel,
  onRetry,
  onSeek,
  onEdit,
  onSave,
  onSearch,
  onRestoreOriginal,
  onOpenHistory,
}: TranscriptStudioProps) {
  const studioId = useId()
  const labels = { ...defaultLabels, ...suppliedLabels }
  const mediaRef = useRef<HTMLMediaElement>(null)
  const [position, setPosition] = useState(0)
  const [query, setQuery] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draftText, setDraftText] = useState('')
  const [draftStart, setDraftStart] = useState('')
  const [draftEnd, setDraftEnd] = useState('')
  const [timeError, setTimeError] = useState('')

  const activeId = useMemo(
    () => segments.find((segment) => position >= segment.start && position < segment.end)?.id ?? null,
    [position, segments],
  )
  const matches = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    return needle === '' ? segments : segments.filter((segment) => segment.text.toLocaleLowerCase().includes(needle))
  }, [query, segments])

  const isBusy = status === 'loading' || status === 'processing'
  const shown = Number.isFinite(progress) ? Math.min(100, Math.max(0, progress)) : 0
  const statusLabel = status === 'ready' ? labels.ready : isBusy ? labels.loading : ''

  function seek(segment: TranscriptSegment) {
    const media = mediaRef.current
    if (media) {
      media.currentTime = segment.start
      void media.play().catch(() => undefined)
    }
    onSeek?.(segment.start, segment)
  }

  function beginEdit(segment: TranscriptSegment) {
    setEditingId(segment.id)
    setDraftText(segment.text)
    setDraftStart(timecode(segment.start))
    setDraftEnd(timecode(segment.end))
    setTimeError('')
    onEdit?.(segment)
  }

  function cancelEdit() {
    setEditingId(null)
    setTimeError('')
  }

  function commitEdit(segment: TranscriptSegment) {
    const start = parseTimecode(draftStart)
    const end = parseTimecode(draftEnd)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
      setTimeError(labels.invalidTime)
      return
    }
    onSave?.({ ...segment, text: draftText, start, end })
    setEditingId(null)
    setTimeError('')
  }

  function handleEditorKey(event: KeyboardEvent<HTMLTextAreaElement>, segment: TranscriptSegment) {
    if (event.key === 'Escape') {
      event.preventDefault()
      cancelEdit()
      return
    }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      commitEdit(segment)
    }
  }
  return (
    <section className="transcript-studio" aria-labelledby={`${studioId}-title`}>
      <header className="transcript-studio__header">
        <div className="transcript-studio__heading">
          <h2 id={`${studioId}-title`}>{labels.title}</h2>
          {(languageLabel || providerLabel) && (
            <div className="transcript-studio__meta">
              {languageLabel && <span className="transcript-studio__chip">{languageLabel}</span>}
              {providerLabel && <span className="transcript-studio__chip">{providerLabel}</span>}
            </div>
          )}
        </div>
        <div className="transcript-studio__group">
          {onOpenHistory && (
            <button type="button" className="transcript-studio__button transcript-studio__button--quiet" onClick={onOpenHistory}>
              {labels.history}
            </button>
          )}
          {onRestoreOriginal && (
            <button type="button" className="transcript-studio__button transcript-studio__button--quiet" onClick={onRestoreOriginal}>
              {labels.restore}
            </button>
          )}
        </div>
      </header>

      <div className="transcript-studio__source">
        <h3 className="transcript-studio__subtitle">{labels.source}</h3>
        {sourceUrl ? sourceKind === 'audio' ? (
          <audio
            ref={(element) => { mediaRef.current = element }}
            className="transcript-studio__player transcript-studio__player--audio"
            controls
            preload="metadata"
            src={sourceUrl}
            aria-label={labels.source}
            onTimeUpdate={(event) => setPosition(event.currentTarget.currentTime)}
            onSeeked={(event) => setPosition(event.currentTarget.currentTime)}
          />
        ) : (
          <video
            ref={(element) => { mediaRef.current = element }}
            className="transcript-studio__player"
            controls
            preload="metadata"
            src={sourceUrl}
            aria-label={labels.source}
            onTimeUpdate={(event) => setPosition(event.currentTarget.currentTime)}
            onSeeked={(event) => setPosition(event.currentTarget.currentTime)}
          />
        ) : (
          <p className="transcript-studio__muted">{labels.empty}</p>
        )}

        {(onStart || onCancel || onRetry) && (
          <div className="transcript-studio__group">
            {onStart && (
              <button
                type="button"
                className="transcript-studio__button transcript-studio__button--primary"
                onClick={onStart}
                disabled={isBusy}
              >
                {labels.start}
              </button>
            )}
            {onCancel && isBusy && (
              <button type="button" className="transcript-studio__button" onClick={onCancel}>
                {labels.cancel}
              </button>
            )}
            {onRetry && status === 'error' && (
              <button type="button" className="transcript-studio__button transcript-studio__button--primary" onClick={onRetry}>
                {labels.retry}
              </button>
            )}
          </div>
        )}

        {isBusy && (
          <div className="transcript-studio__progress">
            <div className="transcript-studio__progress-row">
              <span>{labels.loading}</span>
              <strong>{shown}%</strong>
            </div>
            <progress max={100} value={shown} aria-label={labels.progress} />
            {currentChunk !== undefined && totalChunks !== undefined && totalChunks > 0 && (
              <small className="transcript-studio__muted">
                {labels.chunk} {Math.min(Math.max(currentChunk, 0), totalChunks)} / {totalChunks}
              </small>
            )}
          </div>
        )}

        {status === 'partial' && (
          <p className="transcript-studio__notice" role="status">
            {labels.partial}
          </p>
        )}
        {status === 'error' && (
          <p className="transcript-studio__error" role="alert">
            {labels.error}
          </p>
        )}
        {statusLabel !== '' && status !== 'partial' && status !== 'error' && (
          <p className="transcript-studio__sr-only" role="status" aria-live="polite">
            {statusLabel}
          </p>
        )}
      </div>

      <div className="transcript-studio__transcript">
        <div className="transcript-studio__transcript-header">
          <h3 className="transcript-studio__subtitle">{labels.transcript}</h3>
          <input
            type="search"
            className="transcript-studio__search"
            value={query}
            placeholder={labels.searchPlaceholder}
            aria-label={labels.search}
            onChange={(event) => {
              setQuery(event.target.value)
              onSearch?.(event.target.value)
            }}
          />
        </div>

        {status === 'loading' && segments.length === 0 ? (
          <div className="transcript-studio__skeleton" role="status" aria-label={labels.loading}>
            <span /><span /><span />
          </div>
        ) : matches.length === 0 ? (
          <p className="transcript-studio__empty">{segments.length === 0 ? labels.empty : labels.noResults}</p>
        ) : (
          <ol className="transcript-studio__segments">
            {matches.map((segment) => (
              <li
                key={segment.id}
                className={`transcript-studio__segment${activeId === segment.id ? ' is-active' : ''}`}
                data-active={activeId === segment.id || undefined}
                data-testid={`transcript-segment-${segment.id}`}
              >
                {editingId === segment.id ? (
                  <div className="transcript-studio__editor">
                    <textarea
                      className="transcript-studio__textarea"
                      value={draftText}
                      rows={3}
                      aria-label={labels.transcript}
                      onChange={(event) => setDraftText(event.target.value)}
                      onKeyDown={(event) => handleEditorKey(event, segment)}
                    />
                    <div className="transcript-studio__times">
                      <label className="transcript-studio__time-field">
                        <span>{labels.startTime}</span>
                        <input
                          className="transcript-studio__time-input"
                          value={draftStart}
                          inputMode="numeric"
                          aria-label={labels.startTime}
                          onChange={(event) => setDraftStart(event.target.value)}
                        />
                      </label>
                      <label className="transcript-studio__time-field">
                        <span>{labels.endTime}</span>
                        <input
                          className="transcript-studio__time-input"
                          value={draftEnd}
                          inputMode="numeric"
                          aria-label={labels.endTime}
                          onChange={(event) => setDraftEnd(event.target.value)}
                        />
                      </label>
                    </div>
                    {timeError !== '' && (
                      <p className="transcript-studio__error" role="alert">
                        {timeError}
                      </p>
                    )}
                    <div className="transcript-studio__group">
                      <button
                        type="button"
                        className="transcript-studio__button transcript-studio__button--primary"
                        onClick={() => commitEdit(segment)}
                      >
                        {labels.save}
                      </button>
                      <button type="button" className="transcript-studio__button transcript-studio__button--quiet" onClick={cancelEdit}>
                        {labels.cancelEdit}
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="transcript-studio__segment-row">
                      <button
                        type="button"
                        className="transcript-studio__timestamp"
                        onClick={() => seek(segment)}
                        aria-label={`${labels.play} ${timecode(segment.start)}`}
                      >
                        {timecode(segment.start)}
                      </button>
                      <p className="transcript-studio__text">{segment.text}</p>
                    </div>
                    <div className="transcript-studio__segment-footer">
                      <span className="transcript-studio__end">{timecode(segment.end)}</span>
                      {(onSave || onEdit) && (
                        <button type="button" className="transcript-studio__edit" onClick={() => beginEdit(segment)}>
                          {labels.edit}
                        </button>
                      )}
                    </div>
                  </>
                )}
              </li>
            ))}
          </ol>
        )}
      </div>
    </section>
  )
}

export { TranscriptStudio }
