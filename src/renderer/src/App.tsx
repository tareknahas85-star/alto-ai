import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { ChatView, type LiveToolCard } from './components/ChatView'
import { SettingsModal } from './components/SettingsModal'
import { Sidebar } from './components/Sidebar'
import { harnessClient } from './lib/harness-client'
import type { PublicProviderState, SessionEvent, SessionMeta } from './types'

export function App(): ReactElement {
  const [health, setHealth] = useState<{ ok: boolean; pid?: number; version?: string }>({ ok: false })
  const [providers, setProviders] = useState<PublicProviderState>({ profiles: [] })
  const [sessions, setSessions] = useState<SessionMeta[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [events, setEvents] = useState<SessionEvent[]>([])
  const [workspace, setWorkspace] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)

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
        const list = await refreshSessions()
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
    activeProfile &&
      activeProfile.model.trim() &&
      (activeProfile.preset === 'ollama' || activeProfile.preset === 'custom' || activeProfile.hasKey)
  )

  const sendMessage = async (text: string): Promise<void> => {
    let sid = activeSessionId
    if (!sid) {
      const created = await harnessClient.createSession({ title: text.slice(0, 60), cwd: workspace ?? undefined })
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
      if (ev.type === 'stream/delta') {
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
      }
    })

    // Optimistic local display until JSONL reload finishes.
    setEvents((prev) => [
      ...prev,
      { seq: Date.now(), ts: Date.now(), type: 'user/message', text, source: 'user' }
    ])

    try {
      await harnessClient.runTurn(sid, {
        text,
        providerId: activeProfile?.id,
        cwd: workspace ?? undefined
      })
    } catch {
      /* turn/failed or turn/aborted is already persisted in JSONL */
    } finally {
      unsub()
      activeRunSidRef.current = null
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
            <span className="chip" style={{ direction: 'ltr' }}>
              <span className={`dot ${hasProvider ? 'dot-ok' : 'dot-err'}`} />
              {activeProfile ? activeProfile.model || activeProfile.label : 'لا يوجد مزوّد'}
            </span>
          </div>
        </header>

        <ChatView
          events={events}
          running={running}
          streamText={streamText}
          liveTools={liveTools}
          statusNote={statusNote}
          hasProvider={hasProvider}
          onSend={(t) => void sendMessage(t)}
          onInbox={sendInbox}
          onAbort={abortTurn}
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
    </div>
  )
}
