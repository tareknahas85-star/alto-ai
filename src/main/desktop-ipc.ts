import { app, clipboard, dialog, ipcMain, shell, type BrowserWindow } from 'electron'
import { getPublicProviders, loadRuntimeProviders, saveProviders, type SaveProfileInput } from './secret-store'
import type { HarnessSupervisor } from './supervisor'

let registered = false

export function registerDesktopIpc(supervisor: HarnessSupervisor, getMainWin: () => BrowserWindow | null): void {
  if (registered) return
  registered = true

  // Exactly 10 clean desktop IPC channels:
  ipcMain.handle('alto-clean:runtime-info', () => supervisor.getRuntimeInfo())

  ipcMain.handle('alto-clean:restart-harness', async () => {
    const status = await supervisor.restart()
    await supervisor.syncProviders(loadRuntimeProviders())
    return status
  })

  ipcMain.handle('alto-clean:pick-folder', async () => {
    const win = getMainWin()
    const res = win
      ? await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: 'اختر مجلد المشروع' })
      : await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: 'اختر مجلد المشروع' })
    if (res.canceled || res.filePaths.length === 0) return null
    return res.filePaths[0]
  })

  ipcMain.handle('alto-clean:providers-get', () => getPublicProviders())

  ipcMain.handle('alto-clean:providers-save', async (_e, rawPayload: unknown) => {
    const payload = (rawPayload ?? {}) as { activeId?: string; profiles?: SaveProfileInput[] }
    const saved = saveProviders({
      activeId: typeof payload.activeId === 'string' ? payload.activeId : undefined,
      profiles: Array.isArray(payload.profiles) ? payload.profiles : []
    })
    await supervisor.syncProviders(loadRuntimeProviders())
    return saved
  })

  ipcMain.handle('alto-clean:open-external', async (_e, rawUrl: unknown) => {
    if (typeof rawUrl !== 'string') return false
    try {
      const u = new URL(rawUrl.trim())
      if (u.protocol !== 'https:' && u.protocol !== 'http:' && u.protocol !== 'mailto:') return false
      await shell.openExternal(u.toString())
      return true
    } catch {
      return false
    }
  })

  ipcMain.handle('alto-clean:app-info', () => ({
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    electronVersion: process.versions.electron
  }))

  ipcMain.handle('alto-clean:recovery-state', () => ({
    status: supervisor.getStatus(),
    diagnostics: supervisor.buildDiagnostics()
  }))

  ipcMain.handle('alto-clean:recovery-restart', async () => {
    const status = await supervisor.restart()
    await supervisor.syncProviders(loadRuntimeProviders())
    return status
  })

  ipcMain.handle('alto-clean:recovery-copy-diagnostics', () => {
    const text = supervisor.buildDiagnostics()
    clipboard.writeText(text)
    return { ok: true, length: text.length }
  })
}
