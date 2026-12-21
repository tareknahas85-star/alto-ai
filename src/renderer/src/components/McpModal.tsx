import { Plug, PlugZap, Plus, Trash2, X } from 'lucide-react'
import { useState, type ReactElement } from 'react'
import { harnessClient } from '../lib/harness-client'
import type { McpServerInput, McpServerStatus } from '../types'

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
  onUpdated: (next: McpServerStatus[]) => void
  onClose: () => void
}

const TEMPLATES: Array<{ label: string; name: string; command: string; args: string[] }> = [
  {
    label: 'Filesystem MCP',
    name: 'Filesystem',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', 'C:\\Users\\tarek\\Desktop']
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
  },
  {
    label: 'Custom stdio',
    name: 'Custom MCP',
    command: 'node',
    args: ['server.mjs']
  }
]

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

export function McpModal({ initial, onUpdated, onClose }: McpModalProps): ReactElement {
  const [servers, setServers] = useState<DraftServer[]>(() => initial.map(toDraft))
  const [busy, setBusy] = useState<Record<string, boolean>>({})
  const [saving, setSaving] = useState(false)
  const [note, setNote] = useState('')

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

  const buildInputs = (list: DraftServer[]): McpServerInput[] =>
    list.map((s) => ({
      id: s.id,
      name: s.name.trim() || s.id,
      command: s.command.trim(),
      args: splitArgs(s.argsText),
      cwd: s.cwd.trim() || undefined,
      env: parseEnvText(s.envText),
      keepExistingEnv: true,
      enabled: s.enabled
    }))

  const handleSave = async (): Promise<void> => {
    setSaving(true)
    setNote('')
    try {
      const saved = await harnessClient.saveMcpServers(buildInputs(servers))
      setServers(saved.map(toDraft))
      onUpdated(saved)
      setNote('تم حفظ إعدادات MCP (الاتصال كسول: لا يشتغل أي خادم إلا عند تفعيله داخل الجلسة).')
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
      const saved = await harnessClient.saveMcpServers(buildInputs(servers))
      onUpdated(saved)
      const st = await harnessClient.connectMcpServer(s.id)
      if (st) {
        setServers((prev) => prev.map((item) => (item.id === s.id ? toDraft(st) : item)))
        const refreshed = await harnessClient.listMcpServers()
        onUpdated(refreshed)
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
        setServers((prev) => prev.map((item) => (item.id === id ? toDraft(st) : item)))
        const refreshed = await harnessClient.listMcpServers()
        onUpdated(refreshed)
      }
    } finally {
      setBusy((b) => ({ ...b, [id]: false }))
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>خوادم MCP الانتقائية (Lazy MCP)</h3>
          <button className="btn-icon" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.6 }}>
            الخوادم هنا <strong>لا تُشغَّل تلقائياً ولا تستهلك سياق الموديل</strong> إلا عندما تفعّلها من زر{' '}
            <strong>🔌 MCP</strong> في الشريط العلوي، ويُحفظ اختيارك تلقائياً بعد إعادة التشغيل (بحد أقصى 12 أداة للخادم و16 أداة إجمالاً).
            <br />
            <strong>ملاحظة:</strong> أدوات الملفات والذاكرة وجلب الويب مدمجة أصلاً في البرنامج؛ أضف هنا خوادم MCP الخارجية الإضافية فقط.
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
              لا توجد خوادم MCP مضافة بعد — أضف خادماً من القوالب أعلاه فقط إذا كنت تحتاجه.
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
        </div>

        <div className="modal-foot">
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>{note}</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn" onClick={onClose}>
              إغلاق
            </button>
            <button className="btn btn-primary" disabled={saving} onClick={() => void handleSave()}>
              {saving ? 'جاري الحفظ...' : 'حفظ'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
