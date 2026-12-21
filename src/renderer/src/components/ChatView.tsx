import { Check, ChevronDown, ChevronLeft, FileText, Mic, MicOff, Paperclip, Play, Send, ShieldAlert, Square, Wrench, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type KeyboardEvent, type ReactElement } from 'react'
import { harnessClient } from '../lib/harness-client'
import type {
  ApprovalDecision,
  AttachmentInput,
  EffortLevel,
  HarnessEvent,
  PendingApproval,
  PublicProviderProfile,
  RoutingMode,
  SessionEvent
} from '../types'
import { MarkdownView } from './MarkdownView'
import { ModelPicker } from './ModelPicker'

interface LiveToolCard {
  callId: string
  name: string
  args: string
  output?: string
  isError?: boolean
  durationMs?: number
  done: boolean
  spilledPath?: string
}

interface TurnStats {
  model?: string
  steps?: number
  durationMs?: number
  promptTokens: number
  completionTokens: number
  routing?: {
    mode: string
    intent: string
    intentLabel: string
    reason: string
    plannerModel?: string
    effort?: EffortLevel
  }
}

type TimelineItem =
  | { kind: 'user'; key: string; text: string; source?: string; attachments?: AttachmentInput[] }
  | { kind: 'assistant'; key: string; text: string; meta?: string; stats?: TurnStats }
  | { kind: 'tool'; key: string; tool: LiveToolCard }
  | { kind: 'error'; key: string; text: string }

function renderStatsNodes(s: TurnStats): ReactElement {
  const items: Array<{ key: string; node: ReactElement | string }> = []
  if (s.routing) {
    const modeLabel =
      s.routing.mode === 'plan_execute' ? 'خطة ← تنفيذ' : s.routing.mode === 'auto' ? 'تلقائي' : 'يدوي'
    items.push({
      key: 'mode',
      node: s.routing.intentLabel && s.routing.intentLabel !== 'يدوي' ? `${modeLabel} · ${s.routing.intentLabel}` : modeLabel
    })
    if (s.routing.plannerModel && s.model) {
      items.push({
        key: 'model',
        node: (
          <span>
            خطة (<bdi dir="ltr">{s.routing.plannerModel}</bdi>) ← تنفيذ (<bdi dir="ltr">{s.model}</bdi>)
          </span>
        )
      })
    } else if (s.model) {
      items.push({ key: 'model', node: <bdi dir="ltr">{s.model}</bdi> })
    }
    if (s.routing.effort) {
      items.push({ key: 'effort', node: <bdi dir="ltr">{s.routing.effort}</bdi> })
    }
  } else if (s.model) {
    items.push({ key: 'model', node: <bdi dir="ltr">{s.model}</bdi> })
  }
  if (s.steps !== undefined) {
    items.push({ key: 'steps', node: `${s.steps} ${s.steps === 1 ? 'خطوة' : 'خطوات'}` })
  }
  if (s.durationMs !== undefined) {
    items.push({ key: 'dur', node: <bdi dir="ltr">{(s.durationMs / 1000).toFixed(1)}s</bdi> })
  }
  if (s.promptTokens > 0 || s.completionTokens > 0) {
    items.push({ key: 'tok', node: <bdi dir="ltr">{s.promptTokens} in / {s.completionTokens} out</bdi> })
  }
  return (
    <>
      {items.map((it, idx) => (
        <span key={it.key}>
          {idx > 0 && <span style={{ opacity: 0.45, marginLeft: 6 }}>·</span>}
          {it.node}
        </span>
      ))}
    </>
  )
}

function buildTimeline(events: SessionEvent[]): TimelineItem[] {
  const items: TimelineItem[] = []
  const toolMap = new Map<string, LiveToolCard>()
  const usageByTurn = new Map<string, { promptTokens: number; completionTokens: number }>()
  const lastAssistantByTurn = new Map<string, Extract<TimelineItem, { kind: 'assistant' }>>()

  for (const ev of events) {
    if (ev.type === 'user/message' && (ev.text || ev.attachments?.length)) {
      items.push({
        kind: 'user',
        key: `u-${ev.seq}`,
        text: ev.text ?? '',
        source: ev.source,
        attachments: ev.attachments
      })
    } else if (ev.type === 'assistant/message') {
      if (ev.turnId && ev.usage) {
        const prev = usageByTurn.get(ev.turnId) ?? { promptTokens: 0, completionTokens: 0 }
        usageByTurn.set(ev.turnId, {
          promptTokens: prev.promptTokens + (ev.usage.promptTokens ?? 0),
          completionTokens: prev.completionTokens + (ev.usage.completionTokens ?? 0)
        })
      }
      if (ev.text && ev.text.trim()) {
        const item: Extract<TimelineItem, { kind: 'assistant' }> = {
          kind: 'assistant',
          key: `a-${ev.seq}`,
          text: ev.text,
          meta: ev.model ? `${ev.provider ? `${ev.provider}:` : ''}${ev.model}` : undefined
        }
        items.push(item)
        if (ev.turnId) lastAssistantByTurn.set(ev.turnId, item)
      }
    } else if (ev.type === 'turn/completed' && ev.turnId) {
      const target = lastAssistantByTurn.get(ev.turnId)
      if (target) {
        const usage = usageByTurn.get(ev.turnId) ?? { promptTokens: 0, completionTokens: 0 }
        target.stats = {
          model: ev.model ?? target.meta,
          steps: ev.steps,
          durationMs: ev.durationMs,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          routing: ev.routing
        }
      }
    } else if (ev.type === 'tool/call' && ev.callId && ev.name) {
      const card: LiveToolCard = {
        callId: ev.callId,
        name: ev.name,
        args: ev.arguments ?? '',
        done: false
      }
      toolMap.set(ev.callId, card)
      items.push({ kind: 'tool', key: `t-${ev.seq}`, tool: card })
    } else if (ev.type === 'tool/result' && ev.callId) {
      const existing = toolMap.get(ev.callId)
      if (existing) {
        existing.output = ev.content ?? ''
        existing.isError = ev.isError === true
        existing.durationMs = ev.durationMs
        existing.spilledPath = ev.spilledPath
        existing.done = true
      } else {
        items.push({
          kind: 'tool',
          key: `tr-${ev.seq}`,
          tool: {
            callId: ev.callId,
            name: ev.name ?? 'tool',
            args: '',
            output: ev.content ?? '',
            isError: ev.isError === true,
            durationMs: ev.durationMs,
            spilledPath: ev.spilledPath,
            done: true
          }
        })
      }
    } else if (ev.type === 'turn/failed') {
      items.push({ kind: 'error', key: `f-${ev.seq}`, text: `[${ev.code ?? 'ERROR'}] ${ev.message ?? ''}` })
    } else if (ev.type === 'turn/aborted') {
      items.push({ kind: 'error', key: `ab-${ev.seq}`, text: '⏹ تم إيقاف المهمة.' })
    }
  }
  return items
}

function ToolCard({ tool }: { tool: LiveToolCard }): ReactElement {
  const [open, setOpen] = useState(false)
  return (
    <div className="tool-card">
      <div className="tool-head" onClick={() => setOpen((v) => !v)}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {open ? <ChevronDown size={14} /> : <ChevronLeft size={14} />}
          <Wrench size={13} style={{ color: 'var(--teal)' }} />
          <span className="tool-name">{tool.name}</span>
          {!tool.done ? (
            <span style={{ color: 'var(--warn)', fontSize: 11 }}>جاري التنفيذ...</span>
          ) : tool.isError ? (
            <span style={{ color: 'var(--danger)', fontSize: 11 }}>فشل</span>
          ) : (
            <span style={{ color: 'var(--ok)', fontSize: 11 }}>نجح</span>
          )}
        </div>
        <span style={{ color: 'var(--muted)', fontSize: 11, direction: 'ltr' }}>
          {tool.durationMs !== undefined ? `${tool.durationMs}ms` : ''}
          {tool.spilledPath ? ' · spilled' : ''}
        </span>
      </div>
      {open && (
        <div className="tool-body">
          {tool.args && (
            <>
              <div style={{ color: '#94a3b8', marginBottom: 4 }}>Args:</div>
              <div style={{ marginBottom: 8 }}>{tool.args}</div>
            </>
          )}
          {tool.output !== undefined && (
            <>
              <div style={{ color: '#94a3b8', marginBottom: 4 }}>Result:</div>
              <div>{tool.output}</div>
            </>
          )}
          {tool.spilledPath && (
            <div style={{ color: '#fbbf24', marginTop: 8 }}>Spilled file: {tool.spilledPath}</div>
          )}
        </div>
      )}
    </div>
  )
}

interface ChatViewProps {
  events: SessionEvent[]
  running: boolean
  streamText: string
  liveTools: LiveToolCard[]
  statusNote: string
  pendingApproval: PendingApproval | null
  activeMcpCount?: number
  hasProvider: boolean
  profiles: PublicProviderProfile[]
  activeProfileId?: string
  routingMode: RoutingMode
  orchestratorProfileId?: string
  effort: EffortLevel
  poolRefreshing?: boolean
  onSelectManualProfile: (id: string) => void
  onSelectOrchestrator: (orchestratorProfileId: string | undefined, planExecute: boolean) => void
  onChangeEffort: (effort: EffortLevel) => void
  onRefreshPools: () => void
  onSend: (text: string, attachments?: AttachmentInput[]) => void
  onInbox: (text: string) => void
  onAbort: () => void
  onApprovalDecision: (approvalId: string, decision: ApprovalDecision) => void
  onOpenSettings: () => void
}

export type { LiveToolCard }

function readFileAsAttachment(file: File): Promise<AttachmentInput | null> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    if (file.type.startsWith('image/')) {
      if (file.size > 4 * 1024 * 1024) {
        resolve(null)
        return
      }
      reader.onload = () => {
        if (typeof reader.result === 'string') {
          resolve({ name: file.name || 'image.png', mimeType: file.type, kind: 'image', data: reader.result })
        } else resolve(null)
      }
      reader.onerror = () => resolve(null)
      reader.readAsDataURL(file)
      return
    }
    if (file.size > 250 * 1024) {
      resolve(null)
      return
    }
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve({
          name: file.name || 'file.txt',
          mimeType: file.type || 'text/plain',
          kind: 'text',
          data: reader.result.slice(0, 50_000)
        })
      } else resolve(null)
    }
    reader.onerror = () => resolve(null)
    reader.readAsText(file)
  })
}

export function ChatView({
  events,
  running,
  streamText,
  liveTools,
  statusNote,
  pendingApproval,
  activeMcpCount = 0,
  hasProvider,
  profiles,
  activeProfileId,
  routingMode,
  orchestratorProfileId,
  effort,
  poolRefreshing,
  onSelectManualProfile,
  onSelectOrchestrator,
  onChangeEffort,
  onRefreshPools,
  onSend,
  onInbox,
  onAbort,
  onApprovalDecision,
  onOpenSettings
}: ChatViewProps): ReactElement {
  const [input, setInput] = useState('')
  const [attachments, setAttachments] = useState<AttachmentInput[]>([])
  const [recording, setRecording] = useState(false)
  const [recSeconds, setRecSeconds] = useState(0)
  const [transcribing, setTranscribing] = useState(false)
  const [voiceNote, setVoiceNote] = useState('')
  const mediaRecRef = useRef<MediaRecorder | null>(null)
  const mediaStreamRef = useRef<MediaStream | null>(null)
  const recChunksRef = useRef<Blob[]>([])
  const recTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const timeline = useMemo(() => buildTimeline(events), [events])
  const canContinue = useMemo(() => {
    if (running || !hasProvider || events.length === 0) return false
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      if (ev.type === 'turn/failed' || ev.type === 'turn/aborted') return true
      if (ev.type === 'turn/completed') return ev.reachedMaxSteps === true
    }
    return false
  }, [events, running, hasProvider])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [timeline.length, streamText, liveTools.length, statusNote, pendingApproval?.approvalId])

  useEffect(() => {
    return () => {
      if (recTimerRef.current) clearInterval(recTimerRef.current)
      mediaStreamRef.current?.getTracks().forEach((t) => t.stop())
    }
  }, [])

  const stopRecording = (): void => {
    if (recTimerRef.current) {
      clearInterval(recTimerRef.current)
      recTimerRef.current = null
    }
    const rec = mediaRecRef.current
    if (rec && rec.state !== 'inactive') {
      rec.stop()
    }
    setRecording(false)
  }

  const toggleVoice = async (): Promise<void> => {
    setVoiceNote('')
    if (recording) {
      stopRecording()
      return
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setVoiceNote('تسجيل الصوت غير مدعوم في هذه البيئة.')
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      mediaStreamRef.current = stream
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : ''
      const rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream)
      recChunksRef.current = []
      rec.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recChunksRef.current.push(ev.data)
      }
      rec.onstop = () => {
        stream.getTracks().forEach((t) => t.stop())
        mediaStreamRef.current = null
        mediaRecRef.current = null
        const blob = new Blob(recChunksRef.current, { type: rec.mimeType || 'audio/webm' })
        recChunksRef.current = []
        if (blob.size < 400) {
          setVoiceNote('التسجيل قصير جداً.')
          return
        }
        setTranscribing(true)
        setVoiceNote('جاري تفريغ الصوت عبر Google Gemini...')
        const reader = new FileReader()
        reader.onload = () => {
          const dataUrl = typeof reader.result === 'string' ? reader.result : ''
          void harnessClient
            .transcribeVoice({ audioBase64: dataUrl, mimeType: blob.type || 'audio/webm' })
            .then((res) => {
              setInput((prev) => (prev.trim() ? `${prev.trim()} ${res.text}` : res.text))
              setVoiceNote(`تم التفريغ (${res.model})`)
              setTimeout(() => setVoiceNote(''), 2500)
            })
            .catch((err) => {
              setVoiceNote(err instanceof Error ? err.message : String(err))
            })
            .finally(() => setTranscribing(false))
        }
        reader.onerror = () => {
          setTranscribing(false)
          setVoiceNote('فشل قراءة التسجيل الصوتي.')
        }
        reader.readAsDataURL(blob)
      }
      mediaRecRef.current = rec
      setRecSeconds(0)
      setRecording(true)
      rec.start(250)
      recTimerRef.current = setInterval(() => setRecSeconds((s) => s + 1), 1000)
    } catch (err) {
      setVoiceNote('تعذّر الوصول للمايكروفون: ' + (err instanceof Error ? err.message : String(err)))
    }
  }

  const addFiles = async (files: File[]): Promise<void> => {
    const remaining = Math.max(0, 6 - attachments.length)
    const added: AttachmentInput[] = []
    for (const f of files.slice(0, remaining)) {
      const att = await readFileAsAttachment(f)
      if (att) added.push(att)
    }
    if (added.length > 0) setAttachments((prev) => [...prev, ...added].slice(0, 6))
  }

  const onFilePick = (e: ChangeEvent<HTMLInputElement>): void => {
    const list = e.target.files ? Array.from(e.target.files) : []
    e.target.value = ''
    if (list.length > 0) void addFiles(list)
  }

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    const items = e.clipboardData?.items ? Array.from(e.clipboardData.items) : []
    const imgs = items
      .filter((it) => it.type.startsWith('image/'))
      .map((it) => it.getAsFile())
      .filter((f): f is File => f !== null)
    if (imgs.length > 0) {
      e.preventDefault()
      void addFiles(imgs)
    }
  }

  const submit = (): void => {
    const text = input.trim()
    if (!text && (running || attachments.length === 0)) return
    setInput('')
    if (running) {
      onInbox(text)
    } else {
      const toSend = attachments.length > 0 ? attachments : undefined
      setAttachments([])
      onSend(text, toSend)
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      submit()
    }
  }

  return (
    <>
      <div className="chat-scroll">
        <div className="chat-inner">
          {!hasProvider && timeline.length === 0 ? (
            <div className="empty-state">
              <h2>أهلاً في Alto Clean</h2>
              <p>مساحة عمل ذكية بهوية نظيفة، ذاكرة معزولة لكل مشروع، واختيار مباشر للأوركستريتور والموديل.</p>
              <button className="btn btn-primary" onClick={onOpenSettings}>
                أضف مزوّد الذكاء الاصطناعي للبدء
              </button>
            </div>
          ) : timeline.length === 0 && !running ? (
            <div className="empty-state">
              <h2>جاهز للتنفيذ</h2>
              <p>اختر مشروعاً من القائمة الجانبية أو ابدأ مباشرة، وحدّد الموديل والأوركستريتور من الشريط بالأسفل.</p>
            </div>
          ) : (
            timeline.map((item) => {
              if (item.kind === 'user') {
                return (
                  <div key={item.key} className="msg msg-user">
                    {item.attachments && item.attachments.length > 0 && (
                      <div className="msg-attachments">
                        {item.attachments.map((att, idx) =>
                          att.kind === 'image' ? (
                            <img key={idx} src={att.data} alt={att.name} className="msg-img-thumb" title={att.name} />
                          ) : (
                            <span key={idx} className="attach-chip">
                              <FileText size={12} /> {att.name}
                            </span>
                          )
                        )}
                      </div>
                    )}
                    {item.text}
                    {item.source === 'inbox' && (
                      <div className="msg-meta">↪ رسالة وسط التشغيل (Inbox)</div>
                    )}
                  </div>
                )
              }
              if (item.kind === 'assistant') {
                return (
                  <div key={item.key} className="msg msg-assistant">
                    <MarkdownView text={item.text} />
                    {(item.stats || item.meta) && (
                      <div className="msg-stats">
                        {item.stats ? renderStatsNodes(item.stats) : <bdi dir="ltr">{item.meta}</bdi>}
                      </div>
                    )}
                  </div>
                )
              }
              if (item.kind === 'tool') {
                return <ToolCard key={item.key} tool={item.tool} />
              }
              return (
                <div key={item.key} className="msg msg-error">
                  {item.text}
                </div>
              )
            })
          )}

          {running && liveTools.map((t) => <ToolCard key={`live-${t.callId}`} tool={t} />)}
          {running && streamText && (
            <div className="msg msg-assistant">
              <MarkdownView text={streamText} />
            </div>
          )}
          {running && statusNote && <div className="status-banner">{statusNote}</div>}
          {pendingApproval && (
            <div className={`approval-card ${pendingApproval.risk === 'high' ? 'risk-high' : 'risk-med'}`}>
              <div className="approval-head">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 700 }}>
                  <ShieldAlert size={16} />
                  {pendingApproval.summary}
                </span>
                <span className="tool-name">{pendingApproval.toolName}</span>
              </div>
              <pre className="approval-details" dir="ltr">{pendingApproval.details}</pre>
              <div className="approval-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => onApprovalDecision(pendingApproval.approvalId, 'allow_once')}
                >
                  <Check size={13} />
                  سماح مرة واحدة
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onApprovalDecision(pendingApproval.approvalId, 'allow_session')}
                >
                  ✔✔ سماح لهذه الجلسة
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => onApprovalDecision(pendingApproval.approvalId, 'deny')}
                >
                  <X size={13} />
                  رفض
                </button>
              </div>
            </div>
          )}
          {canContinue && (
            <div style={{ display: 'flex', justifyContent: 'flex-start', paddingTop: 4 }}>
              <button
                className="btn btn-primary btn-sm"
                onClick={() => onSend('كمل من وين وقفت، تحقّق من آخر خطوة وأكمل المهمة حتى النهاية.')}
              >
                <Play size={13} />
                كمل من وين وقفت
              </button>
            </div>
          )}
          <div ref={bottomRef} />
        </div>
      </div>

      <div className="composer-wrap">
        <div className="composer">
          <div className="composer-box">
            {attachments.length > 0 && !running && (
              <div className="attach-bar">
                {attachments.map((att, idx) => (
                  <span key={idx} className="attach-chip">
                    {att.kind === 'image' ? (
                      <img src={att.data} alt={att.name} className="attach-thumb-sm" />
                    ) : (
                      <FileText size={12} />
                    )}
                    <span style={{ maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {att.name}
                    </span>
                    <button
                      type="button"
                      className="btn-icon"
                      style={{ padding: 1 }}
                      onClick={() => setAttachments((prev) => prev.filter((_, j) => j !== idx))}
                      title="إزالة المرفق"
                    >
                      <X size={12} />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              placeholder={
                running
                  ? 'المهمة شغّالة — اكتب تعليمات إضافية لإرسالها وسط التشغيل (Inbox)...'
                  : 'اكتب طلبك هنا... أو الصق صورة بـ Ctrl+V (Enter للإرسال، Shift+Enter لسطر جديد)'
              }
            />

            <div className="composer-toolbar">
              <div className="composer-left">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  accept="image/*,.txt,.md,.json,.js,.mjs,.cjs,.ts,.tsx,.jsx,.py,.html,.css,.yml,.yaml,.xml,.csv,.log,.sh,.ps1,.sql"
                  onChange={onFilePick}
                />
                {!running && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    title="إرفاق صورة أو ملف نصي/كود"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Paperclip size={14} />
                  </button>
                )}

                {!running && (
                  <button
                    type="button"
                    className={`voice-btn ${recording ? 'recording' : ''}`}
                    disabled={transcribing}
                    onClick={() => void toggleVoice()}
                    title="الإدخال الصوتي عبر Google Gemini (بدون صوت ويندوز)"
                  >
                    {recording ? <MicOff size={14} /> : <Mic size={14} />}
                    {recording ? `${recSeconds}s` : transcribing ? '...' : ''}
                  </button>
                )}

                <ModelPicker
                  profiles={profiles}
                  activeProfileId={activeProfileId}
                  routingMode={routingMode}
                  orchestratorProfileId={orchestratorProfileId}
                  effort={effort}
                  disabled={running}
                  poolRefreshing={poolRefreshing}
                  onSelectManualProfile={onSelectManualProfile}
                  onSelectOrchestrator={onSelectOrchestrator}
                  onChangeEffort={onChangeEffort}
                  onRefreshPools={onRefreshPools}
                  onOpenSettings={onOpenSettings}
                />
              </div>

              <div className="composer-right">
                {running && (
                  <button className="btn btn-danger btn-sm" onClick={onAbort} title="إيقاف المهمة">
                    <Square size={13} />
                    إيقاف
                  </button>
                )}
                <button
                  className="btn btn-primary btn-sm"
                  disabled={(!input.trim() && (running || attachments.length === 0)) || (!hasProvider && !running)}
                  onClick={submit}
                >
                  <Send size={13} />
                  {running ? 'إرسال وسط الشغل' : 'إرسال'}
                </button>
              </div>
            </div>
          </div>

          <div className="composer-hint">
            <span>{voiceNote || 'التخزين: Append-Only JSONL + ذاكرة معزولة لكل مشروع'}</span>
            <span>الأدوات: 14 أساسية{activeMcpCount > 0 ? ` + MCP (${activeMcpCount})` : ''}</span>
          </div>
        </div>
      </div>
    </>
  )
}

export type { HarnessEvent }
