import { Brain, Check, ChevronDown, ChevronLeft, RefreshCw, Sparkles } from 'lucide-react'
import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { EffortLevel, PublicProviderProfile, RoutingMode } from '../types'

interface ModelPickerProps {
  profiles: PublicProviderProfile[]
  activeProfileId?: string
  routingMode: RoutingMode
  orchestratorProfileId?: string
  effort: EffortLevel
  disabled?: boolean
  poolRefreshing?: boolean
  onSelectManualProfile: (id: string) => void
  onSelectOrchestrator: (orchestratorProfileId: string | undefined, planExecute: boolean) => void
  onChangeEffort: (effort: EffortLevel) => void
  onRefreshPools: () => void
  onOpenSettings: () => void
}

function effortLabel(e: EffortLevel): string {
  if (e === 'low') return 'Low'
  if (e === 'high') return 'High'
  return 'Medium'
}

function shortModelName(p: PublicProviderProfile): string {
  const raw = p.model.trim() || 'Auto Pool'
  return raw.length > 26 ? `${raw.slice(0, 24)}…` : raw
}

export function ModelPicker({
  profiles,
  activeProfileId,
  routingMode,
  orchestratorProfileId,
  effort,
  disabled,
  poolRefreshing,
  onSelectManualProfile,
  onSelectOrchestrator,
  onChangeEffort,
  onRefreshPools,
  onOpenSettings
}: ModelPickerProps): ReactElement {
  const [open, setOpen] = useState(false)
  const [orchSubOpen, setOrchSubOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDocClick = (e: MouseEvent): void => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false)
        setOrchSubOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setOpen(false)
        setOrchSubOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const enabled = profiles.filter((p) => p.enabled && (p.model.trim() || p.autoPool))
  const pinnedProfile = enabled.find((p) => p.id === activeProfileId) ?? enabled[0]
  const chosenOrch = orchestratorProfileId ? enabled.find((p) => p.id === orchestratorProfileId) : undefined
  const isOrchMode = routingMode === 'auto' || routingMode === 'plan_execute'

  const triggerText =
    enabled.length === 0
      ? 'لا يوجد مزوّد'
      : isOrchMode
        ? `Orchestrator · ${chosenOrch ? shortModelName(chosenOrch) : 'تلقائي'}`
        : pinnedProfile
          ? shortModelName(pinnedProfile)
          : 'اختيار موديل'

  return (
    <div className="model-picker-wrap" ref={wrapRef}>
      <button
        type="button"
        className="model-picker-trigger"
        disabled={disabled}
        onClick={() => {
          if (enabled.length === 0) {
            onOpenSettings()
            return
          }
          setOpen((v) => !v)
          setOrchSubOpen(false)
        }}
        title="اختيار الموديل والأوركستريتور ومستوى التفكير"
      >
        {routingMode === 'plan_execute' ? (
          <Brain size={13} style={{ color: 'var(--teal)', flexShrink: 0 }} />
        ) : isOrchMode ? (
          <Sparkles size={13} style={{ color: 'var(--primary)', flexShrink: 0 }} />
        ) : (
          <span className={`dot ${enabled.length > 0 ? 'dot-ok' : 'dot-err'}`} />
        )}
        <span className="model-picker-trigger-label" dir="auto">
          {triggerText}
        </span>
        {enabled.length > 0 && <span className="model-picker-effort">{effortLabel(effort)}</span>}
        <ChevronDown size={13} style={{ color: 'var(--muted)', flexShrink: 0 }} />
      </button>

      {open && enabled.length > 0 && (
        <div className="model-picker-menu">
          <div className="model-picker-head">
            <span>Model</span>
            <button
              type="button"
              className="btn-icon"
              style={{ padding: 2 }}
              disabled={poolRefreshing}
              onClick={onRefreshPools}
              title="تحديث مجمّع الموديلات المجانية"
            >
              <RefreshCw size={12} />
            </button>
          </div>

          <div className="model-picker-list">
            {enabled.map((p) => {
              const selected = !isOrchMode && pinnedProfile?.id === p.id
              const isCli = p.preset.startsWith('cli_')
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`model-picker-row ${selected ? 'selected' : ''}`}
                  onClick={() => {
                    onSelectManualProfile(p.id)
                    setOpen(false)
                    setOrchSubOpen(false)
                  }}
                >
                  <span className="model-picker-row-main">
                    <bdi dir="ltr">{shortModelName(p)}</bdi>
                    {isCli && <span className="badge-cli">حساب</span>}
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                    <span style={{ fontSize: 10.5, color: 'var(--muted)' }}>{p.label}</span>
                    {selected && <Check size={13} style={{ color: 'var(--primary)' }} />}
                  </span>
                </button>
              )
            })}
          </div>

          <div className="model-picker-divider" />

          <div
            className="model-picker-orch-wrap"
            onMouseEnter={() => setOrchSubOpen(true)}
          >
            <button
              type="button"
              className={`model-picker-row ${isOrchMode ? 'selected' : ''}`}
              onClick={() => setOrchSubOpen((v) => !v)}
            >
              <span className="model-picker-row-main">
                <Sparkles size={13} style={{ color: 'var(--primary)' }} />
                <span>Orchestrator</span>
                <span className="badge-new">New</span>
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                <span style={{ fontSize: 10.5, color: 'var(--muted)', maxWidth: 96, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {chosenOrch ? shortModelName(chosenOrch) : 'تلقائي'}
                </span>
                {isOrchMode && <Check size={13} style={{ color: 'var(--primary)' }} />}
                <ChevronLeft size={13} style={{ color: 'var(--muted)' }} />
              </span>
            </button>

            {orchSubOpen && (
              <div className="model-picker-submenu">
                <div className="model-picker-head">
                  <span>اختر موديل الأوركستريتور / المخطط</span>
                </div>
                <button
                  type="button"
                  className={`model-picker-row ${isOrchMode && !orchestratorProfileId ? 'selected' : ''}`}
                  onClick={() => {
                    onSelectOrchestrator(undefined, routingMode === 'plan_execute')
                    setOpen(false)
                    setOrchSubOpen(false)
                  }}
                >
                  <span className="model-picker-row-main">⚡ تلقائي ذكي (أفضل موديل)</span>
                  {isOrchMode && !orchestratorProfileId && <Check size={13} style={{ color: 'var(--primary)' }} />}
                </button>
                {enabled.map((p) => {
                  const sel = isOrchMode && orchestratorProfileId === p.id
                  return (
                    <button
                      key={`orch-${p.id}`}
                      type="button"
                      className={`model-picker-row ${sel ? 'selected' : ''}`}
                      onClick={() => {
                        onSelectOrchestrator(p.id, routingMode === 'plan_execute')
                        setOpen(false)
                        setOrchSubOpen(false)
                      }}
                    >
                      <span className="model-picker-row-main">
                        <bdi dir="ltr">{shortModelName(p)}</bdi>
                      </span>
                      {sel && <Check size={13} style={{ color: 'var(--primary)' }} />}
                    </button>
                  )
                })}
                <div className="model-picker-divider" />
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '5px 8px',
                    fontSize: 12,
                    cursor: 'pointer',
                    color: 'var(--text)'
                  }}
                >
                  <input
                    type="checkbox"
                    checked={routingMode === 'plan_execute'}
                    onChange={(e) => onSelectOrchestrator(orchestratorProfileId, e.target.checked)}
                  />
                  <span>🧠 خطة ← تنفيذ (Plan → Execute)</span>
                </label>
              </div>
            )}
          </div>

          <div className="model-picker-divider" />

          <div className="effort-row">
            <span>الجهد (Effort)</span>
            <div className="effort-pills">
              {(['low', 'medium', 'high'] as EffortLevel[]).map((lvl) => (
                <button
                  key={lvl}
                  type="button"
                  className={`effort-pill ${effort === lvl ? 'active' : ''}`}
                  onClick={() => onChangeEffort(lvl)}
                >
                  {effortLabel(lvl)}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
