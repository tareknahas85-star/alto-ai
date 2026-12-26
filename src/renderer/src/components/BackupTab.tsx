import { Download, Upload } from 'lucide-react'
import { useState, type ReactElement } from 'react'
import { getUiStrings, type UiLang } from '../lib/i18n'

const MIN_PASSWORD_LENGTH = 8

/** Saves everything the owner has in Alto to one locked file, and brings it back on any computer. */
export function BackupTab({ lang }: { lang: UiLang }): ReactElement {
  const s = getUiStrings(lang)
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ text: string; failed: boolean } | null>(null)

  const run = async (work: () => Promise<{ path: string } | null>, done: (path: string) => string): Promise<boolean> => {
    setBusy(true)
    setMessage(null)
    try {
      const result = await work()
      if (result) setMessage({ text: done(result.path), failed: false })
      return result !== null
    } catch (err) {
      // Electron puts the channel name before the reason.
      setMessage({ text: (err instanceof Error ? err.message : String(err)).replace(/^Error invoking remote method '[^']+': Error: /, ''), failed: true })
      return false
    } finally {
      setBusy(false)
    }
  }
  const importAll = async (): Promise<void> => {
    if (!window.confirm(s.backupConfirmImport)) return
    if (await run(() => window.altoClean.importBackup(password), s.backupImported)) setTimeout(() => window.location.reload(), 2500)
  }
  const disabled = busy || password.length < MIN_PASSWORD_LENGTH

  return (
    <>
      <div className="cap-note">{s.backupIntro}</div>
      <label className="field">
        <span>{s.backupPassword}</span>
        <input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
      </label>
      <div className="cap-note">{s.backupPasswordNote}</div>
      <div className="cap-tabs">
        <button type="button" className="btn btn-primary" disabled={disabled} onClick={() => void run(() => window.altoClean.exportBackup(password), s.backupExported)}>
          <Download size={14} />
          {s.backupExport}
        </button>
        <button type="button" className="btn" disabled={disabled} onClick={() => void importAll()}>
          <Upload size={14} />
          {s.backupImport}
        </button>
      </div>
      {message && <div className={message.failed ? 'test-err' : 'test-ok'}>{message.text}</div>}
    </>
  )
}
