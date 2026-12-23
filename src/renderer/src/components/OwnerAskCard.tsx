import { AlertTriangle } from 'lucide-react'
import type { ReactElement } from 'react'
import { getUiStrings, type UiLang } from '../lib/i18n'

interface OwnerAskCardProps {
  resetsAt?: number
  reason?: string
  hasFreeOption: boolean
  lang: UiLang
  onWait: () => void
  onUseFree: () => void
  onStop: () => void
}

export function OwnerAskCard({
  resetsAt,
  reason,
  hasFreeOption,
  lang,
  onWait,
  onUseFree,
  onStop
}: OwnerAskCardProps): ReactElement {
  const s = getUiStrings(lang)
  const resetText = resetsAt ? new Date(resetsAt).toLocaleString(lang === 'ar' ? 'ar-SY' : 'en-US') : undefined

  return (
    <div
      style={{
        margin: '8px 16px',
        padding: 12,
        borderRadius: 12,
        border: '1px solid rgba(255,101,0,0.45)',
        background: 'rgba(255,101,0,0.08)',
        display: 'flex',
        flexDirection: 'column',
        gap: 8
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <AlertTriangle size={16} style={{ color: 'var(--orange)' }} />
        <div>
          <strong style={{ fontSize: 13 }}>{s.ownerAskTitle}</strong>
          <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
            {s.ownerAskSub}
            {resetText ? ` · ${s.ownerAskResetHint(resetText)}` : ''}
          </div>
          {reason && (
            <div style={{ fontSize: 11, color: 'var(--muted)', opacity: 0.85, marginTop: 2 }}>
              {reason}
            </div>
          )}
        </div>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className="btn btn-sm" onClick={onWait}>
          {s.ownerAskWaitBtn}
        </button>
        {hasFreeOption && (
          <button type="button" className="btn btn-sm btn-primary" onClick={onUseFree}>
            {s.ownerAskFreeBtn}
          </button>
        )}
        <button type="button" className="btn btn-sm" style={{ color: 'var(--danger)' }} onClick={onStop}>
          {s.ownerAskStopBtn}
        </button>
      </div>
    </div>
  )
}
