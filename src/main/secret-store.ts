import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { app, safeStorage } from 'electron'
import type { ConfiguredProviderProfile, ProviderPreset, ProviderRole } from '../harness/providers'

interface StoredProfile {
  id: string
  label: string
  preset: ProviderPreset
  baseURL: string
  apiKey: string
  model: string
  enabled: boolean
  autoPool?: boolean
  role?: ProviderRole
  systemRole?: boolean
  streaming?: boolean
  nativeTools?: boolean
}

interface StoredConfig {
  activeId?: string
  profiles: StoredProfile[]
}

export interface PublicProviderProfile {
  id: string
  label: string
  preset: ProviderPreset
  baseURL: string
  model: string
  enabled: boolean
  autoPool?: boolean
  role?: ProviderRole
  systemRole?: boolean
  streaming?: boolean
  nativeTools?: boolean
  hasKey: boolean
  keyHint: string
}

export interface PublicProviderState {
  activeId?: string
  profiles: PublicProviderProfile[]
}

function configPath(): string {
  return path.join(app.getPath('userData'), 'providers.json')
}

function writeAtomic(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  const fd = fs.openSync(tmp, 'w', 0o600)
  try {
    fs.writeSync(fd, body, 0, 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  try {
    fs.renameSync(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

function encryptKey(plain: string): string {
  if (!plain) return ''
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return `enc:${safeStorage.encryptString(plain).toString('base64')}`
    }
  } catch {
    /* fallback to plain local storage */
  }
  return `plain:${plain}`
}

function decryptKey(stored: string): string {
  if (!stored) return ''
  if (stored.startsWith('enc:')) {
    try {
      return safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64'))
    } catch {
      return ''
    }
  }
  if (stored.startsWith('plain:')) return stored.slice(6)
  return stored
}

function maskKey(plain: string): string {
  if (!plain) return ''
  if (plain.length <= 8) return '••••'
  return `${plain.slice(0, 3)}…${plain.slice(-4)}`
}

function readStored(): StoredConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath(), 'utf8')) as Partial<StoredConfig>
    return {
      activeId: typeof raw.activeId === 'string' ? raw.activeId : undefined,
      profiles: Array.isArray(raw.profiles) ? raw.profiles : []
    }
  } catch {
    return { profiles: [] }
  }
}

export function loadRuntimeProviders(): { activeId?: string; profiles: ConfiguredProviderProfile[] } {
  const stored = readStored()
  return {
    activeId: stored.activeId,
    profiles: stored.profiles.map((p) => ({
      ...p,
      apiKey: decryptKey(p.apiKey)
    }))
  }
}

export function getPublicProviders(): PublicProviderState {
  const runtime = loadRuntimeProviders()
  return {
    activeId: runtime.activeId,
    profiles: runtime.profiles.map(({ apiKey, ...rest }) => ({
      ...rest,
      hasKey: apiKey.length > 0,
      keyHint: maskKey(apiKey)
    }))
  }
}

export interface SaveProfileInput {
  id: string
  label: string
  preset: ProviderPreset
  baseURL: string
  model: string
  enabled: boolean
  autoPool?: boolean
  role?: ProviderRole
  apiKey?: string
  clearKey?: boolean
  systemRole?: boolean
  streaming?: boolean
  nativeTools?: boolean
}

export function saveProviders(input: { activeId?: string; profiles: SaveProfileInput[] }): PublicProviderState {
  const existing = loadRuntimeProviders()
  const existingMap = new Map(existing.profiles.map((p) => [p.id, p]))

  const nextProfiles: StoredProfile[] = input.profiles
    .filter((p) => p && typeof p.id === 'string' && p.id.trim())
    .map((p) => {
      const prev = existingMap.get(p.id)
      const plainKey = p.clearKey
        ? ''
        : typeof p.apiKey === 'string' && p.apiKey.trim().length > 0
          ? p.apiKey.trim()
          : prev?.apiKey ?? ''
      return {
        id: p.id.trim(),
        label: (p.label || p.preset || 'Provider').trim().slice(0, 60),
        preset: p.preset,
        baseURL: (p.baseURL || '').trim().replace(/\/+$/, ''),
        model: (p.model || '').trim(),
        enabled: p.enabled !== false,
        autoPool: Boolean(p.autoPool),
        role: p.role ?? 'auto',
        systemRole: p.systemRole,
        streaming: p.streaming,
        nativeTools: p.nativeTools,
        apiKey: encryptKey(plainKey)
      }
    })

  const nextActiveId =
    input.activeId && nextProfiles.some((p) => p.id === input.activeId)
      ? input.activeId
      : nextProfiles.find((p) => p.enabled)?.id

  writeAtomic(configPath(), JSON.stringify({ activeId: nextActiveId, profiles: nextProfiles }, null, 2))
  return getPublicProviders()
}
