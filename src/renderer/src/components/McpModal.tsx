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
    label: 'Filesystem MCP (اختياري)',
    name: 'Filesystem',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', 'C:\\Users\\tarek\\Desktop']
  },
  {
    label: 'Memory MCP (اختياري)',
    name: 'Memory',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory']
  },
  {
    label: 'Fetch MCP (اختياري)',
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
  onEnableMcpId,
  onDisableMcpId,
  onUpdated,
  onClose
}: McpModalProps): ReactElement {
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
      setNote('تعذّر تحميل قائمة الموصلات الجاهزة.')
    } finally {
      setLoadingConnectors(false)
    }
  }, [])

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
            text: `متصل وجاهز داخل المحادثة (${res.connector.toolCount} أداة)`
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
    setServers((prev) => prev.filter((s) => s.id !== id))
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
      setNote('تم حفظ خوادم MCP المخصصة (مع الإبقاء على الموصلات الجاهزة).')
    } catch (err) {
      setNote('فشل الحفظ: ' + (err instanceof Error ? err.message : String(err)))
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
          <h3>الموصلات الجاهزة وخوادم MCP</h3>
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
              <Sparkles size={13} style={{ display: 'inline', verticalAlign: '-2px', marginLeft: 5 }} />
              الموصلات الجاهزة ({connectors.filter((c) => c.installed).length}/{connectors.length || 3})
            </button>
            <button
              type="button"
              className={`tab-btn ${tab === 'custom' ? 'active' : ''}`}
              onClick={() => setTab('custom')}
            >
              <Wrench size={13} style={{ display: 'inline', verticalAlign: '-2px', marginLeft: 5 }} />
              خوادم MCP مخصصة ({servers.length})
            </button>
          </div>

          {tab === 'connectors' ? (
            <>
              <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.6 }}>
                فعّل الموصلات الرسمية بنقرة واحدة لتعمل فوراً داخل المحادثة عبر محرك{' '}
                <strong>Lazy MCP</strong> (لا تُشغَّل ولا تستهلك سياق الموديل إلا عند تفعيلها).
              </div>

              {loadingConnectors ? (
                <div style={{ padding: 24, textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>
                  جاري فحص الموصلات والأدوات المثبّتة على جهازك...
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
                                  ? `متصل · ${c.toolCount} أداة`
                                  : c.status === 'connecting'
                                    ? 'جاري الاتصال...'
                                    : c.status === 'error'
                                      ? 'خطأ بالاتصال'
                                      : c.installed
                                        ? 'مهيأ (كسول)'
                                        : 'غير مثبّت'}
                              </span>
                              <span className={`connector-badge ${c.runtimeInstalled ? 'badge-runtime-ok' : 'badge-err'}`}>
                                {c.runtimeBinary} {c.runtimeInstalled ? 'جاهز' : 'غير مثبّت'}
                              </span>
                              {c.detectedGoogleEmails && c.detectedGoogleEmails.length > 0 && (
                                <span className="connector-badge badge-ok" dir="ltr">
                                  <CheckCircle2 size={11} />
                                  حساب Google جاهز: {c.detectedGoogleEmails[0]}
                                </span>
                              )}
                              {inChat && (
                                <span className="connector-badge badge-in-chat">
                                  <CheckCircle2 size={11} />
                                  مفعّل في المحادثة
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
                            {c.setupUrlLabel ?? 'إعداد'}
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
                                  {saved ? <span style={{ color: 'var(--ok)', fontWeight: 700 }}>(محفوظ)</span> : null}
                                </label>
                                <input
                                  type={f.secret ? 'password' : 'text'}
                                  className="ltr"
                                  value={draftValues[f.key] ?? ''}
                                  placeholder={
                                    saved
                                      ? 'اتركه فارغاً للإبقاء على القيمة المحفوظة'
                                      : detectedEmail
                                        ? `${detectedEmail} (مكتشف تلقائياً)`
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
                            ⚙️ إعدادات OAuth متقدمة (اختياري) {advOpen ? '▲' : '▼'}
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
                                        {saved ? <span style={{ color: 'var(--ok)', fontWeight: 700 }}>(محفوظ)</span> : null}
                                      </label>
                                      <input
                                        type={f.secret ? 'password' : 'text'}
                                        className="ltr"
                                        value={draftValues[f.key] ?? ''}
                                        placeholder={saved ? 'اتركه فارغاً للإبقاء على القيمة المحفوظة' : f.placeholder}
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
                                  {c.setupUrlLabel ?? 'إعداد'}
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
                            ? 'جاري التوصيل...'
                            : isOneClick
                              ? c.status === 'connected'
                                ? 'إعادة التحقق'
                                : 'توصيل بنقرة واحدة'
                              : 'حفظ وتوصيل'}
                        </button>

                        {c.supportsGhCliImport && c.ghLoggedIn && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={isBusy || !c.runtimeInstalled}
                            onClick={() => void handleConfigureConnector(c, { useGhCli: true })}
                            title="يستخدم جلستك الرسمية المسجّلة في أداة GitHub CLI (gh)"
                          >
                            <GitBranch size={13} />
                            استيراد من GitHub CLI (gh) وتوصيل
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
                            فصل
                          </button>
                        )}

                        {c.installed && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={isBusy}
                            onClick={() => void handleRemoveConnector(c.id)}
                            title="إزالة الموصل وإيقافه"
                          >
                            <Trash2 size={13} />
                            إزالة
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
                أضف أي خادم stdio MCP خارجي خاص بك. الخوادم هنا <strong>لا تُشغَّل تلقائياً</strong> إلا عند تفعيلها من زر{' '}
                <strong>🔌 الموصلات</strong> في الشريط العلوي (بحد أقصى 12 أداة للخادم و24 أداة إجمالاً).
                <br />
                <strong>ملاحظة:</strong> أدوات الملفات والذاكرة وجلب الويب مدمجة أصلاً في البرنامج.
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
                  لا توجد خوادم MCP مخصصة بعد — يمكنك إضافة خادم stdio من القوالب أعلاه.
                </div>
              ) : (
                servers.map((s) => (
                  <div key={s.id} className="profile-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span
                          className={`dot ${
                            s.status === 'connected' ? 'dot-ok' : s.status === 'error' ? 'dot-err' : 'dot-warn'
                          }`}
                        />
                        <strong>{s.name || 'MCP Server'}</strong>
                        <span className="chip" style={{ fontSize: 11, padding: '2px 8px' }}>
                          {s.status === 'connected'
                            ? `متصل · ${s.toolCount} أدوات`
                            : s.status === 'connecting'
                              ? 'جاري الاتصال...'
                              : s.status === 'error'
                                ? 'خطأ'
                                : 'غير متصل'}
                        </span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <label style={{ fontSize: 12, color: 'var(--muted)', display: 'flex', alignItems: 'center', gap: 4 }}>
                          <input
                            type="checkbox"
                            checked={s.enabled}
                            onChange={(e) => update(s.id, { enabled: e.target.checked })}
                          />
                          مفعّل
                        </label>
                        <button className="btn-icon" onClick={() => remove(s.id)} title="حذف الخادم">
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>

                    <div className="field-grid">
                      <div className="field">
                        <label>الاسم</label>
                        <input value={s.name} onChange={(e) => update(s.id, { name: e.target.value })} />
                      </div>
                      <div className="field">
                        <label>الأمر (Command)</label>
                        <input
                          className="ltr"
                          value={s.command}
                          placeholder="npx / node / python / uvx"
                          onChange={(e) => update(s.id, { command: e.target.value })}
                        />
                      </div>
                      <div className="field" style={{ gridColumn: '1 / -1' }}>
                        <label>المعاملات (Args)</label>
                        <input
                          className="ltr"
                          value={s.argsText}
                          placeholder="-y @modelcontextprotocol/server-memory"
                          onChange={(e) => update(s.id, { argsText: e.target.value })}
                        />
                      </div>
                      <div className="field">
                        <label>مجلد العمل (اختياري)</label>
                        <input
                          className="ltr"
                          value={s.cwd}
                          placeholder="اتركه فارغاً للافتراضي"
                          onChange={(e) => update(s.id, { cwd: e.target.value })}
                        />
                      </div>
                      <div className="field">
                        <label>
                          متغيرات البيئة KEY=VALUE {s.envKeys.length > 0 ? `(محفوظ: ${s.envKeys.join(', ')})` : ''}
                        </label>
                        <input
                          className="ltr"
                          value={s.envText}
                          placeholder="API_TOKEN=..."
                          onChange={(e) => update(s.id, { envText: e.target.value })}
                        />
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                      <button className="btn btn-sm" disabled={busy[s.id]} onClick={() => void handleConnect(s)}>
                        <Plug size={13} />
                        {busy[s.id] ? 'جاري الاتصال...' : 'اتصال وفحص'}
                      </button>
                      {s.status === 'connected' && (
                        <button className="btn btn-sm" disabled={busy[s.id]} onClick={() => void handleDisconnect(s.id)}>
                          <PlugZap size={13} />
                          فصل
                        </button>
                      )}
                      {s.error && (
                        <span className="test-err" style={{ minWidth: 0 }}>
                          {s.error}
                        </span>
                      )}
                    </div>

                    {s.tools.length > 0 && (
                      <div className="mcp-tools-list" dir="ltr">
                        {s.tools.map((t) => (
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
              إغلاق
            </button>
            {tab === 'custom' && (
              <button className="btn btn-primary" disabled={saving} onClick={() => void handleSave()}>
                {saving ? 'جاري الحفظ...' : 'حفظ الخوادم المخصصة'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
