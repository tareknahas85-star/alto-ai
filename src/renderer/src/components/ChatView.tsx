import { ChevronDown, ChevronLeft, Play, Send, Square, Wrench } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import type { HarnessEvent, SessionEvent } from '../types'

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

type TimelineItem =
  | { kind: 'user'; key: string; text: string; source?: string }
  | { kind: 'assistant'; key: string; text: string; meta?: string }
  | { kind: 'tool'; key: string; tool: LiveToolCard }
  | { kind: 'error'; key: string; text: string }

function buildTimeline(events: SessionEvent[]): TimelineItem[] {
  const items: TimelineItem[] = []
  const toolMap = new Map<string, LiveToolCard>()

  for (const ev of events) {
    if (ev.type === 'user/message' && ev.text) {
      items.push({ kind: 'user', key: `u-${ev.seq}`, text: ev.text, source: ev.source })
    } else if (ev.type === 'assistant/message') {
      if (ev.text && ev.text.trim()) {
        items.push({
          kind: 'assistant',
          key: `a-${ev.seq}`,
          text: ev.text,
          meta: ev.model ? `${ev.provider ?? ''}:${ev.model}` : undefined
        })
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
          <Wrench size={13} style={{ color: 'var(--primary)' }} />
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
  hasProvider: boolean
  onSend: (text: string) => void
  onInbox: (text: string) => void
  onAbort: () => void
  onOpenSettings: () => void
}

export type { LiveToolCard }

export function ChatView({
  events,
  running,
  streamText,
  liveTools,
  statusNote,
  hasProvider,
  onSend,
  onInbox,
  onAbort,
  onOpenSettings
}: ChatViewProps): ReactElement {
  const [input, setInput] = useState('')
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
  }, [timeline.length, streamText, liveTools.length, statusNote])

  const submit = (): void => {
    const text = input.trim()
    if (!text) return
    setInput('')
    if (running) onInbox(text)
    else onSend(text)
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
              <p>نواة نظيفة ومعزولة (Harness v0.1) بـ 9 أدوات أساسية فقط بدون أي تعقيد قديم.</p>
              <button className="btn btn-primary" onClick={onOpenSettings}>
                أضف مزوّد الذكاء الاصطناعي للبدء
              </button>
            </div>
          ) : timeline.length === 0 && !running ? (
            <div className="empty-state">
              <h2>جاهز للتنفيذ</h2>
              <p>اختر مجلد مشروع من القائمة الجانبية أو ابدأ مباشرة (كل جلسة لها مجلد عمل آمن).</p>
            </div>
          ) : (
            timeline.map((item) => {
              if (item.kind === 'user') {
                return (
                  <div key={item.key} className="msg msg-user">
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
                    {item.text}
                    {item.meta && <div className="msg-meta">{item.meta}</div>}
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
          {running && streamText && <div className="msg msg-assistant">{streamText}</div>}
          {running && statusNote && <div className="status-banner">{statusNote}</div>}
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
          <div className="composer-row">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder={
                running
                  ? 'المهمة شغّالة — اكتب تعليمات إضافية لإرسالها وسط التشغيل (Inbox)...'
                  : 'اكتب طلبك هنا... (Enter للإرسال، Shift+Enter لسطر جديد)'
              }
            />
            {running && (
              <button className="btn btn-danger" onClick={onAbort} title="إيقاف المهمة">
                <Square size={15} />
                إيقاف
              </button>
            )}
            <button
              className="btn btn-primary"
              disabled={!input.trim() || (!hasProvider && !running)}
              onClick={submit}
            >
              <Send size={15} />
              {running ? 'إرسال وسط الشغل' : 'إرسال'}
            </button>
          </div>
          <div className="composer-hint">
            <span>التخزين: Append-Only JSONL (مصدر الحقيقة الوحيد)</span>
            <span>الأدوات الأساسية: 9 أدوات فقط (FS + Shell)</span>
          </div>
        </div>
      </div>
    </>
  )
}

export type { HarnessEvent }
