import { Check, ChevronDown, ChevronLeft, FileDiff, FileText, Mic, MicOff, Paperclip, Play, Send, ShieldAlert, Square, Undo2, Wrench, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type KeyboardEvent, type ReactElement } from 'react'
import { harnessClient } from '../lib/harness-client'
import type {
  ApprovalDecision,
  AttachmentInput,
  EffortLevel,
  HarnessEvent,
  ModelCatalogGroup,
  ModelTarget,
  PendingApproval,
  PublicProviderProfile,
  RoutingMode,
  SessionEvent,
  SkillSummary,
  TurnChangesSummary,
  TurnDiffView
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
  | { kind: 'assistant'; key: string; turnId?: string; text: string; meta?: string; stats?: TurnStats; changes?: TurnChangesSummary }
  | { kind: 'tool'; key: string; tool: LiveToolCard }
  | { kind: 'error'; key: string; text: string }

const SLASH_COMMANDS: ReadonlyArray<{ cmd: string; label: string; desc: string; template?: string }> = [
  { cmd: '/plan', label: 'خطة ← تنفيذ', desc: 'تخطيط منظم ثم تنفيذ تلقائي', template: 'خطط ثم نفّذ: ' },
  { cmd: '/fix', label: 'إصلاح خطأ', desc: 'تشخيص جذر المشكلة وإصلاحها مع التحقق', template: 'شخّص وأصلح المشكلة التالية وتحقق بالاختبارات: ' },
  { cmd: '/review', label: 'مراجعة الكود', desc: 'فحص الجودة والأمان في المشروع', template: 'راجع الكود في المشروع الحالي وأبلغني عن أي أخطاء أو مشاكل أمان مع الأدلة.' },
  { cmd: '/skills', label: 'السكيلز', desc: 'فتح مكتبة السكيلز وإدارتها' },
  { cmd: '/memory', label: 'الذاكرة', desc: 'فتح إدارة الذاكرة المعزولة' },
  { cmd: '/clear', label: 'محادثة جديدة', desc: 'بدء جلسة نظيفة جديدة' }
]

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
          turnId: ev.turnId,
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
        if (ev.changes && ev.changes.fileCount > 0) {
          target.changes = ev.changes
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
  sessionId: string | null
  events: SessionEvent[]
  running: boolean
  streamText: string
  liveTools: LiveToolCard[]
  statusNote: string
  pendingApproval: PendingApproval | null
  activeMcpCount?: number
  skills?: SkillSummary[]
  activeSkillsCount?: number
  hasProvider: boolean
  profiles: PublicProviderProfile[]
  catalog: ModelCatalogGroup[]
  selectedModel: ModelTarget | null
  routingMode: RoutingMode
  orchestratorTarget: ModelTarget | null
  effort: EffortLevel
  poolRefreshing?: boolean
  onSelectManualModel: (target: ModelTarget) => void
  onSelectOrchestrator: (target: ModelTarget | null, planExecute: boolean) => void
  onChangeEffort: (effort: EffortLevel) => void
  onRefreshCatalog: () => void
  onSend: (text: string, attachments?: AttachmentInput[]) => void
  restoredDraft?: { seq: number; text: string; attachments?: AttachmentInput[] } | null
  onUploadFile?: (file: { name: string; mimeType: string; dataBase64: string }) => Promise<{ path: string; sizeBytes: number; name: string; mimeType: string }>
  onInbox: (text: string) => void
  onAbort: () => void
  onApprovalDecision: (approvalId: string, decision: ApprovalDecision) => void
  onOpenSettings: () => void
  onOpenMemory: () => void
  onOpenSkills?: () => void
  onNewSession: () => void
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
  sessionId,
  events,
  running,
  streamText,
  liveTools,
  statusNote,
  pendingApproval,
  activeMcpCount = 0,
  skills = [],
  activeSkillsCount = 0,
  hasProvider,
  profiles,
  catalog,
  selectedModel,
  routingMode,
  orchestratorTarget,
  effort,
  poolRefreshing,
  onSelectManualModel,
  onSelectOrchestrator,
  onChangeEffort,
  onRefreshCatalog,
  onSend,
  restoredDraft,
  onUploadFile,
  onInbox,
  onAbort,
  onApprovalDecision,
  onOpenSettings,
  onOpenMemory,
  onOpenSkills,
  onNewSession
}: ChatViewProps): ReactElement {
  const [input, setInput] = useState('')
  const [attachments, setAttachments] = useState<AttachmentInput[]>([])
  const [uploadedRefs, setUploadedRefs] = useState<Array<{ path: string; sizeBytes: number; name: string; mimeType: string }>>([])
  const [uploadingFile, setUploadingFile] = useState(false)
  const [recording, setRecording] = useState(false)
  const [recSeconds, setRecSeconds] = useState(0)
  const [transcribing, setTranscribing] = useState(false)
  const [voiceNote, setVoiceNote] = useState('')
  const [openDiffTurnId, setOpenDiffTurnId] = useState<string | null>(null)
  const [diffMap, setDiffMap] = useState<Record<string, TurnDiffView>>({})
  const [undoneTurns, setUndoneTurns] = useState<Record<string, boolean>>({})
  const [slashIdx, setSlashIdx] = useState(0)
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
    if (!restoredDraft) return
    setInput((prev) => (prev.trim() ? prev : restoredDraft.text))
    if (restoredDraft.attachments?.length) {
      setAttachments((prev) => (prev.length > 0 ? prev : restoredDraft.attachments!))
    }
  }, [restoredDraft])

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

  const compressImageToDataUrl = (file: File, maxDim = 1600, quality = 0.85): Promise<string | null> =>
    new Promise((resolve) => {
      try {
        const img = new Image()
        const objUrl = URL.createObjectURL(file)
        img.onload = () => {
          URL.revokeObjectURL(objUrl)
          const ratio = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1))
          const w = Math.max(1, Math.round((img.width || 1) * ratio))
          const h = Math.max(1, Math.round((img.height || 1) * ratio))
          const canvas = document.createElement('canvas')
          canvas.width = w
          canvas.height = h
          const ctx = canvas.getContext('2d')
          if (!ctx) {
            resolve(null)
            return
          }
          ctx.drawImage(img, 0, 0, w, h)
          resolve(canvas.toDataURL('image/jpeg', quality))
        }
        img.onerror = () => {
          URL.revokeObjectURL(objUrl)
          resolve(null)
        }
        img.src = objUrl
      } catch {
        resolve(null)
      }
    })

  const addFiles = async (files: File[]): Promise<void> => {
    const remaining = Math.max(0, 6 - attachments.length - uploadedRefs.length)
    const added: AttachmentInput[] = []
    for (const f of files.slice(0, remaining)) {
      const ext = f.name.split('.').pop()?.toLowerCase() ?? ''
      const isLargeImage = f.type.startsWith('image/') && f.size > 3.5 * 1024 * 1024
      const isHeavyOrBinary =
        f.type.startsWith('audio/') ||
        f.type.startsWith('video/') ||
        f.type === 'application/pdf' ||
        /^(mp3|wav|ogg|m4a|flac|aac|mp4|mov|webm|mkv|avi|pdf|docx|xlsx|pptx)$/.test(ext) ||
        isLargeImage

      if (isHeavyOrBinary) {
        if (!onUploadFile) continue
        if (f.size > 45 * 1024 * 1024) {
          setVoiceNote(`الملف "${f.name}" يتجاوز الحد الأقصى (45MB).`)
          continue
        }
        setUploadingFile(true)
        setVoiceNote(`جاري رفع "${f.name}"...`)
        try {
          const dataBase64 = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => (typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('read failed')))
            reader.onerror = () => reject(new Error('read failed'))
            reader.readAsDataURL(f)
          })
          const res = await onUploadFile({
            name: f.name,
            mimeType: f.type || 'application/octet-stream',
            dataBase64
          })
          setUploadedRefs((prev) => [...prev, res].slice(0, 6))
          // For large images (>3.5 MB), ALSO attach a compressed JPEG inline so vision chat models see it directly on step 1!
          if (isLargeImage) {
            const previewUrl = await compressImageToDataUrl(f, 1600, 0.85)
            if (previewUrl) {
              added.push({
                name: f.name,
                mimeType: 'image/jpeg',
                kind: 'image',
                data: previewUrl
              })
            }
          }
          setVoiceNote(`تم إرفاق "${res.name}" (${(res.sizeBytes / 1024).toFixed(0)} KB)`)
          setTimeout(() => setVoiceNote(''), 2500)
        } catch (err) {
          setVoiceNote('فشل رفع الملف: ' + (err instanceof Error ? err.message : String(err)))
        } finally {
          setUploadingFile(false)
        }
        continue
      }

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
    const raw = input.trim()
    const hasUploaded = uploadedRefs.length > 0
    if (!raw && (running || (attachments.length === 0 && !hasUploaded))) return
    setInput('')
    if (running) {
      onInbox(raw)
    } else {
      const refsBlock = hasUploaded
        ? uploadedRefs
            .map((r) => `[مرفق محفوظ على القرص: ${r.path} (${r.mimeType}, ${(r.sizeBytes / 1024).toFixed(1)} KB)]`)
            .join('\n')
        : ''
      const combined = [raw, refsBlock].filter(Boolean).join('\n\n')
      const toSend = attachments.length > 0 ? attachments : undefined
      setAttachments([])
      setUploadedRefs([])
      onSend(combined, toSend)
    }
  }

  const slashMatches = useMemo(() => {
    if (running || !input.startsWith('/') || input.includes(' ') || input.includes('\n')) return []
    const needle = input.toLowerCase()
    const base = SLASH_COMMANDS.filter((c) => c.cmd.startsWith(needle))
    const skillCmds = skills
      .filter((s) => s.enabled || needle.length > 1)
      .map((s) => ({
        cmd: `/${s.slug}`,
        label: s.name,
        desc: s.description.slice(0, 65),
        template: `/${s.slug} `
      }))
      .filter((c) => c.cmd.toLowerCase().startsWith(needle) || c.label.toLowerCase().includes(needle.slice(1)))
      .slice(0, 8)
    return [...base, ...skillCmds]
  }, [input, running, skills])

  const applySlashCommand = (cmd: { cmd: string; label: string; desc: string; template?: string }): void => {
    if (cmd.cmd === '/skills') {
      setInput('')
      onOpenSkills?.()
      return
    }
    if (cmd.cmd === '/memory') {
      setInput('')
      onOpenMemory()
      return
    }
    if (cmd.cmd === '/clear') {
      setInput('')
      onNewSession()
      return
    }
    if (cmd.cmd === '/plan') {
      onSelectOrchestrator(orchestratorTarget, true)
    }
    setInput(cmd.template ?? '')
  }

  const toggleTurnDiff = async (turnId: string): Promise<void> => {
    if (openDiffTurnId === turnId) {
      setOpenDiffTurnId(null)
      return
    }
    if (!sessionId) return
    if (!diffMap[turnId]) {
      const data = await harnessClient.getTurnDiff(sessionId, turnId).catch(() => null)
      if (data) setDiffMap((prev) => ({ ...prev, [turnId]: data }))
    }
    setOpenDiffTurnId(turnId)
  }

  const undoTurnChanges = async (turnId: string): Promise<void> => {
    if (!sessionId) return
    const res = await harnessClient.undoTurn(sessionId, turnId).catch(() => null)
    if (res?.ok) {
      setUndoneTurns((prev) => ({ ...prev, [turnId]: true }))
      setVoiceNote(`↩ تم التراجع عن ${res.restoredCount + res.deletedCount} ملف`)
      setTimeout(() => setVoiceNote(''), 3000)
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (slashMatches.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSlashIdx((i) => (i + 1) % slashMatches.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSlashIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length)
        return
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault()
        applySlashCommand(slashMatches[slashIdx % slashMatches.length])
        return
      }
    }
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
                const tid = item.turnId
                const changes = item.changes
                const isDiffOpen = tid ? openDiffTurnId === tid : false
                const diffData = tid ? diffMap[tid] : undefined
                const isReverted = tid ? Boolean(undoneTurns[tid] || diffData?.files.every((f) => f.reverted)) : false
                return (
                  <div key={item.key} className="msg msg-assistant">
                    <MarkdownView text={item.text} />
                    {changes && tid && (
                      <>
                        <div className="changes-bar">
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            <FileDiff size={14} style={{ color: 'var(--teal)' }} />
                            <span>{changes.fileCount} {changes.fileCount === 1 ? 'ملف معدّل' : 'ملفات معدّلة'}</span>
                            <span className="diff-add">+{changes.addedLines}</span>
                            <span className="diff-del">-{changes.removedLines}</span>
                          </span>
                          <span style={{ display: 'inline-flex', gap: 6 }}>
                            <button type="button" className="btn btn-sm" onClick={() => void toggleTurnDiff(tid)}>
                              {isDiffOpen ? 'إخفاء الفروقات' : 'عرض الفروقات'}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={isReverted || running}
                              onClick={() => void undoTurnChanges(tid)}
                            >
                              <Undo2 size={12} />
                              {isReverted ? 'تم التراجع' : 'تراجع'}
                            </button>
                          </span>
                        </div>
                        {isDiffOpen && diffData && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                            {diffData.files.map((f) => (
                              <div key={f.path} className="diff-viewer">
                                <div className="diff-file-head">
                                  <span>{f.relPath}{!f.existed ? ' (جديد)' : ''}{f.reverted ? ' · reverted' : ''}</span>
                                  <span>
                                    <span className="diff-add">+{f.addedLines}</span>{' '}
                                    <span className="diff-del">-{f.removedLines}</span>
                                  </span>
                                </div>
                                <pre className="diff-pre">
                                  {(f.diff || '(no text diff)').split('\n').map((line, i) => (
                                    <span
                                      key={i}
                                      className={
                                        line.startsWith('+')
                                          ? 'diff-line-add'
                                          : line.startsWith('-')
                                            ? 'diff-line-del'
                                            : undefined
                                      }
                                    >
                                      {line}
                                    </span>
                                  ))}
                                </pre>
                              </div>
                            ))}
                          </div>
                        )}
                      </>
                    )}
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
              {pendingApproval.details.length > 600 && (
                <div style={{ fontSize: 11, color: 'var(--warn)', marginBottom: 4, fontWeight: 600 }}>
                  ⚠️ أمر طويل ({pendingApproval.details.length} حرف) — مرّر للآخر لمراجعة كامل الأمر قبل الموافقة.
                </div>
              )}
              <pre className="approval-details" dir="ltr" style={{ maxHeight: 220, overflow: 'auto' }}>{pendingApproval.details}</pre>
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
          {slashMatches.length > 0 && (
            <div className="slash-menu">
              {slashMatches.map((c, idx) => (
                <button
                  key={c.cmd}
                  type="button"
                  className={`slash-item ${idx === slashIdx % slashMatches.length ? 'active' : ''}`}
                  onClick={() => applySlashCommand(c)}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <span className="slash-cmd">{c.cmd}</span>
                    <span>{c.label}</span>
                  </span>
                  <span style={{ fontSize: 11, color: 'var(--muted)' }}>{c.desc}</span>
                </button>
              ))}
            </div>
          )}
          <div className="composer-box">
            {(attachments.length > 0 || uploadedRefs.length > 0) && !running && (
              <div className="attach-bar">
                {attachments.map((att, idx) => (
                  <span key={`att-${idx}`} className="attach-chip">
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
                {uploadedRefs.map((ref, idx) => (
                  <span key={`up-${idx}`} className="attach-chip" title={ref.path}>
                    <FileText size={12} style={{ color: 'var(--teal)' }} />
                    <span style={{ maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {ref.name} ({(ref.sizeBytes / 1024).toFixed(0)} KB)
                    </span>
                    <button
                      type="button"
                      className="btn-icon"
                      style={{ padding: 1 }}
                      onClick={() => setUploadedRefs((prev) => prev.filter((_, j) => j !== idx))}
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
                  accept="image/*,audio/*,video/*,.pdf,.docx,.xlsx,.pptx,.txt,.md,.json,.js,.mjs,.cjs,.ts,.tsx,.jsx,.py,.html,.css,.yml,.yaml,.xml,.csv,.log,.sh,.ps1,.sql"
                  onChange={onFilePick}
                />
                {!running && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={uploadingFile}
                    title="إرفاق صورة، فيديو، صوت، PDF، Word/Excel/PowerPoint، أو كود"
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
                  catalog={catalog}
                  selectedModel={selectedModel}
                  routingMode={routingMode}
                  orchestratorTarget={orchestratorTarget}
                  effort={effort}
                  disabled={running}
                  poolRefreshing={poolRefreshing}
                  onSelectManualModel={onSelectManualModel}
                  onSelectOrchestrator={onSelectOrchestrator}
                  onChangeEffort={onChangeEffort}
                  onRefreshCatalog={onRefreshCatalog}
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
                  disabled={
                    uploadingFile ||
                    (!input.trim() && (running || (attachments.length === 0 && uploadedRefs.length === 0))) ||
                    (!hasProvider && !running)
                  }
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
            <span>
              الأدوات: 22 أساسية
              {activeSkillsCount > 0 ? ` + سكيلز (${activeSkillsCount})` : ''}
              {activeMcpCount > 0 ? ` + MCP (${activeMcpCount})` : ''}
            </span>
          </div>
        </div>
      </div>
    </>
  )
}

export type { HarnessEvent }
