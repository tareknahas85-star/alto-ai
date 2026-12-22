import { Download, FolderPlus, Plug, RefreshCw, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { ChatView, type LiveToolCard } from './components/ChatView'
import { McpModal } from './components/McpModal'
import { MemoryModal } from './components/MemoryModal'
import { SettingsModal } from './components/SettingsModal'
import { Sidebar } from './components/Sidebar'
import { SkillsModal } from './components/SkillsModal'
import { harnessClient } from './lib/harness-client'
import { applyDocumentLang, getUiStrings, loadSavedLang, saveLang, type UiLang } from './lib/i18n'
import type {
  ApprovalDecision,
  AttachmentInput,
  EffortLevel,
  McpServerStatus,
  ModelCatalogGroup,
  ModelTarget,
  PendingApproval,
  PermissionMode,
  ProjectRecord,
  PublicProviderState,
  RoutingMode,
  SessionEvent,
  SessionMeta,
  SkillSummary,
  ThemeMode
} from './types'

const MODE_STORAGE_KEY = 'alto-clean:routing-mode'
const PERM_STORAGE_KEY = 'alto-clean:permission-mode'
const THEME_STORAGE_KEY = 'alto-clean:theme'
const SELECTED_MODEL_KEY = 'alto-clean:selected-model'
const ORCH_TARGET_KEY = 'alto-clean:orchestrator-target'
const EFFORT_STORAGE_KEY = 'alto-clean:effort'
const PROJECT_STORAGE_KEY = 'alto-clean:active-project'
const MCP_SELECTION_KEY = 'alto-clean:active-mcp-ids'

function loadSavedMcpIds(): string[] {
  try {
    const raw = localStorage.getItem(MCP_SELECTION_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : []
  } catch {
    return []
  }
}

interface SessionRunState {
  running: boolean
  streamText: string
  liveTools: LiveToolCard[]
  statusNote: string
  pendingApproval: PendingApproval | null
}

const EMPTY_RUN_STATE: SessionRunState = {
  running: false,
  streamText: '',
  liveTools: [],
  statusNote: '',
  pendingApproval: null
}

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

function loadSavedTarget(key: string): ModelTarget | null {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<ModelTarget>
    if (typeof parsed?.providerId === 'string' && typeof parsed?.modelId === 'string' && parsed.providerId && parsed.modelId) {
      return { providerId: parsed.providerId, modelId: parsed.modelId }
    }
  } catch {
    /* ignore */
  }
  return null
}

function normPath(p?: string | null): string {
  if (!p) return ''
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

export function App(): ReactElement {
  const [health, setHealth] = useState<{ ok: boolean; pid?: number; version?: string }>({ ok: false })
  const [providers, setProviders] = useState<PublicProviderState>({ profiles: [] })
  const [catalog, setCatalog] = useState<ModelCatalogGroup[]>([])
  const [sessions, setSessions] = useState<SessionMeta[]>([])
  const [projects, setProjects] = useState<ProjectRecord[]>([])
  const [activeProjectId, setActiveProjectId] = useState<string | null>(() => loadSavedString(PROJECT_STORAGE_KEY) ?? null)
  const [searchQuery, setSearchQuery] = useState('')
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const activeSessionIdRef = useRef<string | null>(null)
  const [eventsBySession, setEventsBySession] = useState<Record<string, SessionEvent[]>>({})
  const [runStates, setRunStates] = useState<Record<string, SessionRunState>>({})
  const [workspace, setWorkspace] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [skillsOpen, setSkillsOpen] = useState(false)
  const [skills, setSkills] = useState<SkillSummary[]>([])
  const [mcpOpen, setMcpOpen] = useState(false)
  const [mcpPopoverOpen, setMcpPopoverOpen] = useState(false)
  const [mcpServers, setMcpServers] = useState<McpServerStatus[]>([])
  const [selectedMcpIds, setSelectedMcpIds] = useState<string[]>(loadSavedMcpIds)
  const [theme, setTheme] = useState<ThemeMode>(loadSavedTheme)
  const [savedLangState] = useState<UiLang | null>(() => loadSavedLang())
  const [lang, setLang] = useState<UiLang>(() => savedLangState ?? 'ar')
  const [langPickerOpen, setLangPickerOpen] = useState<boolean>(() => savedLangState === null)
  const [routingMode, setRoutingMode] = useState<RoutingMode>(loadSavedMode)
  const [selectedModel, setSelectedModel] = useState<ModelTarget | null>(() => loadSavedTarget(SELECTED_MODEL_KEY))
  const [orchestratorTarget, setOrchestratorTarget] = useState<ModelTarget | null>(() => loadSavedTarget(ORCH_TARGET_KEY))
  const [effort, setEffort] = useState<EffortLevel>(loadSavedEffort)
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(loadSavedPermMode)
  const [poolRefreshing, setPoolRefreshing] = useState(false)
  const [globalNote, setGlobalNote] = useState('')
  const [restoredDraft, setRestoredDraft] = useState<{ seq: number; text: string; attachments?: AttachmentInput[] } | null>(null)

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId
  }, [activeSessionId])

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme)
    } catch {
      /* ignore */
    }
  }, [theme])

  useEffect(() => {
    applyDocumentLang(lang)
  }, [lang])

  const changeLang = useCallback((next: UiLang): void => {
    setLang(next)
    saveLang(next)
    applyDocumentLang(next)
    setLangPickerOpen(false)
  }, [])

  const ui = getUiStrings(lang)

  const patchRunState = useCallback(
    (sid: string, updater: (prev: SessionRunState) => SessionRunState): void => {
      setRunStates((prev) => ({
        ...prev,
        [sid]: updater(prev[sid] ?? EMPTY_RUN_STATE)
      }))
    },
    []
  )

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
      setEventsBySession((prev) => ({ ...prev, [sid]: list }))
    } catch {
      setEventsBySession((prev) => ({ ...prev, [sid]: prev[sid] ?? [] }))
    }
  }, [])

  const loadCatalog = useCallback(async (force: boolean = false) => {
    try {
      const res = force
        ? await harnessClient.refreshModelCatalog()
        : await harnessClient.getModelCatalog()
      setCatalog(res.groups)
      return res.groups
    } catch {
      return []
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
        const [list, mcpList, projList, catGroups] = await Promise.all([
          refreshSessions().catch(() => [] as SessionMeta[]),
          harnessClient.listMcpServers().catch(() => null),
          harnessClient.listProjects().catch(() => null),
          loadCatalog(false)
        ])
        if (alive) {
          if (mcpList !== null) setMcpServers(mcpList)
          let savedProj: ProjectRecord | undefined
          if (projList !== null) {
            setProjects(projList)
            savedProj =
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
          }
          if (catGroups.length > 0) setCatalog(catGroups)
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
  }, [refreshHealth, refreshSessions, loadSessionEvents, loadCatalog]) // eslint-disable-line react-hooks/exhaustive-deps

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

  const runningSessionIds = useMemo(
    () => Object.keys(runStates).filter((id) => runStates[id]?.running),
    [runStates]
  )

  const activeRunState = activeSessionId ? runStates[activeSessionId] ?? EMPTY_RUN_STATE : EMPTY_RUN_STATE
  const activeEvents = activeSessionId ? eventsBySession[activeSessionId] ?? [] : []

  const selectProject = async (projId: string | null): Promise<void> => {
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
      }
    } else if (sessions.length > 0) {
      setActiveSessionId(sessions[0].id)
      setWorkspace(sessions[0].cwd ?? null)
      await loadSessionEvents(sessions[0].id)
    } else {
      setActiveSessionId(null)
      setWorkspace(null)
    }
  }

  const addProject = async (): Promise<void> => {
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
        }
      }
    } catch (err) {
      setGlobalNote('تعذّر إضافة المشروع: ' + (err instanceof Error ? err.message : String(err)))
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
    const targetCwd = activeProject ? activeProject.path : undefined
    const created = await harnessClient.createSession({ cwd: targetCwd })
    setSessions((prev) => [created, ...prev])
    setActiveSessionId(created.id)
    setWorkspace(targetCwd ?? null)
    setEventsBySession((prev) => ({ ...prev, [created.id]: [] }))
    setGlobalNote('')
  }

  const detachSessionFolder = async (): Promise<void> => {
    if (activeRunState.running) return
    setWorkspace(null)
    if (activeSessionId) {
      await harnessClient.updateSession(activeSessionId, { cwd: null })
      await refreshSessions()
    }
  }

  const attachFolderToCurrentSession = async (): Promise<void> => {
    if (activeRunState.running) return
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
    setRunStates((prev) => {
      const next = { ...prev }
      delete next[id]
      return next
    })
    setEventsBySession((prev) => {
      const next = { ...prev }
      delete next[id]
      return next
    })
    if (activeSessionId === id) {
      const next = activeProject
        ? list.find((s) => normPath(s.cwd) === normPath(activeProject.path))
        : activeProjectId === '__general__'
          ? list.find((s) => !s.cwd)
          : list[0]
      if (next) {
        setActiveSessionId(next.id)
        setWorkspace(next.cwd ?? null)
        await loadSessionEvents(next.id)
      } else {
        setActiveSessionId(null)
      }
    }
  }

  const restartHarness = async (): Promise<void> => {
    setGlobalNote('جاري إعادة تشغيل محرك Harness...')
    try {
      harnessClient.invalidate()
      await window.altoClean.restartHarness()
      await refreshHealth()
      await Promise.all([refreshSessions(), loadCatalog(false)])
      setGlobalNote('')
    } catch (err) {
      setGlobalNote('فشل إعادة التشغيل: ' + (err instanceof Error ? err.message : String(err)))
    }
  }

  const hasProvider = Boolean(
    catalog.some((g) => g.models.length > 0) ||
      providers.profiles.some(
        (p) =>
          p.enabled &&
          (p.model.trim() || p.autoPool) &&
          (p.preset === 'ollama' || p.preset === 'custom' || p.preset.startsWith('cli_') || p.hasKey)
      )
  )

  const uploadFileToSession = async (file: {
    name: string
    mimeType: string
    dataBase64: string
  }): Promise<{ path: string; sizeBytes: number; name: string; mimeType: string }> => {
    let sid = activeSessionId
    const targetCwd = sid
      ? sessions.find((s) => s.id === sid)?.cwd ?? undefined
      : activeProject
        ? activeProject.path
        : undefined
    if (!sid) {
      const created = await harnessClient.createSession({ title: file.name.slice(0, 60), cwd: targetCwd })
      sid = created.id
      setActiveSessionId(sid)
      setWorkspace(targetCwd ?? null)
      setSessions((prev) => [created, ...prev])
    }
    return harnessClient.uploadSessionFile(sid, { ...file, cwd: targetCwd })
  }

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

    const runSid = sid
    patchRunState(runSid, () => ({
      running: true,
      streamText: '',
      liveTools: [],
      statusNote: 'جاري البدء...',
      pendingApproval: null
    }))

    const unsub = harnessClient.subscribe(runSid, (ev) => {
      if (ev.type === 'routing/selected') {
        patchRunState(runSid, (s) => ({
          ...s,
          statusNote: `⚡ ${ev.intentLabel} ← ${ev.model} (من ${ev.poolSize} مرشحين)`
        }))
      } else if (ev.type === 'stream/delta') {
        patchRunState(runSid, (s) => ({ ...s, streamText: s.streamText + ev.delta, statusNote: '' }))
      } else if (ev.type === 'tool/start') {
        patchRunState(runSid, (s) => ({
          ...s,
          liveTools: [...s.liveTools, { callId: ev.callId, name: ev.name, args: ev.argsPreview, done: false }],
          statusNote: `أداة: ${ev.name}`
        }))
      } else if (ev.type === 'tool/end') {
        patchRunState(runSid, (s) => ({
          ...s,
          liveTools: s.liveTools.map((t) =>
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
          ),
          statusNote: ev.isError ? `خطأ في ${ev.name}` : `انتهت ${ev.name} (${ev.durationMs}ms)`
        }))
      } else if (ev.type === 'provider/retry') {
        patchRunState(runSid, (s) => ({
          ...s,
          statusNote: `إعادة محاولة (${ev.attempt}) على ${ev.model} — ${ev.code}`
        }))
      } else if (ev.type === 'provider/fallback') {
        patchRunState(runSid, (s) => ({
          ...s,
          statusNote: `انتقال احتياطي: ${ev.from} ← ${ev.to}`
        }))
      } else if (ev.type === 'compaction/applied') {
        patchRunState(runSid, (s) => ({ ...s, statusNote: 'تم ضغط السياق تلقائياً للحفاظ على الذاكرة' }))
      } else if (ev.type === 'inbox/claimed') {
        patchRunState(runSid, (s) => ({ ...s, statusNote: 'تم استلام رسالتك وسط التشغيل' }))
      } else if (ev.type === 'approval/request') {
        patchRunState(runSid, (s) => ({
          ...s,
          pendingApproval: {
            approvalId: ev.approvalId,
            turnId: ev.turnId,
            callId: ev.callId,
            toolName: ev.toolName,
            risk: ev.risk,
            summary: ev.summary,
            details: ev.details
          },
          statusNote: `🛡️ بانتظار موافقتك: ${ev.toolName}`
        }))
      } else if (ev.type === 'approval/resolved') {
        patchRunState(runSid, (s) => ({
          ...s,
          pendingApproval: s.pendingApproval?.approvalId === ev.approvalId ? null : s.pendingApproval,
          statusNote: ''
        }))
      }
    })

    setEventsBySession((prev) => ({
      ...prev,
      [runSid]: [
        ...(prev[runSid] ?? []),
        {
          seq: Date.now(),
          ts: Date.now(),
          type: 'user/message',
          text: text.trim() || (attachments?.length ? 'انظر إلى المرفقات.' : ''),
          source: 'user',
          attachments
        }
      ]
    }))

    try {
      await harnessClient.runTurn(runSid, {
        text,
        providerId: selectedModel?.providerId ?? providers.activeId,
        modelId: selectedModel?.modelId,
        orchestratorProviderId: orchestratorTarget?.providerId,
        orchestratorModelId: orchestratorTarget?.modelId,
        effort,
        cwd: targetCwd,
        attachments,
        mode: routingMode,
        permissionMode,
        mcpServerIds: activeMcpIds
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setGlobalNote(`تعذّر إرسال الرسالة: ${msg}`)
      setRestoredDraft({ seq: Date.now(), text, attachments })
    } finally {
      unsub()
      patchRunState(runSid, () => EMPTY_RUN_STATE)
      await loadSessionEvents(runSid)
      await refreshSessions()
    }
  }

  const sendInbox = (text: string): void => {
    const sid = activeSessionId
    if (!sid || !runStates[sid]?.running) return
    void harnessClient.enqueueInbox(sid, text).then((ok) => {
      if (ok) patchRunState(sid, (s) => ({ ...s, statusNote: 'وصلت رسالتك وستُضاف في بداية الخطوة التالية...' }))
    })
  }

  const abortTurn = (): void => {
    const sid = activeSessionId
    if (!sid || !runStates[sid]?.running) return
    patchRunState(sid, (s) => ({ ...s, statusNote: 'جاري إيقاف المهمة وإنهاء العمليات...' }))
    void harnessClient.abort(sid)
  }

  const selectManualModel = (target: ModelTarget): void => {
    setSelectedModel(target)
    try {
      localStorage.setItem(SELECTED_MODEL_KEY, JSON.stringify(target))
    } catch {
      /* ignore */
    }
    changeMode('manual')
  }

  const selectOrchestrator = (target: ModelTarget | null, planExecute: boolean): void => {
    setOrchestratorTarget(target)
    try {
      if (target) localStorage.setItem(ORCH_TARGET_KEY, JSON.stringify(target))
      else localStorage.removeItem(ORCH_TARGET_KEY)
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
    const sid = activeSessionId
    void harnessClient.resolveApproval(approvalId, decision).then(() => {
      if (sid) {
        patchRunState(sid, (s) => ({
          ...s,
          pendingApproval: s.pendingApproval?.approvalId === approvalId ? null : s.pendingApproval
        }))
      }
    })
  }

  const refreshCatalog = async (): Promise<void> => {
    if (poolRefreshing) return
    setPoolRefreshing(true)
    try {
      const groups = await loadCatalog(true)
      const total = groups.reduce((sum, g) => sum + g.models.length, 0)
      setGlobalNote(`تم تحديث قائمة النماذج من جميع المنصات (${total} موديل متاح)`)
      setTimeout(() => setGlobalNote(''), 3000)
    } catch (err) {
      setGlobalNote('تعذّر تحديث النماذج: ' + (err instanceof Error ? err.message : String(err)))
    } finally {
      setPoolRefreshing(false)
    }
  }

  const activeMcpIds = selectedMcpIds.filter((id) =>
    mcpServers.some((s) => s.id === id && s.enabled)
  )
  const enabledMcpServers = mcpServers.filter((s) => s.enabled)

  const toggleSessionMcp = (serverId: string): void => {
    setSelectedMcpIds((prev) => {
      const next = prev.includes(serverId) ? prev.filter((id) => id !== serverId) : [...prev, serverId]
      try {
        localStorage.setItem(MCP_SELECTION_KEY, JSON.stringify(next))
      } catch {
        /* ignore */
      }
      return next
    })
  }

  const enableSessionMcp = (serverId: string): void => {
    setSelectedMcpIds((prev) => {
      if (prev.includes(serverId)) return prev
      const next = [...prev, serverId]
      try {
        localStorage.setItem(MCP_SELECTION_KEY, JSON.stringify(next))
      } catch {
        /* ignore */
      }
      return next
    })
  }

  const disableSessionMcp = (serverId: string): void => {
    setSelectedMcpIds((prev) => {
      if (!prev.includes(serverId)) return prev
      const next = prev.filter((id) => id !== serverId)
      try {
        localStorage.setItem(MCP_SELECTION_KEY, JSON.stringify(next))
      } catch {
        /* ignore */
      }
      return next
    })
  }

  const activeSession = sessions.find((s) => s.id === activeSessionId)
  const displayWorkspace = activeSession ? activeSession.cwd ?? null : activeProject?.path ?? workspace
  const enabledSkillsCount = useMemo(() => skills.filter((s) => s.enabled).length, [skills])

  useEffect(() => {
    if (!health.ok) return
    let alive = true
    void harnessClient
      .listSkills(displayWorkspace ?? undefined)
      .then((list) => {
        if (alive) setSkills(list)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [health.ok, displayWorkspace])

  const exportSessionMarkdown = (): void => {
    if (!activeSession || activeEvents.length === 0) return
    const lines: string[] = [
      `# ${activeSession.title}`,
      displayWorkspace ? `> Project: \`${displayWorkspace}\`` : '',
      ''
    ]
    for (const ev of activeEvents) {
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
        runningSessionIds={runningSessionIds}
        projects={projects}
        activeProjectId={activeProjectId}
        searchQuery={searchQuery}
        theme={theme}
        lang={lang}
        version={health.version ?? '1.3.0'}
        skillsCount={enabledSkillsCount}
        mcpCount={enabledMcpServers.length}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onToggleLang={() => changeLang(lang === 'ar' ? 'en' : 'ar')}
        onSelectProject={(id) => void selectProject(id)}
        onAddProject={() => void addProject()}
        onRemoveProject={(id) => void removeProject(id)}
        onSearchChange={setSearchQuery}
        onSelect={(id) => void selectSession(id)}
        onNew={() => void createNewSession()}
        onDelete={(id) => void deleteSession(id)}
        onOpenMemory={() => setMemoryOpen(true)}
        onOpenSkills={() => setSkillsOpen(true)}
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
                  disabled={activeRunState.running}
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
                  disabled={activeRunState.running}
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
            {activeSession && activeEvents.length > 0 && (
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
              disabled={activeRunState.running}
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
                  disabled={activeRunState.running}
                  onClick={() => setMcpPopoverOpen((v) => !v)}
                  title="الموصلات وخوادم MCP المفعّلة (تُحفظ تلقائياً)"
                >
                  <Plug size={12} />
                  الموصلات ({activeMcpIds.length})
                </button>
                {mcpPopoverOpen && (
                  <div className="mcp-popover">
                    <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 4 }}>
                      الموصلات وخوادم MCP المفعّلة (تُحفظ تلقائياً):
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
          events={activeEvents}
          running={activeRunState.running}
          streamText={activeRunState.streamText}
          liveTools={activeRunState.liveTools}
          statusNote={activeRunState.statusNote || globalNote}
          pendingApproval={activeRunState.pendingApproval}
          activeMcpCount={activeMcpIds.length}
          skills={skills}
          activeSkillsCount={enabledSkillsCount}
          hasProvider={hasProvider}
          profiles={providers.profiles}
          catalog={catalog}
          selectedModel={selectedModel}
          routingMode={routingMode}
          orchestratorTarget={orchestratorTarget}
          effort={effort}
          poolRefreshing={poolRefreshing}
          onSelectManualModel={selectManualModel}
          onSelectOrchestrator={selectOrchestrator}
          onChangeEffort={changeEffort}
          onRefreshCatalog={() => void refreshCatalog()}
          onSend={(t, atts) => void sendMessage(t, atts)}
          restoredDraft={restoredDraft}
          onUploadFile={uploadFileToSession}
          onInbox={sendInbox}
          onAbort={abortTurn}
          onApprovalDecision={decideApproval}
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenMemory={() => setMemoryOpen(true)}
          onOpenSkills={() => setSkillsOpen(true)}
          onNewSession={() => void createNewSession()}
        />
      </main>

      {settingsOpen && (
        <SettingsModal
          initial={providers}
          lang={lang}
          onChangeLang={changeLang}
          onSaved={(next) => {
            setProviders(next)
            void loadCatalog(true)
          }}
          onClose={() => {
            setSettingsOpen(false)
            void loadCatalog(false)
          }}
        />
      )}

      {memoryOpen && (
        <MemoryModal
          workspace={displayWorkspace}
          lang={lang}
          onClose={() => setMemoryOpen(false)}
        />
      )}

      {skillsOpen && (
        <SkillsModal
          workspace={displayWorkspace}
          lang={lang}
          initialSkills={skills}
          onUpdated={(next) => setSkills(next)}
          onClose={() => {
            setSkillsOpen(false)
            void harnessClient
              .listSkills(displayWorkspace ?? undefined)
              .then(setSkills)
              .catch(() => {})
          }}
        />
      )}

      {langPickerOpen && (
        <div className="modal-backdrop">
          <div className="modal" style={{ width: 'min(480px, 100%)' }}>
            <div className="modal-head">
              <h3>{ui.welcomeTitle}</h3>
            </div>
            <div className="modal-body">
              <div style={{ fontSize: 12.5, color: 'var(--muted)', textAlign: 'center' }}>
                {ui.welcomeSub}
              </div>
              <div className="welcome-lang-grid">
                <button type="button" className="welcome-lang-card" onClick={() => changeLang('ar')}>
                  <span style={{ fontSize: 22 }}>🇸🇦</span>
                  <span>العربية</span>
                  <span style={{ fontSize: 11, color: 'var(--muted)' }}>يمين إلى يسار (RTL)</span>
                </button>
                <button type="button" className="welcome-lang-card" onClick={() => changeLang('en')}>
                  <span style={{ fontSize: 22 }}>🇬🇧</span>
                  <span>English</span>
                  <span style={{ fontSize: 11, color: 'var(--muted)' }}>Left to right (LTR)</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {mcpOpen && (
        <McpModal
          initial={mcpServers}
          activeMcpIds={activeMcpIds}
          onEnableMcpId={enableSessionMcp}
          onDisableMcpId={disableSessionMcp}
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
