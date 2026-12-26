import { ArrowDown, ArrowUp, CheckCircle2, ExternalLink, ListFilter, LogIn, Mic, Plus, RefreshCw, Trash2, X, XCircle } from 'lucide-react'
import { useCallback, useEffect, useState, type ReactElement } from 'react'
import { harnessClient } from '../lib/harness-client'
import { getUiStrings, type UiLang } from '../lib/i18n'
import { BackupTab } from './BackupTab'
import { CapabilitiesTab } from './CapabilitiesTab'
import {
  PRESET_META,
  type CliEngineStatus,
  type ProviderModelEntry,
  type ProviderPreset,
  type ProviderRole,
  type ProviderTestResult,
  type PublicProviderState,
  type SaveProfileInput
} from '../types'

interface DraftProfile extends SaveProfileInput {
  hasKey: boolean
  keyHint: string
}

interface SettingsModalProps {
  initial: PublicProviderState
  lang: UiLang
  onChangeLang: (lang: UiLang) => void
  onSaved: (next: PublicProviderState) => void
  onClose: () => void
}

const PRESET_LIST: ProviderPreset[] = [
  'cli_claude',
  'cli_codex',
  'cli_gemini',
  'gemini',
  'openrouter',
  'apinex',
  'nvidia',
  'deepseek',
  'openai',
  'anthropic',
  'ollama',
  'custom'
]

interface FetchedModelState {
  loading: boolean
  entries: ProviderModelEntry[]
  tier: 'all' | 'free' | 'paid'
  filter: string
  error?: string
}

export function SettingsModal({ initial, lang, onChangeLang, onSaved, onClose }: SettingsModalProps): ReactElement {
  const s = getUiStrings(lang)
  const [profiles, setProfiles] = useState<DraftProfile[]>(() =>
    initial.profiles.map((p) => ({
      id: p.id,
      label: p.label,
      preset: p.preset,
      baseURL: p.baseURL,
      model: p.model,
      enabled: p.enabled,
      autoPool: Boolean(p.autoPool),
      role: p.role ?? 'auto',
      ...(p.costTier ? { costTier: p.costTier } : {}),
      systemRole: p.systemRole,
      streaming: p.streaming,
      nativeTools: p.nativeTools,
      apiKey: '',
      hasKey: p.hasKey,
      keyHint: p.keyHint
    }))
  )
  const [activeId, setActiveId] = useState<string | undefined>(initial.activeId ?? initial.profiles[0]?.id)
  const [testing, setTesting] = useState<Record<string, boolean>>({})
  const [testResults, setTestResults] = useState<Record<string, ProviderTestResult>>({})
  const [fetchedModels, setFetchedModels] = useState<Record<string, FetchedModelState>>({})
  const [saving, setSaving] = useState(false)
  const [tab, setTab] = useState<'providers' | 'capabilities' | 'backup'>('providers')
  const [saveMsg, setSaveMsg] = useState('')
  const [cliEngines, setCliEngines] = useState<CliEngineStatus[]>([])
  const [cliMsg, setCliMsg] = useState('')
  const [isDirty, setIsDirty] = useState(false)

  const handleRequestClose = (): void => {
    if (isDirty && !saving && !window.confirm(s.confirmUnsavedClose)) return
    onClose()
  }

  const refreshCli = useCallback(async () => {
    try {
      const list = await harnessClient.getCliStatuses()
      setCliEngines(list)
      setProfiles((prev) => {
        const next = [...prev]
        let added = false
        for (const eng of list) {
          if (!eng.installed || !eng.loggedInHint) continue
          if (eng.kind === 'gemini') continue
          if (next.some((p) => p.preset === eng.preset)) continue
          next.unshift({
            id: `__cli_${eng.kind}__`,
            label: eng.label,
            preset: eng.preset,
            baseURL: 'local-cli',
            model: eng.defaultModel,
            enabled: true,
            autoPool: false,
            role: 'planning',
            apiKey: '',
            hasKey: false,
            keyHint: ''
          })
          added = true
        }
        return added ? next : prev
      })
    } catch {
      /* ignore if harness not ready */
    }
  }, [])

  useEffect(() => {
    void refreshCli()
  }, [refreshCli])

  const loginCli = async (kind: 'claude' | 'codex' | 'gemini'): Promise<void> => {
    setCliMsg('')
    const res = await harnessClient.launchCliLogin(kind)
    setCliMsg(res.message)
  }

  const addCliProfile = (eng: CliEngineStatus): void => {
    const existing = profiles.find((p) => p.preset === eng.preset)
    if (existing) {
      setActiveId(existing.id)
      setIsDirty(true)
      setCliMsg(s.cliAlreadyAdded(eng.label))
      return
    }
    const id = `${eng.preset}-${Date.now().toString(36)}`
    setProfiles((prev) => [
      {
        id,
        label: eng.label,
        preset: eng.preset,
        baseURL: 'local-cli',
        model: eng.defaultModel,
        enabled: true,
        autoPool: false,
        role: eng.kind === 'gemini' ? 'fast' : 'planning',
        apiKey: '',
        hasKey: false,
        keyHint: ''
      },
      ...prev
    ])
    setActiveId(id)
    setIsDirty(true)
    setCliMsg(s.cliAddedMsg(eng.label))
  }

  const addPreset = (preset: ProviderPreset): void => {
    const cliMatch = cliEngines.find((e) => e.preset === preset)
    if (cliMatch) {
      addCliProfile(cliMatch)
      return
    }
    const meta = PRESET_META[preset]
    const id = `${preset}-${Date.now().toString(36)}`
    const next: DraftProfile = {
      id,
      label: meta.label,
      preset,
      baseURL: meta.baseURL,
      model: meta.defaultModel,
      enabled: true,
      autoPool: preset === 'apinex' || preset === 'nvidia' || preset === 'openrouter' || preset === 'custom',
      role: 'auto',
      apiKey: '',
      hasKey: false,
      keyHint: ''
    }
    setProfiles((prev) => [...prev, next])
    setIsDirty(true)
    if (!activeId) setActiveId(id)
  }

  const update = (id: string, patch: Partial<DraftProfile>): void => {
    setIsDirty(true)
    setProfiles((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)))
  }

  const remove = (id: string): void => {
    setIsDirty(true)
    setProfiles((prev) => {
      const next = prev.filter((p) => p.id !== id)
      if (activeId === id) setActiveId(next[0]?.id)
      return next
    })
  }

  const move = (idx: number, dir: -1 | 1): void => {
    setIsDirty(true)
    setProfiles((prev) => {
      const target = idx + dir
      if (target < 0 || target >= prev.length) return prev
      const copy = [...prev]
      const [item] = copy.splice(idx, 1)
      copy.splice(target, 0, item)
      return copy
    })
  }

  const runTest = async (p: DraftProfile): Promise<void> => {
    setTesting((t) => ({ ...t, [p.id]: true }))
    setTestResults((r) => {
      const copy = { ...r }
      delete copy[p.id]
      return copy
    })
    try {
      const res = await harnessClient.testProvider({
        id: p.id,
        label: p.label,
        preset: p.preset,
        baseURL: p.baseURL,
        apiKey: p.apiKey ?? '',
        model: p.model,
        enabled: p.enabled,
        systemRole: p.systemRole
      })
      setTestResults((r) => ({ ...r, [p.id]: res }))
    } catch (err) {
      setTestResults((r) => ({
        ...r,
        [p.id]: { ok: false, latencyMs: 0, error: err instanceof Error ? err.message : String(err) }
      }))
    } finally {
      setTesting((t) => ({ ...t, [p.id]: false }))
    }
  }

  const fetchModels = async (p: DraftProfile): Promise<void> => {
    setFetchedModels((prev) => ({
      ...prev,
      [p.id]: {
        loading: true,
        entries: prev[p.id]?.entries ?? [],
        tier: prev[p.id]?.tier ?? 'all',
        filter: ''
      }
    }))
    try {
      const res = await harnessClient.listProviderModels({
        id: p.id,
        label: p.label,
        preset: p.preset,
        baseURL: p.baseURL,
        apiKey: p.apiKey ?? '',
        model: p.model,
        enabled: p.enabled
      })
      const entries: ProviderModelEntry[] =
        res.entries && res.entries.length > 0
          ? res.entries
          : res.models.map((id) => ({ id, isFree: /:free$|^free\//i.test(id) || id === 'openrouter/free' }))
      if (res.ok && entries.length > 0) {
        if (!p.model.trim()) {
          update(p.id, { model: entries[0].id })
        }
        const hasFree = entries.some((e) => e.isFree)
        const hasPaid = entries.some((e) => !e.isFree)
        setFetchedModels((prev) => ({
          ...prev,
          [p.id]: {
            loading: false,
            entries,
            tier: hasFree && hasPaid ? 'free' : 'all',
            filter: ''
          }
        }))
      } else {
        setFetchedModels((prev) => ({
          ...prev,
          [p.id]: {
            loading: false,
            entries: [],
            tier: 'all',
            filter: '',
            error: res.error ?? s.noModelsFound
          }
        }))
      }
    } catch (err) {
      setFetchedModels((prev) => ({
        ...prev,
        [p.id]: {
          loading: false,
          entries: [],
          tier: 'all',
          filter: '',
          error: err instanceof Error ? err.message : String(err)
        }
      }))
    }
  }

  const handleSave = async (): Promise<void> => {
    setSaving(true)
    setSaveMsg('')
    try {
      const payload: SaveProfileInput[] = profiles.map(({ hasKey: _h, keyHint: _k, ...rest }) => rest)
      const saved = await window.altoClean.saveProviders({ activeId, profiles: payload })
      onSaved(saved)
      setIsDirty(false)
      setSaveMsg(s.savedSynced)
      setTimeout(() => onClose(), 350)
    } catch (err) {
      setSaveMsg(s.saveFail(err instanceof Error ? err.message : String(err)))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={handleRequestClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>{s.settingsTitle}</h3>
          <button className="btn-icon" onClick={handleRequestClose}>
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          <div className="cap-tabs">
            <button type="button" className={`tab-btn ${tab === 'providers' ? 'active' : ''}`} onClick={() => setTab('providers')}>
              {s.providersTab}
            </button>
            <button type="button" className={`tab-btn ${tab === 'capabilities' ? 'active' : ''}`} onClick={() => setTab('capabilities')}>
              {s.capTab}
            </button>
            <button type="button" className={`tab-btn ${tab === 'backup' ? 'active' : ''}`} onClick={() => setTab('backup')}>
              {s.backupTab}
            </button>
          </div>
          {tab === 'capabilities' && <CapabilitiesTab lang={lang} />}
          {tab === 'backup' && <BackupTab lang={lang} />}
          {tab === 'providers' && (
            <>
          <div className="auto-learn-bar">
            <strong style={{ fontSize: 13 }}>{s.uiLanguage}</strong>
            <div style={{ display: 'inline-flex', gap: 6 }}>
              <button
                type="button"
                className={`tier-pill ${lang === 'ar' ? 'active' : ''}`}
                onClick={() => onChangeLang('ar')}
              >
                العربية (RTL)
              </button>
              <button
                type="button"
                className={`tier-pill ${lang === 'en' ? 'active' : ''}`}
                onClick={() => onChangeLang('en')}
              >
                English (LTR)
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ fontSize: 12, color: 'var(--muted)' }}>
              {s.personalAccountsSub}
            </div>
            <button type="button" className="btn btn-sm" onClick={() => void refreshCli()}>
              <RefreshCw size={12} />
              {s.refreshStatus}
            </button>
          </div>
          {cliMsg && <div style={{ fontSize: 12, color: 'var(--teal)' }}>{cliMsg}</div>}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 8,
              padding: '9px 12px',
              borderRadius: 10,
              background: 'rgba(0, 180, 216, 0.08)',
              border: '1px solid rgba(0, 180, 216, 0.3)',
              fontSize: 12
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Mic size={14} style={{ color: 'var(--teal)' }} />
              <span>
                <strong>{s.googleVoiceTitle}</strong> {s.googleVoiceDesc}
              </span>
            </span>
            <button
              type="button"
              className="btn btn-teal btn-sm"
              onClick={() => void window.altoClean.openExternal('https://aistudio.google.com/apikey')}
            >
              <ExternalLink size={12} />
              {s.googleFreeKeyBtn}
            </button>
          </div>

          <div style={{ fontSize: 12, color: 'var(--muted)' }}>
            {s.addApiProviderHint}
          </div>

          <div className="preset-row">
            {PRESET_LIST.map((preset) => (
              <button key={preset} className="btn btn-sm" onClick={() => addPreset(preset)}>
                <Plus size={13} />
                {PRESET_META[preset].label}
              </button>
            ))}
          </div>

          {profiles.length === 0 ? (
            <div style={{ padding: 20, textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>
              {s.pickProviderToStart}
            </div>
          ) : (
            profiles.map((p, idx) => {
              const meta = PRESET_META[p.preset]
              const tr = testResults[p.id]
              const isPrimary = activeId === p.id
              const isCli = p.preset.startsWith('cli_')
              const cliEng = isCli ? cliEngines.find((e) => e.preset === p.preset) : undefined
              return (
                <div key={p.id} className={`profile-card ${isPrimary ? 'active-card' : ''}`}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <input
                        type="radio"
                        name="activeProvider"
                        checked={isPrimary}
                        onChange={() => {
                          setIsDirty(true)
                          setActiveId(p.id)
                        }}
                        title={s.primaryRadioTitle}
                      />
                      <strong>{p.label || meta.label}</strong>
                      {isPrimary && <span className="chip" style={{ fontSize: 11, padding: '2px 8px' }}>{s.primaryBadge}</span>}
                      {isCli && cliEng && (
                        <span
                          className="chip"
                          style={{
                            fontSize: 10.5,
                            padding: '2px 7px',
                            color: !cliEng.installed
                              ? 'var(--danger)'
                              : cliEng.proxyUnreachable
                                ? 'var(--warn)'
                                : cliEng.loggedInHint
                                  ? 'var(--ok)'
                                  : 'var(--gold)'
                          }}
                        >
                          {!cliEng.installed
                            ? s.cliNotInstalled
                            : cliEng.proxyUnreachable
                              ? s.cliProxyClosedBadge
                              : cliEng.loggedInHint
                                ? s.cliConnected
                                : s.cliNeedsLogin}
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      <label style={{ fontSize: 12, color: 'var(--muted)', display: 'flex', alignItems: 'center', gap: 4, marginInlineEnd: 8 }}>
                        <input
                          type="checkbox"
                          checked={p.enabled}
                          onChange={(e) => update(p.id, { enabled: e.target.checked })}
                        />
                        {s.enabled}
                      </label>
                      <button className="btn-icon" onClick={() => move(idx, -1)} disabled={idx === 0} title={s.moveUp}>
                        <ArrowUp size={14} />
                      </button>
                      <button className="btn-icon" onClick={() => move(idx, 1)} disabled={idx === profiles.length - 1} title={s.moveDown}>
                        <ArrowDown size={14} />
                      </button>
                      <button className="btn-icon" onClick={() => remove(p.id)} title={s.delete}>
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>

                  <div className="field-grid">
                    <div className="field">
                      <label>{s.nameLabel}</label>
                      <input value={p.label} onChange={(e) => update(p.id, { label: e.target.value })} />
                    </div>
                    <div className="field">
                      <label>Model ID</label>
                      <input
                        className="ltr"
                        value={p.model}
                        placeholder={meta.defaultModel}
                        onChange={(e) => update(p.id, { model: e.target.value })}
                      />
                        {(p.preset === 'gemini' || p.preset === 'custom') && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 2 }}>
                            {p.preset === 'gemini' && (
                              <div style={{ fontSize: 11, color: 'var(--teal)', lineHeight: 1.45 }}>
                                {s.geminiApiCardNote}
                              </div>
                            )}
                            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
                              <span style={{ color: 'var(--muted)' }}>{s.costTierLabel}:</span>
                              <select
                                className="model-select"
                                style={{ width: 'auto', padding: '2px 8px', fontSize: 11 }}
                                value={p.costTier ?? (p.preset === 'gemini' ? 'free' : 'paid_key')}
                                onChange={(e) =>
                                  update(p.id, { costTier: e.target.value as 'free' | 'paid_key' })
                                }
                              >
                                <option value="free">{s.costTierFree}</option>
                                <option value="paid_key">{s.costTierPaid}</option>
                              </select>
                            </label>
                          </div>
                        )}
                        {fetchedModels[p.id] && fetchedModels[p.id].entries.length > 0 && (() => {
                        const fm = fetchedModels[p.id]
                        const isGeminiKey = p.preset === 'gemini'
                        const isAccountOnly = p.preset.startsWith('cli_')
                        const freeCount = fm.entries.filter((e) => e.isFree).length
                        const paidCount = fm.entries.length - freeCount
                        const byTier =
                          isGeminiKey || isAccountOnly
                            ? fm.entries
                            : fm.tier === 'free'
                              ? fm.entries.filter((e) => e.isFree)
                              : fm.tier === 'paid'
                                ? fm.entries.filter((e) => !e.isFree)
                                : fm.entries
                        const needle = fm.filter.trim().toLowerCase()
                        const visible = needle
                          ? byTier.filter(
                              (m) =>
                                m.id.toLowerCase().includes(needle) ||
                                (m.displayName ?? '').toLowerCase().includes(needle)
                            )
                          : byTier
                        return (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: 4 }}>
                            {isGeminiKey || isAccountOnly ? (
                              <div className="tier-row">
                                <span className="tier-pill active">
                                  {isAccountOnly ? s.personalAccountBadge : s.apiKeyFreeBadge} ({fm.entries.length})
                                </span>
                                <span style={{ fontSize: 10.5, color: 'var(--muted)' }}>
                                  {s.modelVersionsNote}
                                </span>
                              </div>
                            ) : (
                              <div className="tier-row">
                                <button
                                  type="button"
                                  className={`tier-pill ${fm.tier === 'free' ? 'active' : ''}`}
                                  onClick={() =>
                                    setFetchedModels((prev) => ({
                                      ...prev,
                                      [p.id]: { ...prev[p.id], tier: 'free' }
                                    }))
                                  }
                                >
                                  {s.freeOnlyBadge} ({freeCount})
                                </button>
                                <button
                                  type="button"
                                  className={`tier-pill ${fm.tier === 'paid' ? 'active' : ''}`}
                                  onClick={() =>
                                    setFetchedModels((prev) => ({
                                      ...prev,
                                      [p.id]: { ...prev[p.id], tier: 'paid' }
                                    }))
                                  }
                                >
                                  {s.paidLabel} ({paidCount})
                                </button>
                                <button
                                  type="button"
                                  className={`tier-pill ${fm.tier === 'all' ? 'active' : ''}`}
                                  onClick={() =>
                                    setFetchedModels((prev) => ({
                                      ...prev,
                                      [p.id]: { ...prev[p.id], tier: 'all' }
                                    }))
                                  }
                                >
                                  {s.allLabel} ({fm.entries.length})
                                </button>
                              </div>
                            )}
                            {byTier.length > 12 && (
                              <input
                                className="ltr"
                                style={{ fontSize: 11, padding: '4px 8px' }}
                                value={fm.filter}
                                placeholder={`${s.searchModels} (${byTier.length})`}
                                onChange={(e) =>
                                  setFetchedModels((prev) => ({
                                    ...prev,
                                    [p.id]: { ...prev[p.id], filter: e.target.value }
                                  }))
                                }
                              />
                            )}
                            <select
                              className="model-select ltr"
                              value={visible.some((e) => e.id === p.model) ? p.model : ''}
                              onChange={(e) => {
                                if (e.target.value) update(p.id, { model: e.target.value })
                              }}
                            >
                              <option value="">{s.chooseFromModels(visible.length)}</option>
                              {visible.map((m) => {
                                const display = m.displayName && m.displayName !== m.id ? `${m.displayName} (${m.id})` : m.id
                                return (
                                  <option key={m.id} value={m.id}>
                                    {!isGeminiKey && !isAccountOnly && m.isFree ? `🆓 ${display}` : display}
                                  </option>
                                )
                              })}
                            </select>
                          </div>
                        )
                      })()}
                      {fetchedModels[p.id]?.error && (
                        <span className="test-err" style={{ marginTop: 4, minWidth: 0 }}>
                          {fetchedModels[p.id].error}
                        </span>
                      )}
                    </div>
                    {!p.preset.startsWith('cli_') && (
                      <div className="field">
                        <label>Base URL</label>
                        <input
                          className="ltr"
                          value={p.baseURL}
                          placeholder={
                            p.preset === 'custom'
                              ? s.customBaseUrlPlaceholder
                              : meta.baseURL
                          }
                          onChange={(e) => update(p.id, { baseURL: e.target.value })}
                        />
                      </div>
                    )}
                    {!p.preset.startsWith('cli_') && (
                      <div className="field">
                        <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                          <span>API Key {p.hasKey ? `(${p.keyHint})` : ''}</span>
                          {p.hasKey && (
                            <button
                              type="button"
                              className="btn-icon"
                              style={{ fontSize: 10.5, color: 'var(--danger)', padding: '0 4px' }}
                              title={s.clearKey}
                              onClick={() => update(p.id, { apiKey: '', clearKey: true, hasKey: false, keyHint: '' })}
                            >
                              {s.clearKey}
                            </button>
                          )}
                        </label>
                        <input
                          className="ltr"
                          type="password"
                          value={p.apiKey ?? ''}
                          placeholder={p.hasKey ? s.keepKeyPlaceholder : meta.placeholder}
                          onChange={(e) => update(p.id, { apiKey: e.target.value, clearKey: false })}
                        />
                      </div>
                    )}
                  </div>

                  <div className="profile-orch-row">
                    <label className="orch-check">
                      <input
                        type="checkbox"
                        checked={Boolean(p.autoPool)}
                        onChange={(e) => update(p.id, { autoPool: e.target.checked })}
                      />
                      <span>{s.autoPoolLabel}</span>
                    </label>
                    <label className="orch-role">
                      <span>{s.orchRoleLabel}</span>
                      <select
                        className="model-select"
                        style={{ width: 'auto', padding: '3px 8px' }}
                        value={p.role ?? 'auto'}
                        onChange={(e) => update(p.id, { role: e.target.value as ProviderRole })}
                      >
                        <option value="auto">{s.roleAuto}</option>
                        <option value="fast">{s.roleFast}</option>
                        <option value="coding">{s.roleCoding}</option>
                        <option value="planning">{s.rolePlanning}</option>
                      </select>
                    </label>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
                    <div style={{ display: 'flex', alignItems: 'flex-start', flexWrap: 'wrap', gap: 8, width: '100%' }}>
                      <button className="btn btn-sm" disabled={testing[p.id]} onClick={() => void runTest(p)}>
                        {testing[p.id] ? s.testingBtn : s.testConnBtn}
                      </button>
                      <button
                        className="btn btn-sm"
                        disabled={fetchedModels[p.id]?.loading}
                        onClick={() => void fetchModels(p)}
                      >
                        <ListFilter size={13} />
                        {fetchedModels[p.id]?.loading ? s.fetchingModelsBtn : s.fetchModelsBtn}
                      </button>
                      {isCli && cliEng && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={!cliEng.installed}
                          onClick={() => void loginCli(cliEng.kind)}
                        >
                          <LogIn size={12} />
                          {s.loginBtn}
                        </button>
                      )}
                      {tr &&
                        (tr.ok ? (
                          <span className="test-ok" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <CheckCircle2 size={14} /> {s.connOk(tr.latencyMs)}{tr.reply ? ` — "${tr.reply}"` : ''}
                          </span>
                        ) : (
                          <span className="test-err" style={{ display: 'inline-flex', alignItems: 'flex-start', gap: 6 }}>
                            <XCircle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                            <span>
                              {tr.status ? `${tr.status} ` : ''}{tr.code ?? ''} {tr.error ?? s.connFail}
                            </span>
                          </span>
                        ))}
                    </div>
                  </div>
                </div>
              )
            })
          )}
            </>
          )}
        </div>

        <div className="modal-foot">
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>{saveMsg}</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn" onClick={handleRequestClose}>
              {s.close}
            </button>
            <button className="btn btn-primary" disabled={saving} onClick={() => void handleSave()}>
              {saving ? s.saving : s.saveSync}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
