import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { app, safeStorage } from 'electron'
import type { BackupSecrets } from './backup'
import type { ConfiguredProviderProfile, ModelCostTier, ProviderPreset, ProviderRole } from '../harness/providers'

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
  costTier?: ModelCostTier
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
  costTier?: ModelCostTier
  systemRole?: boolean
  streaming?: boolean
  nativeTools?: boolean
  hasKey: boolean
  keyHint: string
  decryptFailed?: boolean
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

function mcpKeyPath(): string {
  return path.join(app.getPath('userData'), 'mcp-master.key')
}

export function getOrCreateMcpSecretKeyHex(): string {
  const file = mcpKeyPath()
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8').trim()
    const dec = decryptKey(raw)
    if (dec.ok && /^[0-9a-f]{64}$/i.test(dec.value)) {
      return dec.value.toLowerCase()
    }
    if (raw.startsWith('enc:') && !dec.ok) {
      throw new Error('تعذّر فك تشفير مفتاح أسرار MCP — لم يتم استبداله لحماية بياناتك.')
    }
  }
  const freshHex = randomBytes(32).toString('hex')
  writeAtomic(file, encryptKey(freshHex))
  return freshHex
}

function encryptKey(plain: string): string {
  if (!plain) return ''
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('نظام التشفير الآمن (OS Safe Storage) غير متاح حالياً — لم يتم حفظ المفتاح نصاً عادياً.')
  }
  return `enc:${safeStorage.encryptString(plain).toString('base64')}`
}

function decryptKey(stored: string): { ok: boolean; value: string; raw: string } {
  if (!stored) return { ok: true, value: '', raw: '' }
  if (stored.startsWith('enc:')) {
    try {
      return {
        ok: true,
        value: safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64')),
        raw: stored
      }
    } catch {
      return { ok: false, value: '', raw: stored }
    }
  }
  if (stored.startsWith('plain:')) return { ok: true, value: stored.slice(6), raw: stored }
  return { ok: true, value: stored, raw: stored }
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
      // Google closed personal sign-in for Gemini CLI; accounts saved by older versions are dropped.
      profiles: Array.isArray(raw.profiles) ? raw.profiles.filter((p) => (p.preset as string) !== 'cli_gemini') : []
    }
  } catch {
    return { profiles: [] }
  }
}

export function readBackupSecrets(): BackupSecrets {
  const providerKeys = Object.fromEntries(readStored().profiles.map((p) => [p.id, decryptKey(p.apiKey).value]))
  return { providerKeys, mcpKeyHex: getOrCreateMcpSecretKeyHex() }
}

/** Locks the keys of a restored backup to this computer. */
export function sealBackupSecrets(secrets: BackupSecrets): void {
  const stored = readStored()
  const profiles = stored.profiles.map((p) => ({ ...p, apiKey: encryptKey(secrets.providerKeys[p.id] ?? '') }))
  if (profiles.length > 0) writeAtomic(configPath(), JSON.stringify({ ...stored, profiles }, null, 2))
  if (secrets.mcpKeyHex) writeAtomic(mcpKeyPath(), encryptKey(secrets.mcpKeyHex))
}

export function loadRuntimeProviders(): { activeId?: string; profiles: ConfiguredProviderProfile[] } {
  const stored = readStored()
  return {
    activeId: stored.activeId,
    profiles: stored.profiles.map((p) => ({
      ...p,
      apiKey: decryptKey(p.apiKey).value
    }))
  }
}

export function getPublicProviders(): PublicProviderState {
  const stored = readStored()
  return {
    activeId: stored.activeId,
    profiles: stored.profiles.map(({ apiKey, ...rest }) => {
      const dec = decryptKey(apiKey)
      return {
        ...rest,
        hasKey: dec.ok ? dec.value.length > 0 : true,
        keyHint: dec.ok ? maskKey(dec.value) : '⚠️ تعذّر فك التشفير',
        ...(dec.ok ? {} : { decryptFailed: true })
      }
    })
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
  costTier?: ModelCostTier
  apiKey?: string
  clearKey?: boolean
  systemRole?: boolean
  streaming?: boolean
  nativeTools?: boolean
}

export function saveProviders(input: { activeId?: string; profiles: SaveProfileInput[] }): PublicProviderState {
  const stored = readStored()
  const existingMap = new Map(stored.profiles.map((p) => [p.id, p]))

  const nextProfiles: StoredProfile[] = input.profiles
    .filter((p) => p && typeof p.id === 'string' && p.id.trim())
    .map((p) => {
      const prev = existingMap.get(p.id)
      let storedApiKey: string
      if (p.clearKey) {
        storedApiKey = ''
      } else if (typeof p.apiKey === 'string' && p.apiKey.trim().length > 0) {
        storedApiKey = encryptKey(p.apiKey.trim())
      } else if (prev?.apiKey) {
        // Preserve raw enc: blob untouched even if decrypt failed on this machine/session!
        storedApiKey = prev.apiKey
      } else {
        storedApiKey = ''
      }
      return {
        id: p.id.trim(),
        label: (p.label || p.preset || 'Provider').trim().slice(0, 60),
        preset: p.preset,
        baseURL: (p.baseURL || '').trim().replace(/\/+$/, ''),
        model: (p.model || '').trim(),
        enabled: p.enabled !== false,
        autoPool: Boolean(p.autoPool),
        role: p.role ?? 'auto',
        ...(p.costTier ? { costTier: p.costTier } : {}),
        systemRole: p.systemRole,
        streaming: p.streaming,
        nativeTools: p.nativeTools,
        apiKey: storedApiKey
      }
    })

  const nextActiveId =
    input.activeId && nextProfiles.some((p) => p.id === input.activeId)
      ? input.activeId
      : nextProfiles.find((p) => p.enabled)?.id

  writeAtomic(configPath(), JSON.stringify({ activeId: nextActiveId, profiles: nextProfiles }, null, 2))
  return getPublicProviders()
}
