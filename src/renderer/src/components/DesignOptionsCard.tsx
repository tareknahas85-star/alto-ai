import { Palette } from 'lucide-react'
import { useState, type ReactElement } from 'react'
import { getUiStrings, type UiLang } from '../lib/i18n'
import type { DesignOption } from '../types'

interface DesignOptionsCardProps {
  options: DesignOption[]
  lang: UiLang
  onPick: (optionIndex: 1 | 2 | 3, destination: 'local' | 'github') => void
  onSkip: () => void
}

export function DesignOptionsCard({ options, lang, onPick, onSkip }: DesignOptionsCardProps): ReactElement {
  const s = getUiStrings(lang)
  const [destination, setDestination] = useState<'local' | 'github'>('local')

  return (
    <div
      style={{
        margin: '8px 16px',
        padding: 14,
        borderRadius: 14,
        border: '1px solid var(--border)',
        background: 'var(--surface)',
        display: 'flex',
        flexDirection: 'column',
        gap: 10
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
          <Palette size={16} style={{ color: 'var(--orange)' }} />
          <div>
            <strong style={{ fontSize: 13 }}>{s.designTitle}</strong>
            <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{s.designSub}</div>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            className={`tier-pill ${destination === 'local' ? 'active' : ''}`}
            onClick={() => setDestination('local')}
          >
            {s.designDestLocal}
          </button>
          <button
            type="button"
            className={`tier-pill ${destination === 'github' ? 'active' : ''}`}
            onClick={() => setDestination('github')}
          >
            {s.designDestGithub}
          </button>
          <button type="button" className="btn btn-sm" onClick={onSkip}>
            {s.designSkipBtn}
          </button>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 10 }}>
        {options.map((opt) => (
          <div
            key={opt.index}
            style={{
              padding: 10,
              borderRadius: 12,
              border: '1px solid var(--border)',
              display: 'flex',
              flexDirection: 'column',
              gap: 6
            }}
          >
            {opt.screenshotDataUrl && (
              <img
                src={opt.screenshotDataUrl}
                alt={opt.name}
                style={{
                  width: '100%',
                  height: 110,
                  objectFit: 'cover',
                  borderRadius: 8,
                  border: '1px solid var(--border)'
                }}
              />
            )}
            <div style={{ display: 'flex', gap: 4 }}>
              {opt.palette.map((c) => (
                <span
                  key={c}
                  style={{ width: 18, height: 18, borderRadius: 6, background: c, border: '1px solid rgba(255,255,255,0.18)' }}
                  title={c}
                />
              ))}
            </div>
            <strong style={{ fontSize: 12.5 }}>
              #{opt.index} · {opt.name}
            </strong>
            <div style={{ fontSize: 11, color: 'var(--muted)', lineHeight: 1.4, flex: 1 }}>{opt.tagline}</div>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => onPick(opt.index, destination)}
            >
              {s.designPickBtn(opt.index)}
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}
