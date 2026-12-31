import { Download, FolderPlus, ListChecks, Plug, RefreshCw, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { AboutModal } from './components/AboutModal'
import { ChatView, type LiveToolCard } from './components/ChatView'
import { DesignOptionsCard } from './components/DesignOptionsCard'
import { McpModal } from './components/McpModal'
import { ContextMeter } from './components/ContextMeter'
import { MemoryModal } from './components/MemoryModal'
import { OwnerAskCard } from './components/OwnerAskCard'
import { SettingsModal } from './components/SettingsModal'
import { Sidebar } from './components/Sidebar'
import { SkillsModal } from './components/SkillsModal'
import { StepsPanel } from './components/StepsPanel'
import { waitForHealth } from './lib/boot'
import { harnessClient } from './lib/harness-client'
import { applyDocumentLang, getUiStrings, loadSavedLang, saveLang, type UiLang } from './lib/i18n'
import { modeForNewChat, queueApproval, removeApproval } from './lib/ui-rules'
import type {
  ApprovalDecision,
  AttachmentInput,
  DesignOption,
  EffortLevel,
  McpServerStatus,
  ModelCatalogGroup,
  ModelTarget,
  OrchestratorStateResponse,
  PendingApproval,
  PermissionMode,
  ProjectNotebook,
  ProjectRecord,
  PublicProviderState,
  RoutingMode,
  SessionEvent,
  SessionMeta,
  SkillSummary,
  ThemeMode,
  UpdateCheckResult
} from './types'

const MODE_STORAGE_KEY = 'alto-clean:routing-mode'
const PERM_STORAGE_KEY = 'alto-clean:permission-mode'
const THEME_STORAGE_KEY = 'alto-clean:theme'
const SELECTED_MODEL_KEY = 'alto-clean:selected-model'
const ORCH_TARGET_KEY = 'alto-clean:orchestrator-target'
const EFFORT_STORAGE_KEY = 'alto-clean:effort'
const PROJECT_STORAGE_KEY = 'alto-clean:active-project'
const MCP_SELECTION_KEY = 'alto-clean:active-mcp-ids'
const SESSION_PREFS_KEY = 'alto-clean:session-model-prefs'

interface SessionModelPref {
  routingMode: RoutingMode
  selectedModel: ModelTarget | null
  orchestratorTarget: ModelTarget | null
  effort: EffortLevel
}

function loadSessionModelPrefs(): Record<string, SessionModelPref> {
  try {
    const raw = localStorage.getItem(SESSION_PREFS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, SessionModelPref>)
      : {}
  } catch {
    return {}
  }
}

function saveSessionModelPrefs(prefs: Record<string, SessionModelPref>): void {
  try {
    localStorage.setItem(SESSION_PREFS_KEY, JSON.stringify(prefs))
  } catch {
    /* ignore */
  }
}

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
  /** Waiting approvals, oldest first; the chat shows the first. */
  approvals: PendingApproval[]
}

const EMPTY_RUN_STATE: SessionRunState = {
  running: false,
  streamText: '',
  liveTools: [],
  statusNote: '',
  approvals: []
}

function loadSavedMode(): RoutingMode {
  try {
    const raw = localStorage.getItem(MODE_STORAGE_KEY)
    if (raw === 'auto' || raw === 'manual' || raw === 'plan_execute') return modeForNewChat(raw)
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
  const [sessionModelPrefs, setSessionModelPrefs] = useState<Record<string, SessionModelPref>>(loadSessionModelPrefs)
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(loadSavedPermMode)
  const [poolRefreshing, setPoolRefreshing] = useState(false)
  const [globalNote, setGlobalNote] = useState('')
  const [restoredDraft, setRestoredDraft] = useState<{ seq: number; text: string; attachments?: AttachmentInput[] } | null>(null)
  const [stepsOpen, setStepsOpen] = useState(false)
  const [notebook, setNotebook] = useState<ProjectNotebook | null>(null)
  const [designOptions, setDesignOptions] = useState<DesignOption[]>([])
  const [orchAsk, setOrchAsk] = useState<Extract<OrchestratorStateResponse['pick'], { kind: 'ask_owner' }> | null>(null)
  const [pendingPrompt, setPendingPrompt] = useState<{ text: string; attachments?: AttachmentInput[] } | null>(null)
  const [freeApprovedSessions, setFreeApprovedSessions] = useState<Record<string, boolean>>({})
  const [aboutOpen, setAboutOpen] = useState(false)
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null)
  const didCheckUpdatesRef = useRef(false)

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

  const notifyBackground = useCallback((title: string, body: string): void => {
    try {
      if (document.hasFocus() || typeof Notification === 'undefined') return
      if (Notification.permission === 'granted') {
        new Notification(title, { body })
      } else if (Notification.permission === 'default') {
        void Notification.requestPermission().then((perm) => {
          if (perm === 'granted') new Notification(title, { body })
        })
      }
    } catch {
      /* ignore notification errors */
    }
  }, [])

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

      const ok = await waitForHealth(refreshHealth, { isAlive: () => alive })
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

  const [contentHits, setContentHits] = useState<ReadonlySet<string>>(new Set())
  useEffect(() => {
    const q = searchQuery.trim()
    setContentHits(new Set())
    if (q.length < 2) return
    let alive = true
    const timer = setTimeout(() => {
      void harnessClient
        .searchSessions(q)
        .then((ids) => {
          if (alive) setContentHits(new Set(ids))
        })
        .catch(() => {})
    }, 250)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [searchQuery])

  const filteredSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return sessions.filter((s) => {
      if (activeProjectId === '__general__' && s.cwd) return false
      if (activeProject && normPath(s.cwd) !== normPath(activeProject.path)) return false
      if (q && !s.title.toLowerCase().includes(q) && !contentHits.has(s.id)) return false
      return true
    })
  }, [sessions, activeProjectId, activeProject, searchQuery, contentHits])

  const runningSessionIds = useMemo(
    () => Object.keys(runStates).filter((id) => runStates[id]?.running),
    [runStates]
  )

  const pendingApprovalSessionIds = useMemo(
    () => Object.keys(runStates).filter((id) => Boolean(runStates[id]?.approvals.length)),
    [runStates]
  )

  const syncPendingApprovals = useCallback(async (): Promise<void> => {
    try {
      const list = await harnessClient.listPendingApprovals()
      const bySession = new Map<string, typeof list>()
      for (const item of list) {
        if (item.sessionId) bySession.set(item.sessionId, [...(bySession.get(item.sessionId) ?? []), item])
      }
      const idsOf = (queue: PendingApproval[]): string => queue.map((a) => a.approvalId).join()
      setRunStates((prev) => {
        const next: Record<string, SessionRunState> = { ...prev }
        let changed = false
        for (const [sid, cur] of Object.entries(prev)) {
          const approvals = bySession.get(sid) ?? []
          if (idsOf(cur.approvals) !== idsOf(approvals)) {
            next[sid] = { ...cur, approvals }
            changed = true
          }
        }
        for (const [sid, approvals] of bySession.entries()) {
          if (!prev[sid]) {
            next[sid] = { ...EMPTY_RUN_STATE, approvals }
            changed = true
          }
        }
        return changed ? next : prev
      })
    } catch {
      /* ignore transient fetch error */
    }
  }, [])

  useEffect(() => {
    if (!health.ok) return
    void syncPendingApprovals()
  }, [health.ok, activeSessionId, syncPendingApprovals])

  useEffect(() => {
    if (!health.ok || didCheckUpdatesRef.current) return
    didCheckUpdatesRef.current = true
    const timer = setTimeout(() => {
      void harnessClient
        .checkForUpdates()
        .then((res) => setUpdateInfo(res))
        .catch(() => {})
    }, 3000)
    return () => clearTimeout(timer)
  }, [health.ok])

  useEffect(() => {
    return harnessClient.onReconnect(() => {
      void syncPendingApprovals()
    })
  }, [syncPendingApprovals])

  const activeRunState = activeSessionId ? runStates[activeSessionId] ?? EMPTY_RUN_STATE : EMPTY_RUN_STATE
  const activeEvents = activeSessionId ? eventsBySession[activeSessionId] ?? [] : []
  const currentPref = activeSessionId ? sessionModelPrefs[activeSessionId] : undefined
  const activeRoutingMode = currentPref?.routingMode ?? routingMode
  const activeSelectedModel = currentPref ? currentPref.selectedModel : selectedModel
  const activeOrchTarget = currentPref ? currentPref.orchestratorTarget : orchestratorTarget
  const activeEffort = currentPref?.effort ?? effort

  const setPrefForSession = (sid: string, pref: SessionModelPref): void => {
    setSessionModelPrefs((prev) => {
      const next = { ...prev, [sid]: pref }
      saveSessionModelPrefs(next)
      return next
    })
  }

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
      setGlobalNote(ui.noteAddProjectFail(err instanceof Error ? err.message : String(err)))
    }
  }

  const removeProject = async (projId: string): Promise<void> => {
    if (!window.confirm(ui.confirmRemoveProject)) return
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
    setPrefForSession(created.id, {
      routingMode: modeForNewChat(activeRoutingMode),
      selectedModel: activeSelectedModel,
      orchestratorTarget: activeOrchTarget,
      effort: activeEffort
    })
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
    // An unreadable list must still warn, so it is told apart from "no files".
    const files = await harnessClient.listSessionFiles(id).catch(() => null)
    if (!window.confirm(ui.confirmDeleteSession(files))) return
    // Stop running turn before deleting session (#36)
    if (runStates[id]?.running) {
      await harnessClient.abort(id).catch(() => {})
    }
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
    setSessionModelPrefs((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      saveSessionModelPrefs(next)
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
    setGlobalNote(ui.noteRestarting)
    try {
      harnessClient.invalidate()
      await window.altoClean.restartHarness()
      await refreshHealth()
      await Promise.all([refreshSessions(), loadCatalog(false)])
      setGlobalNote('')
    } catch (err) {
      setGlobalNote(ui.noteRestartFail(err instanceof Error ? err.message : String(err)))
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

  const sendMessage = async (
    text: string,
    attachments?: AttachmentInput[],
    opts?: { skipDesignCheck?: boolean; allowFreeOrchestrator?: boolean }
  ): Promise<void> => {
    let sid = activeSessionId
    const targetCwd = sid
      ? sessions.find((s) => s.id === sid)?.cwd ?? undefined
      : activeProject
        ? activeProject.path
        : undefined
    if (!sid) {
      const cleanedTitle = text.replace(/\[Saved attachment on disk:[^\]]*\]/gi, '').replace(/\s+/g, ' ').trim()
      const title = cleanedTitle || attachments?.[0]?.name || ui.defaultSessionTitle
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
      statusNote: ui.noteStarting,
      approvals: []
    }))

    // Restore any pending approvals if reconnecting mid-turn (#28)
    void harnessClient
      .listPendingApprovals(runSid)
      .then((list) => {
        if (list.length > 0) {
          patchRunState(runSid, (s) => ({ ...s, approvals: list.reduce(queueApproval, s.approvals) }))
        }
      })
      .catch(() => {})

    const unsub = harnessClient.subscribe(runSid, (ev) => {
      if (ev.type === 'routing/selected') {
        patchRunState(runSid, (s) => ({
          ...s,
          statusNote: ui.noteRouting(ev.intentLabel, ev.model, ev.poolSize)
        }))
      } else if (ev.type === 'stream/delta') {
        patchRunState(runSid, (s) => ({ ...s, streamText: s.streamText + ev.delta, statusNote: '' }))
      } else if (ev.type === 'tool/start') {
        patchRunState(runSid, (s) => ({
          ...s,
          liveTools: [...s.liveTools, { callId: ev.callId, name: ev.name, args: ev.argsPreview, done: false }],
          statusNote: ui.noteToolRunning(ev.name)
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
          statusNote: ev.isError ? ui.noteToolError(ev.name) : ui.noteToolDone(ev.name, ev.durationMs)
        }))
      } else if (ev.type === 'provider/retry') {
        // Reset streamText on retry so failed-provider partial text does not corrupt answer (#32)
        patchRunState(runSid, (s) => ({
          ...s,
          streamText: '',
          statusNote: ui.noteRetry(ev.attempt, ev.model, ev.code)
        }))
      } else if (ev.type === 'provider/fallback') {
        // Reset streamText on fallback (#32)
        patchRunState(runSid, (s) => ({
          ...s,
          streamText: '',
          statusNote: ui.noteFallback(ev.from, ev.to)
        }))
      } else if (ev.type === 'compaction/applied') {
        patchRunState(runSid, (s) => ({ ...s, statusNote: ui.noteCompacted }))
      } else if (ev.type === 'inbox/claimed') {
        patchRunState(runSid, (s) => ({ ...s, statusNote: ui.noteInboxClaimed }))
      } else if (ev.type === 'approval/request') {
        notifyBackground(ui.notifApprovalTitle, `${ev.toolName}: ${ev.summary}`)
        patchRunState(runSid, (s) => ({
          ...s,
          approvals: queueApproval(s.approvals, {
            approvalId: ev.approvalId,
            turnId: ev.turnId,
            callId: ev.callId,
            toolName: ev.toolName,
            risk: ev.risk,
            summary: ev.summary,
            details: ev.details
          }),
          statusNote: ui.noteWaitingApproval(ev.toolName)
        }))
      } else if (ev.type === 'approval/resolved') {
        patchRunState(runSid, (s) => ({
          ...s,
          approvals: removeApproval(s.approvals, ev.approvalId),
          statusNote: ''
        }))
      } else if (ev.type === 'turn/completed') {
        notifyBackground(ui.notifDoneTitle, ev.model)
      } else if (ev.type === 'turn/failed') {
        notifyBackground(ui.notifFailTitle, ev.message)
      }
    })

    // Re-sending after a design or owner question replaces the bubble that was held on screen.
    const resend = Boolean(opts?.skipDesignCheck || opts?.allowFreeOrchestrator)
    setEventsBySession((prev) => ({
      ...prev,
      [runSid]: [
        ...(prev[runSid] ?? []).filter((e) => !(resend && e.type === 'user/message' && e.seq > 1_000_000_000)),
        {
          seq: Date.now(),
          ts: Date.now(),
          type: 'user/message',
          text: text.trim() || (attachments?.length ? ui.seeAttachmentsPrompt : ''),
          source: 'user',
          attachments
        }
      ]
    }))

    let waitingOnOwner = false
    try {
      const effectiveAllowFree = opts?.allowFreeOrchestrator === true || Boolean(freeApprovedSessions[runSid])
      const turnPref = sessionModelPrefs[runSid]
      const turnMode = turnPref?.routingMode ?? activeRoutingMode
      const turnSelected = turnPref ? turnPref.selectedModel : activeSelectedModel
      const turnOrch = turnPref ? turnPref.orchestratorTarget : activeOrchTarget
      const turnEffort = turnPref?.effort ?? activeEffort
      const turnResp = await harnessClient.runTurn(runSid, {
        text,
        providerId: turnSelected?.providerId ?? providers.activeId,
        modelId: turnSelected?.modelId,
        orchestratorProviderId: turnOrch?.providerId,
        orchestratorModelId: turnOrch?.modelId,
        effort: turnEffort,
        cwd: targetCwd,
        attachments,
        mode: turnMode,
        permissionMode,
        mcpServerIds: activeMcpIds,
        checkDesign: !opts?.skipDesignCheck && Boolean(targetCwd),
        allowFreeOrchestrator: effectiveAllowFree
      })
      waitingOnOwner = turnResp.status === 'needs_design' || turnResp.status === 'ask_owner'
      if (turnResp.status === 'step_blocked') {
        setPendingPrompt(null)
        const blocked = ui.noteStepBlocked(
          turnResp.title,
          turnResp.reason,
          turnResp.resetsAt ? new Date(turnResp.resetsAt).toLocaleString(lang === 'ar' ? 'ar-SY' : 'en-GB', { dateStyle: 'short', timeStyle: 'short' }) : undefined
        )
        setGlobalNote(turnResp.notRestored.length > 0 ? `${blocked}\n${ui.undoNotRestored(turnResp.notRestored.join('، '))}` : blocked)
      } else if (turnResp.status === 'needs_design') {
        setDesignOptions(turnResp.options)
        setPendingPrompt({ text, attachments })
      } else if (turnResp.status === 'ask_owner') {
        setOrchAsk(turnResp.pick)
        setPendingPrompt({ text, attachments })
      } else {
        setPendingPrompt(null)
      }
    } catch (err) {
      const code = (err as { code?: string })?.code
      if (code === 'ABORTED') {
        setGlobalNote(ui.noteAborted)
      } else {
        const msg = err instanceof Error ? err.message : String(err)
        setGlobalNote(ui.noteSendFail(msg))
      }
      // Avoid duplicating a user message that was already persisted on the server
      let alreadyPersisted = false
      try {
        const serverEvents = await harnessClient.getEvents(runSid)
        const trimmed = text.trim()
        const tail = serverEvents.slice(-8)
        alreadyPersisted = tail.some(
          (ev) => ev.type === 'user/message' && (ev.text ?? '').trim() === trimmed
        )
      } catch {
        alreadyPersisted = false
      }
      if (!alreadyPersisted) {
        setRestoredDraft({ seq: Date.now(), text, attachments })
      }
    } finally {
      unsub()
      patchRunState(runSid, () => EMPTY_RUN_STATE)
      if (!waitingOnOwner) await loadSessionEvents(runSid)
      await refreshSessions()
      if (targetCwd) {
        void harnessClient.getProjectNotebook(targetCwd).then(setNotebook).catch(() => {})
      }
    }
  }

  const sendInbox = (text: string): void => {
    const sid = activeSessionId
    if (!sid || !runStates[sid]?.running) return
    void harnessClient.enqueueInbox(sid, text).then((ok) => {
      if (ok) patchRunState(sid, (s) => ({ ...s, statusNote: ui.noteInboxQueued }))
    })
  }

  const abortTurn = (): void => {
    const sid = activeSessionId
    if (!sid || !runStates[sid]?.running) return
    patchRunState(sid, (s) => ({ ...s, statusNote: ui.noteAborting }))
    void harnessClient.abort(sid)
  }

  const selectManualModel = (target: ModelTarget): void => {
    setSelectedModel(target)
    try {
      localStorage.setItem(SELECTED_MODEL_KEY, JSON.stringify(target))
    } catch {
      /* ignore */
    }
    if (activeSessionId) {
      setPrefForSession(activeSessionId, {
        routingMode: 'manual',
        selectedModel: target,
        orchestratorTarget: activeOrchTarget,
        effort: activeEffort
      })
    } else {
      changeMode('manual')
    }
  }

  const selectOrchestrator = (target: ModelTarget | null, planExecute: boolean): void => {
    const nextMode: RoutingMode = planExecute ? 'plan_execute' : 'auto'
    setOrchestratorTarget(target)
    try {
      if (target) localStorage.setItem(ORCH_TARGET_KEY, JSON.stringify(target))
      else localStorage.removeItem(ORCH_TARGET_KEY)
    } catch {
      /* ignore */
    }
    if (activeSessionId) {
      setPrefForSession(activeSessionId, {
        routingMode: nextMode,
        selectedModel: activeSelectedModel,
        orchestratorTarget: target,
        effort: activeEffort
      })
    } else {
      changeMode(nextMode)
    }
  }

  const changeEffort = (next: EffortLevel): void => {
    setEffort(next)
    try {
      localStorage.setItem(EFFORT_STORAGE_KEY, next)
    } catch {
      /* ignore */
    }
    if (activeSessionId) {
      setPrefForSession(activeSessionId, {
        routingMode: activeRoutingMode,
        selectedModel: activeSelectedModel,
        orchestratorTarget: activeOrchTarget,
        effort: next
      })
    }
  }

  const changeMode = (next: RoutingMode): void => {
    setRoutingMode(next)
    try {
      localStorage.setItem(MODE_STORAGE_KEY, next)
    } catch {
      /* ignore */
    }
    if (activeSessionId) {
      setPrefForSession(activeSessionId, {
        routingMode: next,
        selectedModel: activeSelectedModel,
        orchestratorTarget: activeOrchTarget,
        effort: activeEffort
      })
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
          approvals: removeApproval(s.approvals, approvalId)
        }))
      }
    })
  }

  const forkFromMessage = (upToSeq: number): void => {
    const sid = activeSessionId
    if (!sid || activeRunState.running) return
    void harnessClient
      .forkSession(sid, upToSeq)
      .then(async (forked) => {
        setSessions((prev) => [forked, ...prev])
        setPrefForSession(forked.id, {
          routingMode: activeRoutingMode,
          selectedModel: activeSelectedModel,
          orchestratorTarget: activeOrchTarget,
          effort: activeEffort
        })
        setActiveSessionId(forked.id)
        setWorkspace(forked.cwd ?? null)
        await loadSessionEvents(forked.id)
        setGlobalNote(ui.forkCreatedNote)
        setTimeout(() => setGlobalNote(''), 3000)
      })
      .catch((err) => {
        setGlobalNote(ui.noteSendFail(err instanceof Error ? err.message : String(err)))
      })
  }

  const refreshCatalog = async (): Promise<void> => {
    if (poolRefreshing) return
    setPoolRefreshing(true)
    try {
      const groups = await loadCatalog(true)
      const total = groups.reduce((sum, g) => sum + g.models.length, 0)
      setGlobalNote(ui.noteCatalogRefreshed(total))
      setTimeout(() => setGlobalNote(''), 3000)
    } catch (err) {
      setGlobalNote(ui.noteCatalogFail(err instanceof Error ? err.message : String(err)))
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

  useEffect(() => {
    if (!displayWorkspace) {
      setNotebook(null)
      return
    }
    if (!health.ok) return
    let alive = true
    void harnessClient
      .getProjectNotebook(displayWorkspace)
      .then((nb) => {
        if (alive) setNotebook(nb)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [health.ok, displayWorkspace, stepsOpen])

  const exportSessionMarkdown = (): void => {
    if (!activeSession || activeEvents.length === 0) return
    const lines: string[] = [
      `# ${activeSession.title}`,
      displayWorkspace ? `> Project: \`${displayWorkspace}\`` : '',
      ''
    ]
    for (const ev of activeEvents) {
      if (ev.type === 'user/message' && ev.text) {
        lines.push(`## ${ui.userLabel}`, '', ev.text, '')
      } else if (ev.type === 'assistant/message' && ev.text?.trim()) {
        lines.push(`## Alto${ev.model ? ` (${ev.model})` : ''}`, '', ev.text, '')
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
        pendingApprovalSessionIds={pendingApprovalSessionIds}
        projects={projects}
        activeProjectId={activeProjectId}
        searchQuery={searchQuery}
        theme={theme}
        lang={lang}
        version={health.version ?? ''}
        skillsCount={enabledSkillsCount}
        mcpCount={enabledMcpServers.length}
        updateAvailableVersion={updateInfo?.updateAvailable ? updateInfo.latestVersion ?? null : null}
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
        onOpenAbout={() => setAboutOpen(true)}
      />

      <main className="main-area">
        <header className="topbar">
          <div className="topbar-title-wrap">
            <div className="topbar-title-row">
              <span
                className={`dot ${health.ok ? 'dot-ok' : 'dot-warn'}`}
                title={health.ok ? (health.pid ? `${ui.connected} · PID ${health.pid}` : ui.connected) : ui.disconnected}
              />
              <div className="topbar-title" dir="auto">{activeSession?.title ?? ui.defaultSessionTitle}</div>
            </div>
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
                  title={ui.detachFolder}
                >
                  <X size={11} />
                </button>
              </div>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ fontSize: 11, color: 'var(--muted)' }}>{ui.generalChats}</span>
                <button
                  type="button"
                  className="btn-icon"
                  style={{ padding: 1, fontSize: 11, gap: 3, color: 'var(--teal)' }}
                  disabled={activeRunState.running}
                  onClick={() => void attachFolderToCurrentSession()}
                  title={ui.attachFolder}
                >
                  <FolderPlus size={11} />
                </button>
              </div>
            )}
          </div>
          <div className="chips">
            <button
              className={`btn btn-sm ${stepsOpen ? 'btn-primary' : ''}`}
              onClick={() => {
                const next = !stepsOpen
                setStepsOpen(next)
                if (next && displayWorkspace) {
                  void harnessClient.getProjectNotebook(displayWorkspace).then(setNotebook).catch(() => {})
                }
              }}
              title={ui.stepsPanelTitle}
            >
              <ListChecks size={12} />
              <span style={{ fontSize: 11.5 }}>{ui.stepsPanelToggle}</span>
            </button>
            {activeSession && activeEvents.length > 0 && (
              <ContextMeter sessionId={activeSession.id} version={activeEvents.length} disabled={activeRunState.running} lang={lang} />
            )}
            {activeSession && activeEvents.length > 0 && (
              <button
                className="btn btn-sm"
                onClick={exportSessionMarkdown}
                title={ui.exportMd}
              >
                <Download size={12} />
              </button>
            )}
            <select
              className="perm-select"
              value={permissionMode}
              onChange={(e) => changePermissionMode(e.target.value as PermissionMode)}
              disabled={activeRunState.running}
              title={ui.permTitle}
            >
              <option value="smart">{ui.permSmart}</option>
              <option value="strict">{ui.permStrict}</option>
              <option value="auto">{ui.permAuto}</option>
            </select>
            {enabledMcpServers.length > 0 && (
              <div className="mcp-popover-wrap">
                <button
                  type="button"
                  className={`chip ${activeMcpIds.length > 0 ? 'mcp-active-chip' : ''}`}
                  style={{ cursor: 'pointer', gap: 5 }}
                  disabled={activeRunState.running}
                  onClick={() => setMcpPopoverOpen((v) => !v)}
                  title={ui.mcpPopoverTitle}
                >
                  <Plug size={12} />
                  {ui.connectors} ({activeMcpIds.length})
                </button>
                {mcpPopoverOpen && (
                  <div className="mcp-popover">
                    <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 4 }}>
                      {ui.mcpPopoverTitle}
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
            <button className="btn-icon" onClick={() => void restartHarness()} title={ui.restartHarness}>
              <RefreshCw size={13} />
            </button>
          </div>
        </header>

        <ChatView
          question={
            <>
    {orchAsk && (
            <OwnerAskCard
              resetsAt={orchAsk.resetsAt}
              reason={orchAsk.reason}
              hasFreeOption={Boolean(orchAsk.freeOption)}
              lang={lang}
              onWait={() => {
                const p = pendingPrompt
                if (p) setRestoredDraft({ seq: Date.now(), text: p.text, attachments: p.attachments })
                setOrchAsk(null)
                setPendingPrompt(null)
              }}
              onUseFree={() => {
                const p = pendingPrompt
                if (activeSessionId) {
                  setFreeApprovedSessions((prev) => ({ ...prev, [activeSessionId]: true }))
                }
                setOrchAsk(null)
                setPendingPrompt(null)
                if (p) {
                  void sendMessage(p.text, p.attachments, {
                    allowFreeOrchestrator: true,
                    skipDesignCheck: true
                  })
                }
              }}
              onStop={() => {
                const p = pendingPrompt
                if (p) setRestoredDraft({ seq: Date.now(), text: p.text, attachments: p.attachments })
                setOrchAsk(null)
                setPendingPrompt(null)
              }}
            />
          )}

          {designOptions.length > 0 && displayWorkspace && (
            <DesignOptionsCard
              options={designOptions}
              lang={lang}
              onPick={(idx, dest) => {
                const p = pendingPrompt
                void harnessClient
                  .chooseDesignOption(displayWorkspace, idx, dest)
                  .then((res) => {
                    setDesignOptions([])
                    setPendingPrompt(null)
                    setGlobalNote(ui.designChosenNote(res.chosen.name))
                    return harnessClient.getProjectNotebook(displayWorkspace)
                  })
                  .then((nb) => {
                    if (nb) setNotebook(nb)
                    if (p) {
                      void sendMessage(p.text, p.attachments, { skipDesignCheck: true })
                    }
                  })
                  .catch(() => {})
              }}
              onSkip={() => {
                const p = pendingPrompt
                setDesignOptions([])
                setPendingPrompt(null)
                if (p) {
                  void sendMessage(p.text, p.attachments, { skipDesignCheck: true })
                }
              }}
            />
          )}
            </>
          }
          sessionId={activeSessionId}
          cwd={displayWorkspace}
          events={activeEvents}
          running={activeRunState.running}
          streamText={activeRunState.streamText}
          liveTools={activeRunState.liveTools}
          statusNote={activeRunState.statusNote || globalNote}
          pendingApproval={activeRunState.approvals[0] ?? null}
          activeMcpCount={activeMcpIds.length}
          skills={skills}
          activeSkillsCount={enabledSkillsCount}
          hasProvider={hasProvider}
          profiles={providers.profiles}
          catalog={catalog}
          selectedModel={activeSelectedModel}
          routingMode={activeRoutingMode}
          orchestratorTarget={activeOrchTarget}
          effort={activeEffort}
          lang={lang}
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
          onFork={forkFromMessage}
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenMemory={() => setMemoryOpen(true)}
          onOpenSkills={() => setSkillsOpen(true)}
          onNewSession={() => void createNewSession()}
        />
      </main>

      {stepsOpen && (
        <StepsPanel
          cwd={displayWorkspace}
          notebook={notebook}
          lang={lang}
          onNotebookChange={setNotebook}
          onDesignOptions={(opts) => setDesignOptions(opts)}
          onClose={() => setStepsOpen(false)}
        />
      )}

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
                  <span style={{ fontSize: 11, color: 'var(--muted)' }}>{ui.welcomeArSub}</span>
                </button>
                <button type="button" className="welcome-lang-card" onClick={() => changeLang('en')}>
                  <span style={{ fontSize: 22 }}>🇬🇧</span>
                  <span>English</span>
                  <span style={{ fontSize: 11, color: 'var(--muted)' }}>{ui.welcomeEnSub}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {aboutOpen && (
        <AboutModal
          version={health.version ?? ''}
          lang={lang}
          initialUpdate={updateInfo}
          onUpdateChecked={(res) => setUpdateInfo(res)}
          onClose={() => setAboutOpen(false)}
        />
      )}

      {mcpOpen && (
        <McpModal
          initial={mcpServers}
          activeMcpIds={activeMcpIds}
          lang={lang}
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
