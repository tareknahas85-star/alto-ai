import { Brain, Check, ChevronDown, ChevronLeft, RefreshCw, Sparkles } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { getUiStrings, type UiLang } from '../lib/i18n'
import type { EffortLevel, ModelCatalogGroup, ModelTarget, PublicProviderProfile, RoutingMode } from '../types'

interface ModelPickerProps {
  profiles: PublicProviderProfile[]
  catalog: ModelCatalogGroup[]
  selectedModel: ModelTarget | null
  routingMode: RoutingMode
  orchestratorTarget: ModelTarget | null
  effort: EffortLevel
  lang: UiLang
  disabled?: boolean
  poolRefreshing?: boolean
  onSelectManualModel: (target: ModelTarget) => void
  onSelectOrchestrator: (target: ModelTarget | null, planExecute: boolean) => void
  onChangeEffort: (effort: EffortLevel) => void
  onRefreshCatalog: () => void
  onOpenSettings: () => void
}

function effortLabel(e: EffortLevel): string {
  if (e === 'low') return 'Low'
  if (e === 'high') return 'High'
  return 'Medium'
}

function shortId(id: string): string {
  return id.length > 28 ? `${id.slice(0, 26)}…` : id
}

export function ModelPicker({
  profiles,
  catalog,
  selectedModel,
  routingMode,
  orchestratorTarget,
  effort,
  lang,
  disabled,
  poolRefreshing,
  onSelectManualModel,
  onSelectOrchestrator,
  onChangeEffort,
  onRefreshCatalog,
  onOpenSettings
}: ModelPickerProps): ReactElement {
  const s = getUiStrings(lang)
  const [open, setOpen] = useState(false)
  const [orchSubOpen, setOrchSubOpen] = useState(false)
  const [query, setQuery] = useState('')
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

  // Use live catalog groups if loaded; fall back cleanly to enabled profiles.
  const effectiveGroups: ModelCatalogGroup[] = useMemo(() => {
    if (catalog.length > 0) return catalog
    return profiles
      .filter((p) => p.enabled && (p.model.trim() || p.autoPool))
      .map((p) => ({
        providerId: p.id,
        providerLabel: p.label,
        preset: p.preset,
        isCli: p.preset.startsWith('cli_'),
        freeOnly: p.preset === 'apinex' || p.preset === 'openrouter' || p.preset === 'gemini' || p.preset === 'nvidia',
        models: p.model.trim() ? [{ id: p.model.trim(), isFree: true }] : []
      }))
      .filter((g) => g.models.length > 0)
  }, [catalog, profiles])

  const totalModels = useMemo(
    () => effectiveGroups.reduce((sum, g) => sum + g.models.length, 0),
    [effectiveGroups]
  )

  const filteredGroups = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return effectiveGroups
    return effectiveGroups
      .map((g) => ({
        ...g,
        models: g.models.filter(
          (m) =>
            m.id.toLowerCase().includes(q) ||
            (m.displayName ?? '').toLowerCase().includes(q) ||
            g.providerLabel.toLowerCase().includes(q)
        )
      }))
      .filter((g) => g.models.length > 0)
  }, [effectiveGroups, query])

  const isOrchMode = routingMode === 'auto' || routingMode === 'plan_execute'
  const firstAvailable = effectiveGroups[0]?.models[0]
    ? { providerId: effectiveGroups[0].providerId, modelId: effectiveGroups[0].models[0].id }
    : null
  const activeManual = selectedModel ?? firstAvailable

  const triggerText =
    totalModels === 0
      ? s.noProviderShort
      : isOrchMode
        ? `${routingMode === 'plan_execute' ? s.planExecLabel : 'Orchestrator'} · ${orchestratorTarget ? shortId(orchestratorTarget.modelId) : s.autoShort}`
        : activeManual
          ? shortId(activeManual.modelId)
          : s.chooseModel

  return (
    <div className="model-picker-wrap" ref={wrapRef}>
      <button
        type="button"
        className="model-picker-trigger"
        disabled={disabled}
        onClick={() => {
          if (totalModels === 0) {
            onOpenSettings()
            return
          }
          setOpen((v) => !v)
          setOrchSubOpen(false)
        }}
        title={s.pickerTriggerTitle}
      >
        {routingMode === 'plan_execute' ? (
          <Brain size={13} style={{ color: 'var(--teal)', flexShrink: 0 }} />
        ) : isOrchMode ? (
          <Sparkles size={13} style={{ color: 'var(--primary)', flexShrink: 0 }} />
        ) : (
          <span className={`dot ${totalModels > 0 ? 'dot-ok' : 'dot-err'}`} />
        )}
        <span className="model-picker-trigger-label" dir="auto">
          {triggerText}
        </span>
        {totalModels > 0 && <span className="model-picker-effort">{effortLabel(effort)}</span>}
        <ChevronDown size={13} style={{ color: 'var(--muted)', flexShrink: 0 }} />
      </button>

      {open && totalModels > 0 && (
        <div className="model-picker-menu">
          <div className="model-picker-head">
            <span>{s.modelsCount(totalModels)}</span>
            <button
              type="button"
              className="btn-icon"
              style={{ padding: 2 }}
              disabled={poolRefreshing}
              onClick={onRefreshCatalog}
              title={s.refreshModelsTitle}
            >
              <RefreshCw size={12} />
            </button>
          </div>

          {totalModels > 8 && (
            <input
              className="model-picker-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={s.searchModels}
            />
          )}

          <div className="model-picker-list">
            {filteredGroups.map((group) => (
              <div key={group.providerId}>
                <div className="model-picker-group-head">
                  <span>{group.providerLabel}</span>
                  <span>
                    {group.isCli
                      ? s.personalAccountBadge
                      : group.preset === 'gemini'
                        ? s.apiKeyBadge
                        : group.freeOnly
                          ? s.freeOnlyBadge
                          : `${group.models.length}`}
                  </span>
                </div>
                {group.models.map((m) => {
                  const isSel =
                    !isOrchMode &&
                    activeManual?.providerId === group.providerId &&
                    activeManual?.modelId === m.id
                  const label = m.displayName?.trim() || shortId(m.id)
                  return (
                    <button
                      key={`${group.providerId}:${m.id}`}
                      type="button"
                      className={`model-picker-row ${isSel ? 'selected' : ''}`}
                      onClick={() => {
                        onSelectManualModel({ providerId: group.providerId, modelId: m.id })
                        setOpen(false)
                        setOrchSubOpen(false)
                      }}
                      title={m.id}
                    >
                      <span className="model-picker-row-main">
                        <bdi dir="ltr">{shortId(label)}</bdi>
                        {group.isCli && <span className="badge-cli">{s.accountBadge}</span>}
                        {group.preset === 'gemini' && !group.isCli && (
                          <span className="badge-cli" style={{ color: 'var(--teal)' }}>API</span>
                        )}
                      </span>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                        {m.isFree && !group.isCli && group.preset !== 'gemini' && (
                          <span style={{ fontSize: 10 }}>🆓</span>
                        )}
                        {isSel && <Check size={13} style={{ color: 'var(--primary)' }} />}
                      </span>
                    </button>
                  )
                })}
              </div>
            ))}
          </div>

          <div className="model-picker-divider" />

          <div className="model-picker-orch-wrap" onMouseEnter={() => setOrchSubOpen(true)}>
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
                <span style={{ fontSize: 10.5, color: 'var(--muted)', maxWidth: 100, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {orchestratorTarget ? shortId(orchestratorTarget.modelId) : s.autoShort}
                </span>
                {isOrchMode && <Check size={13} style={{ color: 'var(--primary)' }} />}
                <ChevronLeft size={13} style={{ color: 'var(--muted)' }} />
              </span>
            </button>

            {orchSubOpen && (
              <div className="model-picker-submenu">
                <div className="model-picker-head">
                  <span>{s.chooseOrchModel}</span>
                </div>
                <div className="model-picker-list" style={{ maxHeight: 240 }}>
                  <button
                    type="button"
                    className={`model-picker-row ${isOrchMode && !orchestratorTarget ? 'selected' : ''}`}
                    onClick={() => {
                      onSelectOrchestrator(null, routingMode === 'plan_execute')
                      setOpen(false)
                      setOrchSubOpen(false)
                    }}
                  >
                    <span className="model-picker-row-main">{s.autoSmartBest}</span>
                    {isOrchMode && !orchestratorTarget && <Check size={13} style={{ color: 'var(--primary)' }} />}
                  </button>
                  {effectiveGroups.map((group) => (
                    <div key={`orch-${group.providerId}`}>
                      <div className="model-picker-group-head">
                        <span>{group.providerLabel}</span>
                      </div>
                      {group.models.map((m) => {
                        const sel =
                          isOrchMode &&
                          orchestratorTarget?.providerId === group.providerId &&
                          orchestratorTarget?.modelId === m.id
                        const label = m.displayName?.trim() || shortId(m.id)
                        return (
                          <button
                            key={`orch-${group.providerId}:${m.id}`}
                            type="button"
                            className={`model-picker-row ${sel ? 'selected' : ''}`}
                            onClick={() => {
                              onSelectOrchestrator({ providerId: group.providerId, modelId: m.id }, routingMode === 'plan_execute')
                              setOpen(false)
                              setOrchSubOpen(false)
                            }}
                            title={m.id}
                          >
                            <span className="model-picker-row-main">
                              <bdi dir="ltr">{shortId(label)}</bdi>
                            </span>
                            {sel && <Check size={13} style={{ color: 'var(--primary)' }} />}
                          </button>
                        )
                      })}
                    </div>
                  ))}
                </div>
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
                    onChange={(e) => onSelectOrchestrator(orchestratorTarget, e.target.checked)}
                  />
                  <span>{s.planExecute}</span>
                </label>
              </div>
            )}
          </div>

          <div className="model-picker-divider" />

          <div className="effort-row">
            <span>{s.effort}</span>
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
