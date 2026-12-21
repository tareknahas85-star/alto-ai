import { Download, FolderPlus, Plug, RefreshCw, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { ChatView, type LiveToolCard } from './components/ChatView'
import { McpModal } from './components/McpModal'
import { MemoryModal } from './components/MemoryModal'
import { SettingsModal } from './components/SettingsModal'
import { Sidebar } from './components/Sidebar'
import { harnessClient } from './lib/harness-client'
import type {
  ApprovalDecision,
  AttachmentInput,
  EffortLevel,
  McpServerStatus,
  PendingApproval,
  PermissionMode,
  ProjectRecord,
  PublicProviderState,
  RoutingMode,
  SessionEvent,
  SessionMeta,
  ThemeMode
} from './types'

const MODE_STORAGE_KEY = 'alto-clean:routing-mode'
const PERM_STORAGE_KEY = 'alto-clean:permission-mode'
const THEME_STORAGE_KEY = 'alto-clean:theme'
const ORCH_ID_STORAGE_KEY = 'alto-clean:orchestrator-id'
const EFFORT_STORAGE_KEY = 'alto-clean:effort'
const PROJECT_STORAGE_KEY = 'alto-clean:active-project'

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

function loadSavedTheme(): ThemeMode {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY)
    if (raw === 'light' || raw === 'dark') return raw
  } catch {
    /* ignore */
  }
  return 'dark'
}

function loadSavedEffort(): EffortLevel {
  try {
    const raw = localStorage.getItem(EFFORT_STORAGE_KEY)
    if (raw === 'low' || raw === 'medium' || raw === 'high') return raw
  } catch {
    /* ignore */
  }
  return 'medium'
}

function loadSavedString(key: string): string | undefined {
  try {
    const v = localStorage.getItem(key)
    return v && v.trim() ? v : undefined
  } catch {
    return undefined
  }
}

function normPath(p?: string | null): string {
  if (!p) return ''
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

export function App(): ReactElement {
  const [health, setHealth] = useState<{ ok: boolean; pid?: number; version?: string }>({ ok: false })
  const [providers, setProviders] = useState<PublicProviderState>({ profiles: [] })
  const [sessions, setSessions] = useState<SessionMeta[]>([])
  const [projects, setProjects] = useState<ProjectRecord[]>([])
  const [activeProjectId, setActiveProjectId] = useState<string | null>(() => loadSavedString(PROJECT_STORAGE_KEY) ?? null)
  const [searchQuery, setSearchQuery] = useState('')
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [events, setEvents] = useState<SessionEvent[]>([])
  const [workspace, setWorkspace] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [mcpOpen, setMcpOpen] = useState(false)
  const [mcpPopoverOpen, setMcpPopoverOpen] = useState(false)
  const [mcpServers, setMcpServers] = useState<McpServerStatus[]>([])
  const [sessionMcpIds, setSessionMcpIds] = useState<Record<string, string[]>>({})
  const [theme, setTheme] = useState<ThemeMode>(loadSavedTheme)
  const [routingMode, setRoutingMode] = useState<RoutingMode>(loadSavedMode)
  const [orchestratorProfileId, setOrchestratorProfileId] = useState<string | undefined>(() =>
    loadSavedString(ORCH_ID_STORAGE_KEY)
  )
  const [effort, setEffort] = useState<EffortLevel>(loadSavedEffort)
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(loadSavedPermMode)
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null)
  const [poolRefreshing, setPoolRefreshing] = useState(false)

  const [running, setRunning] = useState(false)
  const [streamText, setStreamText] = useState('')
  const [liveTools, setLiveTools] = useState<LiveToolCard[]>([])
  const [statusNote, setStatusNote] = useState('')
  const activeRunSidRef = useRef<string | null>(null)

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme)
    } catch {
      /* ignore */
    }
  }, [theme])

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
        const [list, mcpList, projList] = await Promise.all([
          refreshSessions(),
          harnessClient.listMcpServers().catch(() => []),
          harnessClient.listProjects().catch(() => [])
        ])
        if (alive) {
          setMcpServers(mcpList)
          setProjects(projList)
          const savedProj =
            activeProjectId && activeProjectId !== '__general__'
              ? projList.find((p) => p.id === activeProjectId)
              : undefined
          if (activeProjectId && activeProjectId !== '__general__' && !savedProj) {
            setActiveProjectId(null)
            try {
              localStorage.removeItem(PROJECT_STORAGE_KEY)
            } catch {
              /* ignore */
            }
          }
          if (activeProjectId === '__general__') {
            setWorkspace(null)
            const firstGeneral = list.find((s) => !s.cwd)
            if (firstGeneral) {
              setActiveSessionId(firstGeneral.id)
              await loadSessionEvents(firstGeneral.id)
            }
          } else if (savedProj) {
            setWorkspace(savedProj.path)
            const firstMatch = list.find((s) => normPath(s.cwd) === normPath(savedProj.path))
            if (firstMatch) {
              setActiveSessionId(firstMatch.id)
              await loadSessionEvents(firstMatch.id)
            }
          } else if (list.length > 0) {
            setActiveSessionId(list[0].id)
            setWorkspace(list[0].cwd ?? null)
            await loadSessionEvents(list[0].id)
          }
        }
      }
    }
    void boot()
    const timer = setInterval(() => void refreshHealth(), 10_000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [refreshHealth, refreshSessions, loadSessionEvents]) // eslint-disable-line react-hooks/exhaustive-deps

  const activeProject = useMemo(
    () =>
      activeProjectId && activeProjectId !== '__general__'
        ? projects.find((p) => p.id === activeProjectId) ?? null
        : null,
    [activeProjectId, projects]
  )

  const filteredSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return sessions.filter((s) => {
      if (activeProjectId === '__general__' && s.cwd) return false
      if (activeProject && normPath(s.cwd) !== normPath(activeProject.path)) return false
      if (q && !s.title.toLowerCase().includes(q)) return false
      return true
    })
  }, [sessions, activeProjectId, activeProject, searchQuery])

  const selectProject = async (projId: string | null): Promise<void> => {
    if (running) return
    setActiveProjectId(projId)
    try {
      if (projId) localStorage.setItem(PROJECT_STORAGE_KEY, projId)
      else localStorage.removeItem(PROJECT_STORAGE_KEY)
    } catch {
      /* ignore */
    }
    if (projId === '__general__') {
      setWorkspace(null)
      const firstGeneral = sessions.find((s) => !s.cwd)
      if (firstGeneral) {
        setActiveSessionId(firstGeneral.id)
        await loadSessionEvents(firstGeneral.id)
      } else {
        setActiveSessionId(null)
        setEvents([])
      }
      return
    }
    const proj = projId ? projects.find((p) => p.id === projId) : null
    if (proj) {
      setWorkspace(proj.path)
      const first = sessions.find((s) => normPath(s.cwd) === normPath(proj.path))
      if (first) {
        setActiveSessionId(first.id)
        await loadSessionEvents(first.id)
      } else {
        setActiveSessionId(null)
        setEvents([])
      }
    } else if (sessions.length > 0) {
      setActiveSessionId(sessions[0].id)
      setWorkspace(sessions[0].cwd ?? null)
      await loadSessionEvents(sessions[0].id)
    } else {
      setActiveSessionId(null)
      setWorkspace(null)
      setEvents([])
    }
  }

  const addProject = async (): Promise<void> => {
    if (running) return
    const dir = await window.altoClean.pickFolder()
    if (!dir) return
    try {
      const res = await harnessClient.addProject(dir)
      setProjects(res.projects)
      if (res.project) {
        setActiveProjectId(res.project.id)
        setWorkspace(res.project.path)
        try {
          localStorage.setItem(PROJECT_STORAGE_KEY, res.project.id)
        } catch {
          /* ignore */
        }
        const first = sessions.find((s) => normPath(s.cwd) === normPath(res.project!.path))
        if (first) {
          setActiveSessionId(first.id)
          await loadSessionEvents(first.id)
        } else {
          setActiveSessionId(null)
          setEvents([])
        }
      }
    } catch (err) {
      setStatusNote('تعذّر إضافة المشروع: ' + (err instanceof Error ? err.message : String(err)))
    }
  }

  const removeProject = async (projId: string): Promise<void> => {
    const next = await harnessClient.deleteProject(projId)
    setProjects(next)
    if (activeProjectId === projId) {
      setActiveProjectId(null)
      try {
        localStorage.removeItem(PROJECT_STORAGE_KEY)
      } catch {
        /* ignore */
      }
    }
  }

  const selectSession = async (id: string): Promise<void> => {
    setActiveSessionId(id)
    const found = sessions.find((s) => s.id === id)
    setWorkspace(found?.cwd ?? null)
    await loadSessionEvents(id)
  }

  const createNewSession = async (): Promise<void> => {
    if (running) return
    const targetCwd = activeProject ? activeProject.path : undefined
    const created = await harnessClient.createSession({ cwd: targetCwd })
    setSessions((prev) => [created, ...prev])
    setActiveSessionId(created.id)
    setWorkspace(targetCwd ?? null)
    setEvents([])
    setStreamText('')
    setLiveTools([])
    setStatusNote('')
  }

  const detachSessionFolder = async (): Promise<void> => {
    if (running) return
    setWorkspace(null)
    if (activeSessionId) {
      await harnessClient.updateSession(activeSessionId, { cwd: null })
      await refreshSessions()
    }
  }

  const attachFolderToCurrentSession = async (): Promise<void> => {
    if (running) return
    const dir = await window.altoClean.pickFolder()
    if (!dir) return
    setWorkspace(dir)
    if (activeSessionId) {
      await harnessClient.updateSession(activeSessionId, { cwd: dir })
      await refreshSessions()
    }
  }

  const deleteSession = async (id: string): Promise<void> => {
    await harnessClient.deleteSession(id)
    const list = await refreshSessions()
    if (activeSessionId === id) {
      const next = activeProject
        ? list.find((s) => normPath(s.cwd) === normPath(activeProject.path))
        : list[0]
      if (next) {
        setActiveSessionId(next.id)
        setWorkspace(next.cwd ?? null)
        await loadSessionEvents(next.id)
      } else {
        setActiveSessionId(null)
        setEvents([])
      }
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
        (p.preset === 'ollama' || p.preset === 'custom' || p.preset.startsWith('cli_') || p.hasKey)
    )
  )

  const sendMessage = async (text: string, attachments?: AttachmentInput[]): Promise<void> => {
    let sid = activeSessionId
    const targetCwd = sid
      ? sessions.find((s) => s.id === sid)?.cwd ?? undefined
      : activeProject
        ? activeProject.path
        : undefined
    if (!sid) {
      const title = text.trim() || attachments?.[0]?.name || 'محادثة جديدة'
      const created = await harnessClient.createSession({ title: title.slice(0, 60), cwd: targetCwd })
      sid = created.id
      setActiveSessionId(sid)
      setWorkspace(targetCwd ?? null)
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
        orchestratorProviderId: orchestratorProfileId,
        effort,
        cwd: targetCwd,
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
    if (!nextId) return
    changeMode('manual')
    if (nextId === providers.activeId) return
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

  const selectOrchestrator = (orchId: string | undefined, planExecute: boolean): void => {
    setOrchestratorProfileId(orchId)
    try {
      if (orchId) localStorage.setItem(ORCH_ID_STORAGE_KEY, orchId)
      else localStorage.removeItem(ORCH_ID_STORAGE_KEY)
    } catch {
      /* ignore */
    }
    changeMode(planExecute ? 'plan_execute' : 'auto')
  }

  const changeEffort = (next: EffortLevel): void => {
    setEffort(next)
    try {
      localStorage.setItem(EFFORT_STORAGE_KEY, next)
    } catch {
      /* ignore */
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

  const activeSession = sessions.find((s) => s.id === activeSessionId)
  const displayWorkspace = activeSession ? activeSession.cwd ?? null : activeProject?.path ?? workspace

  const exportSessionMarkdown = (): void => {
    if (!activeSession || events.length === 0) return
    const lines: string[] = [
      `# ${activeSession.title}`,
      displayWorkspace ? `> Project: \`${displayWorkspace}\`` : '',
      ''
    ]
    for (const ev of events) {
      if (ev.type === 'user/message' && ev.text) {
        lines.push('## المستخدم', '', ev.text, '')
      } else if (ev.type === 'assistant/message' && ev.text?.trim()) {
        lines.push(`## Alto Clean${ev.model ? ` (${ev.model})` : ''}`, '', ev.text, '')
      }
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    const safeName = activeSession.title.replace(/[\\/:*?"<>|]+/g, '-').slice(0, 60) || 'chat'
    a.href = url
    a.download = `${safeName}.md`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="app-shell">
      <Sidebar
        sessions={filteredSessions}
        activeId={activeSessionId}
        projects={projects}
        activeProjectId={activeProjectId}
        searchQuery={searchQuery}
        theme={theme}
        version={health.version ?? '0.8.1'}
        mcpCount={enabledMcpServers.length}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onSelectProject={(id) => void selectProject(id)}
        onAddProject={() => void addProject()}
        onRemoveProject={(id) => void removeProject(id)}
        onSearchChange={setSearchQuery}
        onSelect={(id) => void selectSession(id)}
        onNew={() => void createNewSession()}
        onDelete={(id) => void deleteSession(id)}
        onOpenMemory={() => setMemoryOpen(true)}
        onOpenMcp={() => setMcpOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <main className="main-area">
        <header className="topbar">
          <div className="topbar-title-wrap">
            <div className="topbar-title">{activeSession?.title ?? 'محادثة جديدة'}</div>
            {displayWorkspace ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <div className="topbar-sub" title={displayWorkspace}>
                  {displayWorkspace}
                </div>
                <button
                  type="button"
                  className="btn-icon"
                  style={{ padding: 1 }}
                  disabled={running}
                  onClick={() => void detachSessionFolder()}
                  title="فصل المجلد (تحويل لمحادثة عادية)"
                >
                  <X size={11} />
                </button>
              </div>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ fontSize: 11, color: 'var(--muted)' }}>محادثة عادية (بدون مجلد)</span>
                <button
                  type="button"
                  className="btn-icon"
                  style={{ padding: 1, fontSize: 11, gap: 3, color: 'var(--teal)' }}
                  disabled={running}
                  onClick={() => void attachFolderToCurrentSession()}
                  title="ربط مجلد مشروع بهذه المحادثة"
                >
                  <FolderPlus size={11} />
                </button>
              </div>
            )}
          </div>
          <div className="chips">
            <span className="chip" title={health.pid ? `Harness PID ${health.pid}` : 'غير متصل'}>
              <span className={`dot ${health.ok ? 'dot-ok' : 'dot-warn'}`} />
              <span>{health.ok ? 'متصل' : 'غير متصل'}</span>
            </span>
            <button className="btn btn-sm" onClick={() => void restartHarness()} title="إعادة تشغيل المحرك">
              <RefreshCw size={12} />
            </button>
            {activeSession && events.length > 0 && (
              <button
                className="btn btn-sm"
                onClick={exportSessionMarkdown}
                title="تصدير المحادثة كملف Markdown (.md)"
              >
                <Download size={12} />
              </button>
            )}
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
          </div>
        </header>

        <ChatView
          sessionId={activeSessionId}
          events={events}
          running={running}
          streamText={streamText}
          liveTools={liveTools}
          statusNote={statusNote}
          pendingApproval={pendingApproval}
          activeMcpCount={activeMcpIds.length}
          hasProvider={hasProvider}
          profiles={providers.profiles}
          activeProfileId={activeProfile?.id}
          routingMode={routingMode}
          orchestratorProfileId={orchestratorProfileId}
          effort={effort}
          poolRefreshing={poolRefreshing}
          onSelectManualProfile={(id) => void switchActiveProvider(id)}
          onSelectOrchestrator={selectOrchestrator}
          onChangeEffort={changeEffort}
          onRefreshPools={() => void refreshPools()}
          onSend={(t, atts) => void sendMessage(t, atts)}
          onInbox={sendInbox}
          onAbort={abortTurn}
          onApprovalDecision={decideApproval}
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenMemory={() => setMemoryOpen(true)}
          onNewSession={() => void createNewSession()}
        />
      </main>

      {settingsOpen && (
        <SettingsModal
          initial={providers}
          onSaved={(next) => setProviders(next)}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {memoryOpen && (
        <MemoryModal
          workspace={displayWorkspace}
          onClose={() => setMemoryOpen(false)}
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
