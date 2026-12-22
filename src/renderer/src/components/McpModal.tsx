import {
  Briefcase,
  CheckCircle2,
  ExternalLink,
  GitBranch,
  Globe,
  Plug,
  PlugZap,
  Plus,
  Sparkles,
  Trash2,
  Wrench,
  X
} from 'lucide-react'
import { useCallback, useEffect, useState, type ReactElement } from 'react'
import { harnessClient } from '../lib/harness-client'
import { getUiStrings, type UiLang } from '../lib/i18n'
import type { ConnectorStatus, McpServerInput, McpServerStatus } from '../types'

interface DraftServer {
  id: string
  name: string
  command: string
  argsText: string
  cwd: string
  envText: string
  envKeys: string[]
  enabled: boolean
  status: McpServerStatus['status']
  toolCount: number
  tools: McpServerStatus['tools']
  error?: string
}

interface McpModalProps {
  initial: McpServerStatus[]
  activeMcpIds: string[]
  lang: UiLang
  onEnableMcpId: (id: string) => void
  onDisableMcpId: (id: string) => void
  onUpdated: (next: McpServerStatus[]) => void
  onClose: () => void
}

const TEMPLATES: Array<{ label: string; name: string; command: string; args: string[] }> = [
  {
    label: 'Custom stdio',
    name: 'Custom MCP',
    command: 'node',
    args: ['server.mjs']
  },
  {
    label: 'Filesystem MCP',
    name: 'Filesystem',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', 'C:\\path\\to\\folder']
  },
  {
    label: 'Memory MCP',
    name: 'Memory',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory']
  },
  {
    label: 'Fetch MCP',
    name: 'Fetch',
    command: 'uvx',
    args: ['mcp-server-fetch']
  }
]

function isConnectorServerId(id: string): boolean {
  return id.startsWith('connector_')
}

function parseEnvText(text: string): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const k = trimmed.slice(0, eq).trim()
    const v = trimmed.slice(eq + 1).trim()
    if (k) out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function splitArgs(raw: string): string[] {
  const tokens: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3])
  }
  return tokens
}

function toDraft(s: McpServerStatus): DraftServer {
  return {
    id: s.id,
    name: s.name,
    command: s.command,
    argsText: s.args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' '),
    cwd: s.cwd ?? '',
    envText: '',
    envKeys: s.envKeys ?? [],
    enabled: s.enabled,
    status: s.status,
    toolCount: s.toolCount,
    tools: s.tools ?? [],
    error: s.error
  }
}

function ConnectorIcon({ category }: { category: ConnectorStatus['category'] }): ReactElement {
  if (category === 'workspace') return <Briefcase size={18} />
  if (category === 'dev') return <GitBranch size={18} />
  return <Globe size={18} />
}

export function McpModal({
  initial,
  activeMcpIds,
  lang,
  onEnableMcpId,
  onDisableMcpId,
  onUpdated,
  onClose
}: McpModalProps): ReactElement {
  const s = getUiStrings(lang)
  const [tab, setTab] = useState<'connectors' | 'custom'>('connectors')
  const [allServers, setAllServers] = useState<McpServerStatus[]>(initial)
  const [servers, setServers] = useState<DraftServer[]>(() =>
    initial.filter((s) => !isConnectorServerId(s.id)).map(toDraft)
  )
  const [connectors, setConnectors] = useState<ConnectorStatus[]>([])
  const [loadingConnectors, setLoadingConnectors] = useState(true)
  const [connectorDraftEnv, setConnectorDraftEnv] = useState<Record<string, Record<string, string>>>({})
  const [connectorBusy, setConnectorBusy] = useState<Record<string, boolean>>({})
  const [connectorMsg, setConnectorMsg] = useState<Record<string, { kind: 'ok' | 'err'; text: string }>>({})
  const [showAdvanced, setShowAdvanced] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState<Record<string, boolean>>({})
  const [saving, setSaving] = useState(false)
  const [note, setNote] = useState('')

  const syncServerLists = useCallback(
    (next: McpServerStatus[]): void => {
      setAllServers(next)
      setServers(next.filter((s) => !isConnectorServerId(s.id)).map(toDraft))
      onUpdated(next)
    },
    [onUpdated]
  )

  const refreshConnectors = useCallback(async (): Promise<void> => {
    setLoadingConnectors(true)
    try {
      const list = await harnessClient.listConnectors()
      setConnectors(list)
    } catch {
      setNote(s.mcpLoadConnectorsFail)
    } finally {
      setLoadingConnectors(false)
    }
  }, [s.mcpLoadConnectorsFail])

  useEffect(() => {
    void refreshConnectors()
  }, [refreshConnectors])

  const setFieldValue = (connectorId: string, key: string, value: string): void => {
    setConnectorDraftEnv((prev) => ({
      ...prev,
      [connectorId]: {
        ...(prev[connectorId] ?? {}),
        [key]: value
      }
    }))
  }

  const handleConfigureConnector = async (
    c: ConnectorStatus,
    opts: { useGhCli?: boolean } = {}
  ): Promise<void> => {
    setConnectorBusy((prev) => ({ ...prev, [c.id]: true }))
    setConnectorMsg((prev) => {
      const next = { ...prev }
      delete next[c.id]
      return next
    })
    try {
      const res = await harnessClient.configureConnector(c.id, {
        env: opts.useGhCli ? undefined : connectorDraftEnv[c.id],
        enabled: true,
        autoConnect: true,
        useGhCli: opts.useGhCli
      })
      syncServerLists(res.servers)
      setConnectors((prev) => prev.map((item) => (item.id === c.id ? res.connector : item)))
      if (res.connector.installed && res.connector.enabled) {
        onEnableMcpId(c.id)
      }
      if (res.connector.status === 'connected') {
        setConnectorDraftEnv((prev) => {
          const next = { ...prev }
          delete next[c.id]
          return next
        })
        setConnectorMsg((prev) => ({
          ...prev,
          [c.id]: {
            kind: 'ok',
            text: s.mcpConnectedTools(res.connector.toolCount)
          }
        }))
      } else if (res.connector.error) {
        setConnectorMsg((prev) => ({
          ...prev,
          [c.id]: { kind: 'err', text: res.connector.error! }
        }))
      }
    } catch (err) {
      setConnectorMsg((prev) => ({
        ...prev,
        [c.id]: {
          kind: 'err',
          text: err instanceof Error ? err.message : String(err)
        }
      }))
    } finally {
      setConnectorBusy((prev) => ({ ...prev, [c.id]: false }))
    }
  }

  const handleDisconnectConnector = async (id: string): Promise<void> => {
    setConnectorBusy((prev) => ({ ...prev, [id]: true }))
    try {
      await harnessClient.disconnectMcpServer(id)
      const [refreshedServers, refreshedConnectors] = await Promise.all([
        harnessClient.listMcpServers(),
        harnessClient.listConnectors()
      ])
      syncServerLists(refreshedServers)
      setConnectors(refreshedConnectors)
    } finally {
      setConnectorBusy((prev) => ({ ...prev, [id]: false }))
    }
  }

  const handleRemoveConnector = async (id: string): Promise<void> => {
    setConnectorBusy((prev) => ({ ...prev, [id]: true }))
    try {
      const res = await harnessClient.removeConnector(id)
      onDisableMcpId(id)
      syncServerLists(res.servers)
      const refreshedConnectors = await harnessClient.listConnectors()
      setConnectors(refreshedConnectors)
      setConnectorMsg((prev) => {
        const next = { ...prev }
        delete next[id]
        return next
      })
    } finally {
      setConnectorBusy((prev) => ({ ...prev, [id]: false }))
    }
  }

  const addTemplate = (tpl: (typeof TEMPLATES)[number]): void => {
    const id = `srv-${Date.now().toString(36)}`
    setServers((prev) => [
      ...prev,
      {
        id,
        name: tpl.name,
        command: tpl.command,
        argsText: tpl.args.join(' '),
        cwd: '',
        envText: '',
        envKeys: [],
        enabled: true,
        status: 'disconnected',
        toolCount: 0,
        tools: []
      }
    ])
  }

  const update = (id: string, patch: Partial<DraftServer>): void => {
    setServers((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch } : s)))
  }

  const remove = (id: string): void => {
    if (!window.confirm(s.confirmDeleteServer)) return
    setServers((prev) => prev.filter((srv) => srv.id !== id))
  }

  // Always preserve configured connector_* servers when saving custom MCP servers.
  const buildMergedInputs = (customList: DraftServer[]): McpServerInput[] => {
    const preservedConnectors: McpServerInput[] = allServers
      .filter((s) => isConnectorServerId(s.id))
      .map((s) => ({
        id: s.id,
        name: s.name,
        command: s.command,
        args: s.args,
        cwd: s.cwd,
        keepExistingEnv: true,
        enabled: s.enabled
      }))
    const customInputs: McpServerInput[] = customList.map((s) => ({
      id: s.id,
      name: s.name.trim() || s.id,
      command: s.command.trim(),
      args: splitArgs(s.argsText),
      cwd: s.cwd.trim() || undefined,
      env: parseEnvText(s.envText),
      keepExistingEnv: true,
      enabled: s.enabled
    }))
    return [...preservedConnectors, ...customInputs]
  }

  const handleSave = async (): Promise<void> => {
    setSaving(true)
    setNote('')
    try {
      const merged = buildMergedInputs(servers)
      const saved = await harnessClient.saveMcpServers(merged, merged.length === 0)
      syncServerLists(saved)
      setNote(s.mcpSavedCustomOk)
    } catch (err) {
      setNote(s.saveFail(err instanceof Error ? err.message : String(err)))
    } finally {
      setSaving(false)
    }
  }

  const handleConnect = async (s: DraftServer): Promise<void> => {
    setBusy((b) => ({ ...b, [s.id]: true }))
    setNote('')
    try {
      const saved = await harnessClient.saveMcpServers(buildMergedInputs(servers))
      setAllServers(saved)
      onUpdated(saved)
      const st = await harnessClient.connectMcpServer(s.id)
      if (st) {
        const refreshed = await harnessClient.listMcpServers()
        syncServerLists(refreshed)
      }
    } catch (err) {
      update(s.id, { status: 'error', error: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy((b) => ({ ...b, [s.id]: false }))
    }
  }

  const handleDisconnect = async (id: string): Promise<void> => {
    setBusy((b) => ({ ...b, [id]: true }))
    try {
      const st = await harnessClient.disconnectMcpServer(id)
      if (st) {
        const refreshed = await harnessClient.listMcpServers()
        syncServerLists(refreshed)
      }
    } finally {
      setBusy((b) => ({ ...b, [id]: false }))
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>{s.mcpTitle}</h3>
          <button className="btn-icon" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          <div className="tab-row">
            <button
              type="button"
              className={`tab-btn ${tab === 'connectors' ? 'active' : ''}`}
              onClick={() => setTab('connectors')}
            >
              <Sparkles size={13} style={{ display: 'inline', verticalAlign: '-2px', marginInlineEnd: 5 }} />
              {s.mcpTabConnectors} ({connectors.filter((c) => c.installed).length}/{connectors.length || 3})
            </button>
            <button
              type="button"
              className={`tab-btn ${tab === 'custom' ? 'active' : ''}`}
              onClick={() => setTab('custom')}
            >
              <Wrench size={13} style={{ display: 'inline', verticalAlign: '-2px', marginInlineEnd: 5 }} />
              {s.mcpTabCustom} ({servers.length})
            </button>
          </div>

          {tab === 'connectors' ? (
            <>
              <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.6 }}>
                {s.mcpConnectorsIntro}
              </div>

              {loadingConnectors ? (
                <div style={{ padding: 24, textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>
                  {s.mcpConnectorsScanning}
                </div>
              ) : (
                connectors.map((c) => {
                  const isBusy = Boolean(connectorBusy[c.id])
                  const msg = connectorMsg[c.id]
                  const inChat = activeMcpIds.includes(c.id)
                  const draftValues = connectorDraftEnv[c.id] ?? {}
                  const basicFields = c.fields.filter((f) => !f.advanced)
                  const advancedFields = c.fields.filter((f) => f.advanced)
                  const isOneClick = c.fields.every((f) => !f.required)
                  const advOpen = Boolean(showAdvanced[c.id])
                  return (
                    <div
                      key={c.id}
                      className={`connector-card ${c.status === 'connected' ? 'connector-connected' : ''}`}
                    >
                      <div className="connector-head">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                          <div className={`connector-icon cat-${c.category}`}>
                            <ConnectorIcon category={c.category} />
                          </div>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                              <strong style={{ fontSize: 14 }}>{c.name}</strong>
                              <span
                                className={`connector-badge ${
                                  c.status === 'connected'
                                    ? 'badge-ok'
                                    : c.status === 'error'
                                      ? 'badge-err'
                                      : c.installed
                                        ? 'badge-ready'
                                        : 'badge-idle'
                                }`}
                              >
                                <span
                                  className={`dot ${
                                    c.status === 'connected'
                                      ? 'dot-ok'
                                      : c.status === 'error'
                                        ? 'dot-err'
                                        : 'dot-warn'
                                  }`}
                                />
                                {c.status === 'connected'
                                  ? s.mcpConnectedTools(c.toolCount)
                                  : c.status === 'connecting'
                                    ? s.mcpConnecting
                                    : c.status === 'error'
                                      ? s.mcpConnError
                                      : c.installed
                                        ? s.mcpConfiguredLazy
                                        : s.mcpNotInstalled}
                              </span>
                              <span className={`connector-badge ${c.runtimeInstalled ? 'badge-runtime-ok' : 'badge-err'}`}>
                                {c.runtimeBinary} {c.runtimeInstalled ? s.mcpRuntimeReady : s.mcpRuntimeMissing}
                              </span>
                              {c.detectedGoogleEmails && c.detectedGoogleEmails.length > 0 && (
                                <span className="connector-badge badge-ok" dir="ltr">
                                  <CheckCircle2 size={11} />
                                  {s.mcpGoogleReady} {c.detectedGoogleEmails[0]}
                                </span>
                              )}
                              {inChat && (
                                <span className="connector-badge badge-in-chat">
                                  <CheckCircle2 size={11} />
                                  {s.mcpInChat}
                                </span>
                              )}
                            </div>
                            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>{c.tagline}</div>
                          </div>
                        </div>

                        {c.setupUrl && advancedFields.length === 0 && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void window.altoClean.openExternal(c.setupUrl!)}
                            title={c.setupUrl}
                          >
                            <ExternalLink size={12} />
                            {c.setupUrlLabel ?? s.mcpSetupBtn}
                          </button>
                        )}
                      </div>

                      {!c.runtimeInstalled && (
                        <div className="connector-warn">{c.runtimeInstallHint}</div>
                      )}

                      {basicFields.length > 0 && (
                        <div className="field-grid">
                          {basicFields.map((f) => {
                            const saved = c.configuredKeys.includes(f.key)
                            const detectedEmail =
                              f.key === 'USER_GOOGLE_EMAIL' ? c.detectedGoogleEmails?.[0] : undefined
                            return (
                              <div key={f.key} className="field">
                                <label>
                                  {f.label}
                                  {f.required ? ' *' : ''}{' '}
                                  {saved ? <span style={{ color: 'var(--ok)', fontWeight: 700 }}>{s.mcpSavedLabel}</span> : null}
                                </label>
                                <input
                                  type={f.secret ? 'password' : 'text'}
                                  className="ltr"
                                  value={draftValues[f.key] ?? ''}
                                  placeholder={
                                    saved
                                      ? s.mcpKeepSavedPlaceholder
                                      : detectedEmail
                                        ? `${detectedEmail} ${s.mcpAutoDetected}`
                                        : f.placeholder
                                  }
                                  onChange={(e) => setFieldValue(c.id, f.key, e.target.value)}
                                />
                              </div>
                            )
                          })}
                        </div>
                      )}

                      {advancedFields.length > 0 && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ alignSelf: 'flex-start', opacity: 0.85 }}
                            onClick={() => setShowAdvanced((prev) => ({ ...prev, [c.id]: !prev[c.id] }))}
                          >
                            {s.mcpAdvancedOauth} {advOpen ? '▲' : '▼'}
                          </button>
                          {advOpen && (
                            <div
                              style={{
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 8,
                                padding: 10,
                                borderRadius: 9,
                                border: '1px dashed var(--border)',
                                background: 'var(--bg)'
                              }}
                            >
                              <div className="field-grid">
                                {advancedFields.map((f) => {
                                  const saved = c.configuredKeys.includes(f.key)
                                  return (
                                    <div key={f.key} className="field">
                                      <label>
                                        {f.label}{' '}
                                        {saved ? <span style={{ color: 'var(--ok)', fontWeight: 700 }}>{s.mcpSavedLabel}</span> : null}
                                      </label>
                                      <input
                                        type={f.secret ? 'password' : 'text'}
                                        className="ltr"
                                        value={draftValues[f.key] ?? ''}
                                        placeholder={saved ? s.mcpKeepSavedPlaceholder : f.placeholder}
                                        onChange={(e) => setFieldValue(c.id, f.key, e.target.value)}
                                      />
                                    </div>
                                  )
                                })}
                              </div>
                              {c.setupUrl && (
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  style={{ alignSelf: 'flex-start' }}
                                  onClick={() => void window.altoClean.openExternal(c.setupUrl!)}
                                  title={c.setupUrl}
                                >
                                  <ExternalLink size={12} />
                                  {c.setupUrlLabel ?? s.mcpSetupBtn}
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )}

                      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={isBusy || !c.runtimeInstalled}
                          onClick={() => void handleConfigureConnector(c)}
                        >
                          <Plug size={13} />
                          {isBusy
                            ? s.mcpConnectingBtn
                            : isOneClick
                              ? c.status === 'connected'
                                ? s.mcpRecheckBtn
                                : s.mcpOneClickBtn
                              : s.mcpSaveConnectBtn}
                        </button>

                        {c.supportsGhCliImport && c.ghLoggedIn && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={isBusy || !c.runtimeInstalled}
                            onClick={() => void handleConfigureConnector(c, { useGhCli: true })}
                            title={s.mcpImportGhTitle}
                          >
                            <GitBranch size={13} />
                            {s.mcpImportGhBtn}
                          </button>
                        )}

                        {c.status === 'connected' && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={isBusy}
                            onClick={() => void handleDisconnectConnector(c.id)}
                          >
                            <PlugZap size={13} />
                            {s.mcpDisconnectBtn}
                          </button>
                        )}

                        {c.installed && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={isBusy}
                            onClick={() => void handleRemoveConnector(c.id)}
                            title={s.mcpRemoveTitle}
                          >
                            <Trash2 size={13} />
                            {s.mcpRemoveBtn}
                          </button>
                        )}
                      </div>

                      {msg && (
                        <div className={msg.kind === 'ok' ? 'test-ok' : 'test-err'} style={{ minWidth: 0 }}>
                          {msg.text}
                        </div>
                      )}
                      {!msg && c.error && (
                        <div className="test-err" style={{ minWidth: 0 }}>
                          {c.error}
                        </div>
                      )}

                      {c.tools.length > 0 && (
                        <div className="mcp-tools-list" dir="ltr">
                          {c.tools.slice(0, 12).map((t) => (
                            <span key={t.fullName} className="mcp-tool-chip" title={t.description}>
                              {t.name}
                            </span>
                          ))}
                          {c.tools.length > 12 && (
                            <span className="mcp-tool-chip">+{c.tools.length - 12} more</span>
                          )}
                        </div>
                      )}

                      <div className="connector-note">{c.notes}</div>
                    </div>
                  )
                })
              )}
            </>
          ) : (
            <>
              <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.6 }}>
                {s.mcpCustomIntro}
              </div>

              <div className="preset-row">
                {TEMPLATES.map((tpl) => (
                  <button key={tpl.label} className="btn btn-sm" onClick={() => addTemplate(tpl)}>
                    <Plus size={13} />
                    {tpl.label}
                  </button>
                ))}
              </div>

              {servers.length === 0 ? (
                <div style={{ padding: 20, textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>
                  {s.mcpCustomEmpty}
                </div>
              ) : (
                servers.map((srv) => (
                  <div key={srv.id} className="profile-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span
                          className={`dot ${
                            srv.status === 'connected' ? 'dot-ok' : srv.status === 'error' ? 'dot-err' : 'dot-warn'
                          }`}
                        />
                        <strong>{srv.name || 'MCP Server'}</strong>
                        <span className="chip" style={{ fontSize: 11, padding: '2px 8px' }}>
                          {srv.status === 'connected'
                            ? s.mcpConnectedTools(srv.toolCount)
                            : srv.status === 'connecting'
                              ? s.mcpConnecting
                              : srv.status === 'error'
                                ? s.mcpConnError
                                : s.disconnected}
                        </span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <label style={{ fontSize: 12, color: 'var(--muted)', display: 'flex', alignItems: 'center', gap: 4 }}>
                          <input
                            type="checkbox"
                            checked={srv.enabled}
                            onChange={(e) => update(srv.id, { enabled: e.target.checked })}
                          />
                          {s.enabled}
                        </label>
                        <button className="btn-icon" onClick={() => remove(srv.id)} title={s.delete}>
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>

                    <div className="field-grid">
                      <div className="field">
                        <label>{s.mcpServerNameLabel}</label>
                        <input value={srv.name} onChange={(e) => update(srv.id, { name: e.target.value })} />
                      </div>
                      <div className="field">
                        <label>{s.mcpCommandLabel}</label>
                        <input
                          className="ltr"
                          value={srv.command}
                          placeholder="npx / node / python / uvx"
                          onChange={(e) => update(srv.id, { command: e.target.value })}
                        />
                      </div>
                      <div className="field" style={{ gridColumn: '1 / -1' }}>
                        <label>{s.mcpArgsLabel}</label>
                        <input
                          className="ltr"
                          value={srv.argsText}
                          placeholder="-y @modelcontextprotocol/server-memory"
                          onChange={(e) => update(srv.id, { argsText: e.target.value })}
                        />
                      </div>
                      <div className="field">
                        <label>{s.mcpCwdLabel}</label>
                        <input
                          className="ltr"
                          value={srv.cwd}
                          placeholder={s.mcpCwdPlaceholder}
                          onChange={(e) => update(srv.id, { cwd: e.target.value })}
                        />
                      </div>
                      <div className="field">
                        <label>
                          {s.mcpEnvLabel} {srv.envKeys.length > 0 ? s.mcpSavedEnvHint(srv.envKeys.join(', ')) : ''}
                        </label>
                        <input
                          className="ltr"
                          value={srv.envText}
                          placeholder="API_TOKEN=..."
                          onChange={(e) => update(srv.id, { envText: e.target.value })}
                        />
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                      <button className="btn btn-sm" disabled={busy[srv.id]} onClick={() => void handleConnect(srv)}>
                        <Plug size={13} />
                        {busy[srv.id] ? s.mcpConnectingBtn : s.mcpConnectTestBtn}
                      </button>
                      {srv.status === 'connected' && (
                        <button className="btn btn-sm" disabled={busy[srv.id]} onClick={() => void handleDisconnect(srv.id)}>
                          <PlugZap size={13} />
                          {s.mcpDisconnectBtn}
                        </button>
                      )}
                      {srv.error && (
                        <span className="test-err" style={{ minWidth: 0 }}>
                          {srv.error}
                        </span>
                      )}
                    </div>

                    {srv.tools.length > 0 && (
                      <div className="mcp-tools-list" dir="ltr">
                        {srv.tools.map((t) => (
                          <span key={t.fullName} className="mcp-tool-chip" title={t.description}>
                            {t.name}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}
            </>
          )}
        </div>

        <div className="modal-foot">
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>{note}</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn" onClick={onClose}>
              {s.close}
            </button>
            {tab === 'custom' && (
              <button className="btn btn-primary" disabled={saving} onClick={() => void handleSave()}>
                {saving ? s.saving : s.mcpSaveCustomBtn}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
