import { contextBridge, ipcRenderer } from 'electron'

const altoRecovery = Object.freeze({
  getState: () => ipcRenderer.invoke('alto-clean:recovery-state'),
  restart: () => ipcRenderer.invoke('alto-clean:recovery-restart'),
  copyDiagnostics: () => ipcRenderer.invoke('alto-clean:recovery-copy-diagnostics')
})

contextBridge.exposeInMainWorld('altoRecovery', altoRecovery)
