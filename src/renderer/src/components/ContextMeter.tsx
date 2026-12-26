import { Minimize2 } from 'lucide-react'
import { useEffect, useState, type ReactElement } from 'react'
import { harnessClient } from '../lib/harness-client'
import { getUiStrings, type UiLang } from '../lib/i18n'

/** How full the chat is; pressing it replaces the older part with a summary. `version` changes when the chat does. */
export function ContextMeter({ sessionId, version, disabled, lang }: { sessionId: string; version: number; disabled: boolean; lang: UiLang }): ReactElement {
  const s = getUiStrings(lang)
  const [percent, setPercent] = useState(0)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let closed = false
    harnessClient.getContextPercent(sessionId).then((next) => !closed && setPercent(next), () => undefined)
    return () => {
      closed = true
    }
  }, [sessionId, version])

  const compact = async (): Promise<void> => {
    if (!window.confirm(s.contextConfirm(percent))) return
    setBusy(true)
    try {
      setPercent(await harnessClient.compactSession(sessionId))
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <button type="button" className="btn btn-sm context-meter" disabled={disabled || busy} onClick={() => void compact()} title={s.contextTitle(percent)}>
      <Minimize2 size={12} />
      <span className="context-bar">
        <span style={{ width: `${percent}%` }} />
      </span>
      <span style={{ fontSize: 11.5 }}>{busy ? s.contextBusy : `${percent}%`}</span>
    </button>
  )
}
