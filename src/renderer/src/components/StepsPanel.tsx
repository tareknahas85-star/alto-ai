import { CheckCircle2, Clock, Lock, Palette, PlayCircle, ShieldAlert, UploadCloud, X, XCircle } from 'lucide-react'
import { useEffect, useState, type ReactElement } from 'react'
import { harnessClient } from '../lib/harness-client'
import { getUiStrings, type UiLang } from '../lib/i18n'
import type { DesignOption, NotebookStep, ProjectNotebook, PublishPreview } from '../types'

interface StepsPanelProps {
  cwd: string | null
  notebook: ProjectNotebook | null
  lang: UiLang
  onNotebookChange: (next: ProjectNotebook | null) => void
  onDesignOptions?: (opts: DesignOption[]) => void
  onClose: () => void
}

function StatusIcon({ status }: { status: NotebookStep['status'] }): ReactElement {
  if (status === 'verified') return <CheckCircle2 size={14} style={{ color: 'var(--teal)' }} />
  if (status === 'done_unverified') return <Clock size={14} style={{ color: 'var(--muted)' }} />
  if (status === 'running') return <PlayCircle size={14} style={{ color: 'var(--orange)' }} />
  if (status === 'failed' || status === 'blocked') return <XCircle size={14} style={{ color: 'var(--danger)' }} />
  if (status === 'interrupted') return <ShieldAlert size={14} style={{ color: 'var(--orange)' }} />
  return <Clock size={14} style={{ color: 'var(--muted)' }} />
}

export function StepsPanel({ cwd, notebook, lang, onNotebookChange, onDesignOptions, onClose }: StepsPanelProps): ReactElement {
  const s = getUiStrings(lang)
  const [busy, setBusy] = useState(false)
  const [pubMsg, setPubMsg] = useState('')
  const [pubError, setPubError] = useState('')
  const [pubPreview, setPubPreview] = useState<PublishPreview | null>(null)
  const [replaceOrigin, setReplaceOrigin] = useState(false)

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const toggleConfidential = async (next: boolean): Promise<void> => {
    if (!cwd) return
    setBusy(true)
    try {
      const updated = await harnessClient.setProjectConfidential(cwd, next)
      if (updated) onNotebookChange(updated)
    } finally {
      setBusy(false)
    }
  }

  const handlePublishPreview = async (): Promise<void> => {
    if (!cwd) return
    setBusy(true)
    setPubMsg('')
    setPubError('')
    setReplaceOrigin(false)
    try {
      const preview = await harnessClient.previewPublish(cwd)
      if (!preview.ok) {
        setPubPreview(null)
        setPubError(
          [
            preview.secretFindings.length > 0 ? s.stepsSecretBlocked(preview.secretFindings.length) : '',
            preview.unscannedFiles?.length ? s.stepsUnscanned(preview.unscannedFiles.join('، ')) : ''
          ]
            .filter(Boolean)
            .join('\n')
        )
        return
      }
      setPubPreview(preview)
    } catch (err) {
      setPubError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handlePublishConfirm = async (): Promise<void> => {
    if (!cwd || !pubPreview) return
    setBusy(true)
    setPubMsg('')
    setPubError('')
    try {
      const res = await harnessClient.publishProject({
        cwd,
        repoName: pubPreview.repoName,
        visibility: 'private',
        replaceOrigin
      })
      if (!res.ok) {
        setPubError(
          res.reason === 'existing_origin' && res.existingOrigin
            ? s.stepsPublishExistingOrigin(res.existingOrigin)
            : (res.reason ?? 'Publish failed')
        )
        return
      }
      setPubPreview(null)
      setPubMsg(s.stepsPublishOk(res.repoUrl ?? pubPreview.repoName))
    } catch (err) {
      setPubError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="steps-drawer-backdrop" onClick={onClose}>
      <aside className="steps-panel" onClick={(e) => e.stopPropagation()}>
      <div
        style={{
          padding: '12px 14px',
          borderBottom: '1px solid var(--border)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8
        }}
      >
        <strong style={{ fontSize: 13 }}>{s.stepsPanelTitle}</strong>
        <button type="button" className="btn-icon" onClick={onClose} aria-label={s.close}>
          <X size={15} />
        </button>
      </div>

      <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 10, overflowY: 'auto', flex: 1 }}>
        {cwd && (
          <label
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 8,
              padding: 8,
              borderRadius: 10,
              border: '1px solid var(--border)',
              background: notebook?.project.confidential ? 'rgba(255,101,0,0.08)' : 'transparent',
              fontSize: 12,
              cursor: 'pointer'
            }}
          >
            <input
              type="checkbox"
              checked={Boolean(notebook?.project.confidential)}
              disabled={busy}
              onChange={(e) => void toggleConfidential(e.target.checked)}
              style={{ marginTop: 2 }}
            />
            <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 600 }}>
                <Lock size={12} /> {s.stepsConfidentialLabel}
              </span>
              <span style={{ fontSize: 10.5, color: 'var(--muted)' }}>{s.stepsConfidentialHint}</span>
            </span>
          </label>
        )}

        {notebook && (
          <div style={{ fontSize: 11.5, color: 'var(--muted)', display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div>
              {s.stepsStageLabel}: <strong style={{ color: 'var(--text)' }}>{notebook.stage}</strong>
            </div>
            <div>
              {s.stepsOrchLabel}:{' '}
              <strong style={{ color: 'var(--text)' }} className="ltr">
                {notebook.orchestrator.model || '—'}
              </strong>
            </div>
          </div>
        )}

        {notebook?.stoppedAt && (
          <div
            style={{
              padding: 8,
              borderRadius: 10,
              border: '1px solid rgba(255,101,0,0.45)',
              background: 'rgba(255,101,0,0.08)',
              fontSize: 11.5
            }}
          >
            <strong>{s.stepsStoppedTitle}:</strong> {notebook.stoppedAt.step}
            <div style={{ color: 'var(--muted)', marginTop: 3 }}>{notebook.stoppedAt.reason}</div>
          </div>
        )}

        {!notebook || notebook.steps.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--muted)', padding: '12px 4px', lineHeight: 1.5 }}>
            {s.stepsEmpty}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
            {notebook.steps.map((st) => (
              <div
                key={st.id}
                style={{
                  padding: '8px 10px',
                  borderRadius: 10,
                  border: '1px solid var(--border)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                  fontSize: 12
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <StatusIcon status={st.status} />
                  <strong style={{ flex: 1, fontSize: 12 }}>{st.title}</strong>
                  <span style={{ fontSize: 10, color: 'var(--muted)' }}>G{st.grade}</span>
                </div>
                <div style={{ fontSize: 10.5, color: 'var(--muted)', display: 'flex', justifyContent: 'space-between' }}>
                  <span>{st.kind}</span>
                  <span>
                    {st.status === 'done_unverified' ? s.stepsDoneUnverified : st.status} · {st.attempts.length}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {cwd && (
        <div style={{ padding: 12, borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 6 }}>
          {onDesignOptions && (
            <button
              type="button"
              className="btn btn-sm"
              style={{ width: '100%', justifyContent: 'center', gap: 6 }}
              disabled={busy}
              onClick={() => {
                setBusy(true)
                setPubError('')
                void harnessClient
                  .generateDesignOptions(cwd, notebook?.project.goal || 'UI Design')
                  .then((opts) => onDesignOptions(opts))
                  .catch((err) => setPubError(err instanceof Error ? err.message : String(err)))
                  .finally(() => setBusy(false))
              }}
            >
              <Palette size={13} />
              {s.stepsDesignBtn}
            </button>
          )}
          {pubPreview ? (
            <div
              style={{
                border: '1px solid var(--border)',
                borderRadius: 10,
                padding: 8,
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                fontSize: 11.5
              }}
            >
              <strong className="ltr">{s.stepsPublishPreviewMeta(pubPreview.repoName, pubPreview.fileCount)}</strong>
              <div
                className="ltr"
                style={{
                  maxHeight: 110,
                  overflowY: 'auto',
                  fontSize: 10.5,
                  color: 'var(--muted)',
                  border: '1px solid var(--border)',
                  borderRadius: 6,
                  padding: '4px 6px'
                }}
              >
                {pubPreview.files.map((f) => (
                  <div key={f}>{f}</div>
                ))}
              </div>
              {pubPreview.existingOrigin && (
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 10.5, color: 'var(--orange)' }}>
                  <span className="ltr">{s.stepsPublishExistingOrigin(pubPreview.existingOrigin)}</span>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--text)' }}>
                    <input
                      type="checkbox"
                      checked={replaceOrigin}
                      onChange={(e) => setReplaceOrigin(e.target.checked)}
                    />
                    {s.stepsPublishReplaceOrigin}
                  </span>
                </label>
              )}
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ flex: 1, justifyContent: 'center' }}
                  disabled={busy || (Boolean(pubPreview.existingOrigin) && !replaceOrigin)}
                  onClick={() => void handlePublishConfirm()}
                >
                  {s.stepsPublishConfirmBtn}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ justifyContent: 'center' }}
                  disabled={busy}
                  onClick={() => setPubPreview(null)}
                >
                  {s.stepsPublishCancelBtn}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="btn btn-sm"
              style={{ width: '100%', justifyContent: 'center', gap: 6 }}
              disabled={busy}
              onClick={() => void handlePublishPreview()}
            >
              <UploadCloud size={13} />
              {s.stepsPublishBtn}
            </button>
          )}
          <span style={{ fontSize: 10.5, color: 'var(--muted)', lineHeight: 1.35 }}>
            {s.stepsPublishPrivateOnly}
          </span>
          {pubError && <div style={{ fontSize: 11, color: 'var(--danger)' }}>{pubError}</div>}
          {pubMsg && <div style={{ fontSize: 11, color: 'var(--teal)' }}>{pubMsg}</div>}
        </div>
      )}
      </aside>
    </div>
  )
}
