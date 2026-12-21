import { Plug, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { ChatView, type LiveToolCard } from './components/ChatView'
import { McpModal } from './components/McpModal'
import { SettingsModal } from './components/SettingsModal'
import { Sidebar } from './components/Sidebar'
import { harnessClient } from './lib/harness-client'
import type {
  ApprovalDecision,
  AttachmentInput,
  McpServerStatus,
  PendingApproval,
  PermissionMode,
  PublicProviderState,
  RoutingMode,
  SessionEvent,
  SessionMeta
} from './types'

const MODE_STORAGE_KEY = 'alto-clean:routing-mode'
const PERM_STORAGE_KEY = 'alto-clean:permission-mode'

function loadSavedMode(): RoutingMode {
  try {
    const raw = localStorage.getItem(MODE_STORAGE_KEY)
    if (raw === 'auto' || raw === 'manual' || raw === 'plan_execute') return raw
  } catch {
    /* ignore */
  }
  return 'auto'
}

function loadSavedPermMode(): PermissionMode {
  try {
    const raw = localStorage.getItem(PERM_STORAGE_KEY)
    if (raw === 'smart' || raw === 'strict' || raw === 'auto') return raw
  } catch {
    /* ignore */
  }
  return 'smart'
}

export function App(): ReactElement {
  const [health, setHealth] = useState<{ ok: boolean; pid?: number; version?: string }>({ ok: false })
  const [providers, setProviders] = useState<PublicProviderState>({ profiles: [] })
  const [sessions, setSessions] = useState<SessionMeta[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [events, setEvents] = useState<SessionEvent[]>([])
  const [workspace, setWorkspace] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [mcpOpen, setMcpOpen] = useState(false)
  const [mcpPopoverOpen, setMcpPopoverOpen] = useState(false)
  const [mcpServers, setMcpServers] = useState<McpServerStatus[]>([])
  const [sessionMcpIds, setSessionMcpIds] = useState<Record<string, string[]>>({})
  const [routingMode, setRoutingMode] = useState<RoutingMode>(loadSavedMode)
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(loadSavedPermMode)
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null)
  const [poolRefreshing, setPoolRefreshing] = useState(false)

  const [running, setRunning] = useState(false)
  const [streamText, setStreamText] = useState('')
  const [liveTools, setLiveTools] = useState<LiveToolCard[]>([])
  const [statusNote, setStatusNote] = useState('')
  const activeRunSidRef = useRef<string | null>(null)

  const refreshHealth = useCallback(async () => {
    const h = await harnessClient.checkHealth()
    setHealth(h)
    return h.ok
  }, [])

  const refreshSessions = useCallback(async () => {
    try {
      const list = await harnessClient.listSessions()
      setSessions(list)
      return list
    } catch {
      return []
    }
  }, [])

  const loadSessionEvents = useCallback(async (sid: string) => {
    try {
      const list = await harnessClient.getEvents(sid)
      setEvents(list)
    } catch {
      setEvents([])
    }
  }, [])

  useEffect(() => {
    let alive = true
    const boot = async (): Promise<void> => {
      const pState = await window.altoClean.getProviders().catch(() => ({ profiles: [] }))
      if (alive) setProviders(pState)

      let ok = await refreshHealth()
      if (!ok) {
        await new Promise((r) => setTimeout(r, 800))
        ok = await refreshHealth()
      }
      if (ok && alive) {
        const [list, mcpList] = await Promise.all([
          refreshSessions(),
          harnessClient.listMcpServers().catch(() => [])
        ])
        if (alive) setMcpServers(mcpList)
        if (list.length > 0 && alive) {
          setActiveSessionId(list[0].id)
          setWorkspace(list[0].cwd ?? null)
          await loadSessionEvents(list[0].id)
        }
      }
    }
    void boot()
    const timer = setInterval(() => void refreshHealth(), 10_000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [refreshHealth, refreshSessions, loadSessionEvents])

  const selectSession = async (id: string): Promise<void> => {
    setActiveSessionId(id)
    const found = sessions.find((s) => s.id === id)
    setWorkspace(found?.cwd ?? null)
    await loadSessionEvents(id)
  }

  const createNewSession = async (): Promise<void> => {
    if (running) return
    const created = await harnessClient.createSession({ cwd: workspace ?? undefined })
    setSessions((prev) => [created, ...prev])
    setActiveSessionId(created.id)
    setEvents([])
    setStreamText('')
    setLiveTools([])
    setStatusNote('')
  }

  const deleteSession = async (id: string): Promise<void> => {
    await harnessClient.deleteSession(id)
    const list = await refreshSessions()
    if (activeSessionId === id) {
      if (list.length > 0) {
        setActiveSessionId(list[0].id)
        setWorkspace(list[0].cwd ?? null)
        await loadSessionEvents(list[0].id)
      } else {
        setActiveSessionId(null)
        setEvents([])
      }
    }
  }

  const pickFolder = async (): Promise<void> => {
    const dir = await window.altoClean.pickFolder()
    if (!dir) return
    setWorkspace(dir)
    if (activeSessionId) {
      await harnessClient.updateSession(activeSessionId, { cwd: dir })
      await refreshSessions()
    }
  }

  const clearFolder = async (): Promise<void> => {
    setWorkspace(null)
    if (activeSessionId) {
      await harnessClient.updateSession(activeSessionId, { cwd: null })
      await refreshSessions()
    }
  }

  const restartHarness = async (): Promise<void> => {
    setStatusNote('جاري إعادة تشغيل محرك Harness...')
    try {
      harnessClient.invalidate()
      await window.altoClean.restartHarness()
      await refreshHealth()
      await refreshSessions()
      setStatusNote('')
    } catch (err) {
      setStatusNote('فشل إعادة التشغيل: ' + (err instanceof Error ? err.message : String(err)))
    }
  }

  const activeProfile =
    providers.profiles.find((p) => p.id === providers.activeId && p.enabled) ??
    providers.profiles.find((p) => p.enabled)
  const hasProvider = Boolean(
    providers.profiles.some(
      (p) =>
        p.enabled &&
        (p.model.trim() || p.autoPool) &&
        (p.preset === 'ollama' || p.preset === 'custom' || p.hasKey)
    )
  )

  const sendMessage = async (text: string, attachments?: AttachmentInput[]): Promise<void> => {
    let sid = activeSessionId
    if (!sid) {
      const title = text.trim() || attachments?.[0]?.name || 'محادثة جديدة'
      const created = await harnessClient.createSession({ title: title.slice(0, 60), cwd: workspace ?? undefined })
      sid = created.id
      setActiveSessionId(sid)
      setSessions((prev) => [created, ...prev])
    }

    setRunning(true)
    setStreamText('')
    setLiveTools([])
    setStatusNote('جاري البدء...')
    activeRunSidRef.current = sid

    const unsub = harnessClient.subscribe(sid, (ev) => {
      if (ev.type === 'routing/selected') {
        setStatusNote(`⚡ ${ev.intentLabel} ← ${ev.model} (من ${ev.poolSize} مرشحين)`)
      } else if (ev.type === 'stream/delta') {
        setStreamText((prev) => prev + ev.delta)
        setStatusNote('')
      } else if (ev.type === 'tool/start') {
        setLiveTools((prev) => [
          ...prev,
          { callId: ev.callId, name: ev.name, args: ev.argsPreview, done: false }
        ])
        setStatusNote(`أداة: ${ev.name}`)
      } else if (ev.type === 'tool/end') {
        setLiveTools((prev) =>
          prev.map((t) =>
            t.callId === ev.callId
              ? {
                  ...t,
                  output: ev.outputPreview,
                  isError: ev.isError,
                  durationMs: ev.durationMs,
                  spilledPath: ev.spilledPath,
                  done: true
                }
              : t
          )
        )
        setStatusNote(ev.isError ? `خطأ في ${ev.name}` : `انتهت ${ev.name} (${ev.durationMs}ms)`)
      } else if (ev.type === 'provider/retry') {
        setStatusNote(`إعادة محاولة (${ev.attempt}) على ${ev.model} — ${ev.code}`)
      } else if (ev.type === 'provider/fallback') {
        setStatusNote(`انتقال احتياطي: ${ev.from} ← ${ev.to}`)
      } else if (ev.type === 'compaction/applied') {
        setStatusNote('تم ضغط السياق تلقائياً للحفاظ على الذاكرة')
      } else if (ev.type === 'inbox/claimed') {
        setStatusNote('تم استلام رسالتك وسط التشغيل')
      } else if (ev.type === 'approval/request') {
        setPendingApproval({
          approvalId: ev.approvalId,
          turnId: ev.turnId,
          callId: ev.callId,
          toolName: ev.toolName,
          risk: ev.risk,
          summary: ev.summary,
          details: ev.details
        })
        setStatusNote(`🛡️ بانتظار موافقتك: ${ev.toolName}`)
      } else if (ev.type === 'approval/resolved') {
        setPendingApproval((cur) => (cur?.approvalId === ev.approvalId ? null : cur))
        setStatusNote('')
      }
    })

    // Optimistic local display until JSONL reload finishes.
    setEvents((prev) => [
      ...prev,
      {
        seq: Date.now(),
        ts: Date.now(),
        type: 'user/message',
        text: text.trim() || (attachments?.length ? 'انظر إلى المرفقات.' : ''),
        source: 'user',
        attachments
      }
    ])

    try {
      await harnessClient.runTurn(sid, {
        text,
        providerId: activeProfile?.id,
        cwd: workspace ?? undefined,
        attachments,
        mode: routingMode,
        permissionMode,
        mcpServerIds: activeSessionId ? sessionMcpIds[activeSessionId] : sessionMcpIds.__draft__
      })
    } catch {
      /* turn/failed or turn/aborted is already persisted in JSONL */
    } finally {
      unsub()
      activeRunSidRef.current = null
      setPendingApproval(null)
      setRunning(false)
      setStreamText('')
      setLiveTools([])
      setStatusNote('')
      await loadSessionEvents(sid)
      await refreshSessions()
    }
  }

  const sendInbox = (text: string): void => {
    const sid = activeRunSidRef.current
    if (!sid) return
    void harnessClient.enqueueInbox(sid, text).then((ok) => {
      if (ok) setStatusNote('وصلت رسالتك وستُضاف في بداية الخطوة التالية...')
    })
  }

  const abortTurn = (): void => {
    const sid = activeRunSidRef.current
    if (!sid) return
    setStatusNote('جاري إيقاف المهمة وإنهاء العمليات...')
    void harnessClient.abort(sid)
  }

  const switchActiveProvider = async (nextId: string): Promise<void> => {
    if (!nextId || nextId === providers.activeId) return
    try {
      const saved = await window.altoClean.saveProviders({
        activeId: nextId,
        profiles: providers.profiles.map(({ hasKey: _h, keyHint: _k, ...rest }) => ({
          ...rest,
          apiKey: '',
          clearKey: false
        }))
      })
      setProviders(saved)
    } catch (err) {
      setStatusNote('تعذّر تبديل الموديل: ' + (err instanceof Error ? err.message : String(err)))
    }
  }

  const changeMode = (next: RoutingMode): void => {
    setRoutingMode(next)
    try {
      localStorage.setItem(MODE_STORAGE_KEY, next)
    } catch {
      /* ignore */
    }
  }

  const changePermissionMode = (next: PermissionMode): void => {
    setPermissionMode(next)
    try {
      localStorage.setItem(PERM_STORAGE_KEY, next)
    } catch {
      /* ignore */
    }
  }

  const decideApproval = (approvalId: string, decision: ApprovalDecision): void => {
    void harnessClient.resolveApproval(approvalId, decision).then(() => {
      setPendingApproval((cur) => (cur?.approvalId === approvalId ? null : cur))
    })
  }

  const refreshPools = async (): Promise<void> => {
    if (poolRefreshing) return
    setPoolRefreshing(true)
    try {
      const res = await harnessClient.refreshOrchestratorPools()
      const total = res.pools.reduce((sum, p) => sum + p.freeCount, 0)
      setStatusNote(`تم تحديث مجمّع الموديلات المجانية (${total} موديل مجاني)`)
      setTimeout(() => setStatusNote(''), 2500)
    } catch (err) {
      setStatusNote('تعذّر تحديث الموديلات: ' + (err instanceof Error ? err.message : String(err)))
    } finally {
      setPoolRefreshing(false)
    }
  }

  const activeMcpKey = activeSessionId ?? '__draft__'
  const activeMcpIds = (sessionMcpIds[activeMcpKey] ?? []).filter((id) =>
    mcpServers.some((s) => s.id === id && s.enabled)
  )
  const enabledMcpServers = mcpServers.filter((s) => s.enabled)

  const toggleSessionMcp = (serverId: string): void => {
    setSessionMcpIds((prev) => {
      const cur = prev[activeMcpKey] ?? []
      const next = cur.includes(serverId) ? cur.filter((id) => id !== serverId) : [...cur, serverId]
      return { ...prev, [activeMcpKey]: next }
    })
  }

  const enabledProfiles = providers.profiles.filter((p) => p.enabled && (p.model.trim() || p.autoPool))
  const activeSession = sessions.find((s) => s.id === activeSessionId)

  return (
    <div className="app-shell">
      <Sidebar
        sessions={sessions}
        activeId={activeSessionId}
        workspace={workspace}
        onSelect={(id) => void selectSession(id)}
        onNew={() => void createNewSession()}
        onDelete={(id) => void deleteSession(id)}
        onPickFolder={() => void pickFolder()}
        onClearFolder={() => void clearFolder()}
        mcpCount={enabledMcpServers.length}
        onOpenMcp={() => setMcpOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <main className="main-area">
        <header className="topbar">
          <div style={{ fontWeight: 600, fontSize: 14 }}>
            {activeSession?.title ?? 'محادثة جديدة'}
          </div>
          <div className="chips">
            <span className="chip" title={health.pid ? `PID ${health.pid}` : 'غير متصل'}>
              <span className={`dot ${health.ok ? 'dot-ok' : 'dot-warn'}`} />
              Harness {health.version ? `v${health.version}` : 'v0.1'}
              {health.pid ? ` · ${health.pid}` : ''}
            </span>
            <button className="btn btn-sm" onClick={() => void restartHarness()} title="إعادة تشغيل المحرك">
              <RefreshCw size={12} />
            </button>
            <select
              className="perm-select"
              value={permissionMode}
              onChange={(e) => changePermissionMode(e.target.value as PermissionMode)}
              disabled={running}
              title="سياسة الموافقة على الأوامر الحساسة"
            >
              <option value="smart">🛡️ موافقة ذكية</option>
              <option value="strict">🔒 موافقة صارمة</option>
              <option value="auto">⚡ سماح تلقائي</option>
            </select>
            {enabledMcpServers.length > 0 && (
              <div className="mcp-popover-wrap">
                <button
                  type="button"
                  className={`chip ${activeMcpIds.length > 0 ? 'mcp-active-chip' : ''}`}
                  style={{ cursor: 'pointer', gap: 5 }}
                  disabled={running}
                  onClick={() => setMcpPopoverOpen((v) => !v)}
                  title="تفعيل خوادم MCP لهذه الجلسة فقط"
                >
                  <Plug size={12} />
                  MCP ({activeMcpIds.length})
                </button>
                {mcpPopoverOpen && (
                  <div className="mcp-popover">
                    <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 4 }}>
                      تفعيل لهذه الجلسة فقط:
                    </div>
                    {enabledMcpServers.map((srv) => (
                      <label key={srv.id} className="mcp-popover-item">
                        <input
                          type="checkbox"
                          checked={activeMcpIds.includes(srv.id)}
                          onChange={() => toggleSessionMcp(srv.id)}
                        />
                        <span>{srv.name}</span>
                        {srv.status === 'connected' && (
                          <span style={{ color: 'var(--ok)', fontSize: 10 }}>({srv.toolCount})</span>
                        )}
                      </label>
                    ))}
                  </div>
                )}
              </div>
            )}
            {enabledProfiles.length > 0 && (
              <div className="mode-group" title="وضع التوجيه">
                <button
                  type="button"
                  className={`mode-btn ${routingMode === 'auto' ? 'active' : ''}`}
                  disabled={running}
                  onClick={() => changeMode('auto')}
                >
                  ⚡ تلقائي
                </button>
                <button
                  type="button"
                  className={`mode-btn ${routingMode === 'manual' ? 'active' : ''}`}
                  disabled={running}
                  onClick={() => changeMode('manual')}
                >
                  📌 يدوي
                </button>
                <button
                  type="button"
                  className={`mode-btn ${routingMode === 'plan_execute' ? 'active' : ''}`}
                  disabled={running}
                  onClick={() => changeMode('plan_execute')}
                >
                  🧠 خطة ← تنفيذ
                </button>
              </div>
            )}
            {enabledProfiles.length > 0 ? (
              routingMode === 'manual' ? (
                <div className="chip model-switcher" title="تبديل الموديل بسرعة">
                  <span className={`dot ${hasProvider ? 'dot-ok' : 'dot-err'}`} />
                  <select
                    className="model-switcher-select"
                    value={activeProfile?.id ?? enabledProfiles[0].id}
                    onChange={(e) => void switchActiveProvider(e.target.value)}
                    disabled={running}
                  >
                    {enabledProfiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.model || 'Auto Pool'} ({p.label})
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <div className="chip" style={{ gap: 6 }}>
                  <span className={`dot ${hasProvider ? 'dot-ok' : 'dot-err'}`} />
                  <span>الأوركستريتور · {enabledProfiles.length} مزوّدات</span>
                  <button
                    type="button"
                    className="btn-icon"
                    style={{ padding: 2 }}
                    disabled={poolRefreshing}
                    onClick={() => void refreshPools()}
                    title="تحديث قائمة الموديلات المجانية"
                  >
                    <RefreshCw size={11} />
                  </button>
                </div>
              )
            ) : (
              <button className="chip" onClick={() => setSettingsOpen(true)} style={{ cursor: 'pointer' }}>
                <span className="dot dot-err" />
                لا يوجد مزوّد
              </button>
            )}
          </div>
        </header>

        <ChatView
          events={events}
          running={running}
          streamText={streamText}
          liveTools={liveTools}
          statusNote={statusNote}
          pendingApproval={pendingApproval}
          activeMcpCount={activeMcpIds.length}
          hasProvider={hasProvider}
          onSend={(t, atts) => void sendMessage(t, atts)}
          onInbox={sendInbox}
          onAbort={abortTurn}
          onApprovalDecision={decideApproval}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      </main>

      {settingsOpen && (
        <SettingsModal
          initial={providers}
          onSaved={(next) => setProviders(next)}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {mcpOpen && (
        <McpModal
          initial={mcpServers}
          onUpdated={(next) => setMcpServers(next)}
          onClose={() => {
            setMcpOpen(false)
            void harnessClient.listMcpServers().then(setMcpServers).catch(() => {})
          }}
        />
      )}
    </div>
  )
}
