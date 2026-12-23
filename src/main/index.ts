import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BrowserWindow, Menu, app, shell } from 'electron'
import { registerDesktopIpc } from './desktop-ipc'
import { installIpcSenderGuard } from './ipc-guard'
import { loadRuntimeProviders } from './secret-store'
import { HarnessSupervisor } from './supervisor'

for (const st of [process.stdout, process.stderr]) st?.on?.('error', () => {})
process.on('uncaughtException', (e: NodeJS.ErrnoException) => {
  if (e?.code === 'EPIPE') return
  console.error('[main] uncaughtException:', e?.stack ?? e?.message ?? String(e))
})
process.on('unhandledRejection', (reason: unknown) => {
  const err = reason as Error | undefined
  console.error('[main] unhandledRejection:', err?.stack ?? err?.message ?? String(reason))
})

let mainWin: BrowserWindow | null = null
let supervisor: HarnessSupervisor | null = null

function showMain(): void {
  if (!mainWin || mainWin.isDestroyed()) return
  if (mainWin.isMinimized()) mainWin.restore()
  mainWin.show()
  mainWin.focus()
}

function createWindow(): void {
  const iconPath = join(__dirname, '../../resources/icon.png')
  const win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 820,
    minHeight: 560,
    show: false,
    autoHideMenuBar: true,
    icon: iconPath,
    backgroundColor: '#0B192C',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  })

  mainWin = win
  win.once('ready-to-show', () => win.show())
  win.on('closed', () => {
    if (mainWin === win) mainWin = null
  })

  win.webContents.session.setPermissionRequestHandler((_wc, permission, callback, details) => {
    if (permission === 'notifications') {
      callback(true)
      return
    }
    if (permission === 'media') {
      const types = (details as { mediaTypes?: string[] } | undefined)?.mediaTypes
      // Allow audio-only microphone permission (never camera/video) (#38)
      callback(Array.isArray(types) && types.length > 0 && types.every((t) => t === 'audio'))
      return
    }
    callback(false)
  })

  const devUrl = !app.isPackaged ? process.env['ELECTRON_RENDERER_URL'] : undefined

  const rendererDir = resolve(join(__dirname, '../renderer'))
  const rendererPrefix = `${rendererDir.toLowerCase()}${sep}`

  win.webContents.on('will-navigate', (e, targetUrl) => {
    const devOrigin = devUrl ? new URL(devUrl).origin : null
    try {
      const u = new URL(targetUrl)
      if (devOrigin && u.origin === devOrigin) return
      if (!devOrigin && u.protocol === 'file:') {
        const targetPath = resolve(fileURLToPath(u)).toLowerCase()
        if (targetPath === rendererDir.toLowerCase() || targetPath.startsWith(rendererPrefix)) {
          return
        }
      }
      e.preventDefault()
      if (u.protocol === 'https:' || u.protocol === 'http:') {
        void shell.openExternal(u.toString())
      }
    } catch {
      e.preventDefault()
    }
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const u = new URL(url)
      if (u.protocol === 'https:' || u.protocol === 'http:') void shell.openExternal(u.toString())
    } catch {
      /* ignore invalid URL */
    }
    return { action: 'deny' }
  })

  win.webContents.on('context-menu', (_e, params) => {
    const items: Electron.MenuItemConstructorOptions[] = []
    if (params.isEditable) {
      items.push(
        { role: 'undo', enabled: params.editFlags.canUndo },
        { type: 'separator' },
        { role: 'cut', enabled: params.editFlags.canCut },
        { role: 'copy', enabled: params.editFlags.canCopy },
        { role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', enabled: params.editFlags.canSelectAll }
      )
    } else if (params.selectionText) {
      items.push({ role: 'copy', enabled: params.editFlags.canCopy })
    } else {
      return
    }
    Menu.buildFromTemplate(items).popup({ window: win })
  })

  if (devUrl) void win.loadURL(devUrl)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', showMain)

  void app.whenReady().then(async () => {
    app.setAppUserModelId('com.tareknahas.altoclean')

    installIpcSenderGuard({
      devUrl: !app.isPackaged ? process.env['ELECTRON_RENDERER_URL'] : undefined,
      rendererDir: join(__dirname, '../renderer')
    })

    supervisor = new HarnessSupervisor()
    registerDesktopIpc(supervisor, () => mainWin)

    createWindow()

    try {
      await supervisor.start()
      await supervisor.syncProviders(loadRuntimeProviders())
    } catch (err) {
      console.error('[supervisor] initial start failed:', err instanceof Error ? err.message : String(err))
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
      else showMain()
    })
  })

  let isQuitting = false
  app.on('before-quit', (e) => {
    if (isQuitting || !supervisor) return
    e.preventDefault()
    isQuitting = true
    void supervisor
      .stop()
      .catch(() => {})
      .finally(() => app.exit(0))
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
