import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { APP_VERSION } from './version'

export const DEFAULT_UPDATE_REPO = 'tareknahas85-star/alto-ai'

const ALLOWED_REDIRECT_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'codeload.github.com'
])

const MIN_INSTALLER_BYTES = 512 * 1024
const MAX_REDIRECTS = 6

export interface UpdateCheckResult {
  ok: boolean
  currentVersion: string
  latestVersion?: string
  updateAvailable: boolean
  noReleasesYet?: boolean
  releaseName?: string
  releaseUrl?: string
  releaseNotes?: string
  publishedAt?: string
  assetName?: string
  assetUrl?: string
  assetSize?: number
  repoUrl: string
  error?: string
}

export interface UpdateInstallStatus {
  phase: 'idle' | 'downloading' | 'verifying' | 'launching' | 'launched' | 'error'
  version?: string
  assetName?: string
  downloadedBytes: number
  totalBytes: number
  percent: number
  installerPath?: string
  error?: string
}

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string
}

function parseSemver(raw: string): ParsedSemver {
  const cleaned = raw.trim().replace(/^v/i, '').split('+')[0] ?? ''
  const dashIdx = cleaned.indexOf('-')
  const corePart = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned
  const prerelease = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : ''
  const parts = corePart.split('.').map((p) => {
    const n = Number.parseInt(p, 10)
    return Number.isFinite(n) && n >= 0 ? n : 0
  })
  return {
    major: parts[0] ?? 0,
    minor: parts[1] ?? 0,
    patch: parts[2] ?? 0,
    prerelease
  }
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1
  if (pa.prerelease === pb.prerelease) return 0
  if (!pa.prerelease) return 1
  if (!pb.prerelease) return -1
  return pa.prerelease > pb.prerelease ? 1 : -1
}

export function isAllowedGitHubAssetUrl(rawUrl: string, ownerRepo: string = DEFAULT_UPDATE_REPO): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  if (parsed.hostname.toLowerCase() !== 'github.com') return false
  const expectedPrefix = `/${ownerRepo.trim().toLowerCase()}/releases/download/`
  const pathname = parsed.pathname
  if (!pathname.toLowerCase().startsWith(expectedPrefix)) return false
  if (!/\.exe$/i.test(pathname)) return false
  if (pathname.includes('..') || decodeURIComponent(pathname).includes('..')) return false
  return true
}

function isAllowedRedirectHost(hostname: string): boolean {
  return ALLOWED_REDIRECT_HOSTS.has(hostname.toLowerCase())
}

interface GitHubAsset {
  name?: string
  browser_download_url?: string
  size?: number
}

interface GitHubReleaseResponse {
  tag_name?: string
  name?: string
  html_url?: string
  body?: string
  published_at?: string
  assets?: GitHubAsset[]
}

export async function checkForGitHubUpdate(opts?: {
  repo?: string
  currentVersion?: string
  platform?: NodeJS.Platform
  fetchFn?: typeof fetch
}): Promise<UpdateCheckResult> {
  const repo = (opts?.repo ?? DEFAULT_UPDATE_REPO).trim()
  const currentVersion = (opts?.currentVersion ?? APP_VERSION).trim()
  const repoUrl = `https://github.com/${repo}`
  const fetchImpl = opts?.fetchFn ?? globalThis.fetch

  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `Alto-Desktop/${currentVersion}`
      },
      signal: AbortSignal.timeout(12_000)
    })

    if (res.status === 404) {
      return {
        ok: true,
        currentVersion,
        updateAvailable: false,
        noReleasesYet: true,
        repoUrl
      }
    }

    if (!res.ok) {
      return {
        ok: false,
        currentVersion,
        updateAvailable: false,
        repoUrl,
        error: `GitHub API HTTP ${res.status}`
      }
    }

    const data = (await res.json()) as GitHubReleaseResponse
    const latestVersion = String(data.tag_name ?? '').replace(/^v/i, '').trim()
    const assets = Array.isArray(data.assets) ? data.assets : []
    const validAssets = assets.filter(
      (a): a is GitHubAsset & { name: string; browser_download_url: string } =>
        typeof a?.name === 'string' &&
        typeof a?.browser_download_url === 'string' &&
        isAllowedGitHubAssetUrl(a.browser_download_url, repo)
    )
    // The in-app installer runs a Windows setup file; elsewhere the release page is the way to update.
    const installerAsset =
      (opts?.platform ?? process.platform) === 'win32'
        ? (validAssets.find((a) => /^Alto-.*-setup\.exe$/i.test(a.name)) ??
          validAssets.find((a) => /\.exe$/i.test(a.name)))
        : undefined

    const updateAvailable = Boolean(
      latestVersion && currentVersion !== 'unknown' && compareSemver(latestVersion, currentVersion) > 0
    )

    return {
      ok: true,
      currentVersion,
      latestVersion: latestVersion || undefined,
      updateAvailable,
      releaseName: typeof data.name === 'string' ? data.name : undefined,
      releaseUrl: typeof data.html_url === 'string' ? data.html_url : `${repoUrl}/releases`,
      releaseNotes: typeof data.body === 'string' ? data.body : undefined,
      publishedAt: typeof data.published_at === 'string' ? data.published_at : undefined,
      assetName: installerAsset?.name,
      assetUrl: installerAsset?.browser_download_url,
      assetSize: typeof installerAsset?.size === 'number' ? installerAsset.size : undefined,
      repoUrl
    }
  } catch (err) {
    return {
      ok: false,
      currentVersion,
      updateAvailable: false,
      repoUrl,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

export class UpdateInstallerManager {
  private status: UpdateInstallStatus = {
    phase: 'idle',
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0
  }

  getStatus(): UpdateInstallStatus {
    return { ...this.status }
  }

  startDownloadAndInstall(input: {
    assetUrl: string
    assetName: string
    version?: string
    repo?: string
  }): { ok: boolean; status: UpdateInstallStatus; error?: string } {
    if (
      this.status.phase === 'downloading' ||
      this.status.phase === 'verifying' ||
      this.status.phase === 'launching'
    ) {
      return {
        ok: false,
        status: this.getStatus(),
        error: 'Update already in progress'
      }
    }

    const repo = (input.repo ?? DEFAULT_UPDATE_REPO).trim()
    if (!isAllowedGitHubAssetUrl(input.assetUrl, repo)) {
      return {
        ok: false,
        status: this.getStatus(),
        error: 'Asset URL is not an allowed GitHub release executable for this repository'
      }
    }

    const safeName = path.basename(input.assetName || 'Alto-setup.exe').replace(/[^a-zA-Z0-9._-]/g, '_')
    if (!/\.exe$/i.test(safeName)) {
      return {
        ok: false,
        status: this.getStatus(),
        error: 'Installer file name must end with .exe'
      }
    }

    this.status = {
      phase: 'downloading',
      version: input.version?.trim() || undefined,
      assetName: safeName,
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0
    }

    void this.runDownloadAndLaunch(input.assetUrl.trim(), safeName).catch((err) => {
      this.status = {
        ...this.status,
        phase: 'error',
        error: err instanceof Error ? err.message : String(err)
      }
    })

    return { ok: true, status: this.getStatus() }
  }

  private async fetchFollowingAllowedRedirects(startUrl: string): Promise<Response> {
    let currentUrl = startUrl
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const parsed = new URL(currentUrl)
      if (parsed.protocol !== 'https:' || !isAllowedRedirectHost(parsed.hostname)) {
        throw new Error(`Blocked redirect to untrusted host: ${parsed.hostname}`)
      }
      const res = await fetch(currentUrl, {
        redirect: 'manual',
        headers: {
          'User-Agent': `Alto-Desktop/${APP_VERSION}`,
          Accept: 'application/octet-stream'
        },
        signal: AbortSignal.timeout(180_000)
      })

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        if (!location) throw new Error(`Redirect response (HTTP ${res.status}) missing Location header`)
        const nextUrl = new URL(location, currentUrl)
        if (nextUrl.protocol !== 'https:' || !isAllowedRedirectHost(nextUrl.hostname)) {
          throw new Error(`Blocked redirect to untrusted URL: ${nextUrl.origin}`)
        }
        currentUrl = nextUrl.toString()
        continue
      }

      if (!res.ok) {
        throw new Error(`Download failed (HTTP ${res.status})`)
      }
      return res
    }
    throw new Error('Too many redirects while downloading installer')
  }

  private async runDownloadAndLaunch(assetUrl: string, safeName: string): Promise<void> {
    const updatesDir = path.join(os.tmpdir(), 'alto-updates')
    fs.mkdirSync(updatesDir, { recursive: true })
    const destPath = path.join(updatesDir, safeName)
    const partPath = `${destPath}.part`

    try {
      const res = await this.fetchFollowingAllowedRedirects(assetUrl)
      if (!res.body) throw new Error('Empty response body while downloading update')

      const contentLen = Number.parseInt(res.headers.get('content-length') ?? '0', 10)
      const totalBytes = Number.isFinite(contentLen) && contentLen > 0 ? contentLen : 0
      this.status = { ...this.status, totalBytes }

      const nodeReadable = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream)
      let downloaded = 0
      nodeReadable.on('data', (chunk: Buffer) => {
        downloaded += chunk.byteLength
        const percent = totalBytes > 0 ? Math.min(99, Math.round((downloaded / totalBytes) * 100)) : 0
        this.status = { ...this.status, downloadedBytes: downloaded, percent }
      })

      const writeStream = fs.createWriteStream(partPath)
      await pipeline(nodeReadable, writeStream)

      this.status = { ...this.status, phase: 'verifying', downloadedBytes: downloaded, percent: 100 }

      const stat = fs.statSync(partPath)
      if (stat.size < MIN_INSTALLER_BYTES) {
        throw new Error(`Downloaded installer is too small (${stat.size} bytes)`)
      }

      const fd = fs.openSync(partPath, 'r')
      const header = Buffer.alloc(2)
      try {
        fs.readSync(fd, header, 0, 2, 0)
      } finally {
        fs.closeSync(fd)
      }
      if (header[0] !== 0x4d || header[1] !== 0x5a) {
        throw new Error('Downloaded file is not a valid Windows executable (missing MZ header)')
      }

      fs.renameSync(partPath, destPath)

      this.status = { ...this.status, phase: 'launching', installerPath: destPath, percent: 100 }

      const child = spawn(destPath, [], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false
      })
      child.unref()

      this.status = { ...this.status, phase: 'launched', installerPath: destPath, percent: 100 }
    } catch (err) {
      try {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath)
      } catch {
        /* ignore cleanup errors */
      }
      throw err
    }
  }
}
