import { execFile, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeAtomicText } from './atomic-write'
import { buildChildEnv } from './child-env'
import { isBinaryFile } from './checkpoints'
import { SECRET_LEAK_RE } from './memory'

export interface SecretFinding {
  file: string
  line: number
  label: string
}

export interface PublishPreview {
  ok: boolean
  visibility: 'private'
  repoName: string
  fileCount: number
  files: string[]
  existingOrigin?: string
  secretFindings: SecretFinding[]
  willIgnore: string[]
}

export interface PublishResult {
  ok: boolean
  blocked?: boolean
  reason?: string
  existingOrigin?: string
  repoUrl?: string
  visibility: 'private' | 'public'
  secretFindings: SecretFinding[]
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.alto'])
const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024

const EXTRA_SECRET_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'private_key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  { label: 'aws_secret', re: /AWS_SECRET_ACCESS_KEY\s*[:=]\s*['"]?[A-Za-z0-9/+=]{20,}/ },
  { label: 'github_env_token', re: /(?:GH_TOKEN|GITHUB_TOKEN)\s*[:=]\s*['"]?[A-Za-z0-9_-]{16,}/ },
  { label: 'openai_env_key', re: /OPENAI_API_KEY\s*[:=]\s*['"]?[A-Za-z0-9_-]{16,}/ },
  { label: 'gemini_env_key', re: /GEMINI_API_KEY\s*[:=]\s*['"]?[A-Za-z0-9_-]{16,}/ }
]

const REQUIRED_GITIGNORE_ENTRIES = ['.alto/', '.env', '.env.*', 'node_modules/']

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
  return new RegExp(`^${escaped}$`, 'i')
}

function loadIgnoreMatchers(root: string): Array<(rel: string, isDir: boolean) => boolean> {
  const patterns = new Set<string>(REQUIRED_GITIGNORE_ENTRIES)
  const giPath = path.join(root, '.gitignore')
  if (fs.existsSync(giPath)) {
    try {
      for (const raw of fs.readFileSync(giPath, 'utf8').split(/\r?\n/)) {
        const line = raw.trim()
        if (!line || line.startsWith('#') || line.startsWith('!')) continue
        patterns.add(line)
      }
    } catch {
      /* ignore unreadable .gitignore */
    }
  }
  const matchers: Array<(rel: string, isDir: boolean) => boolean> = []
  for (const pat of patterns) {
    const clean = pat.replace(/^\//, '').replace(/\\/g, '/')
    if (clean.endsWith('/')) {
      const dirName = clean.slice(0, -1)
      const rx = globToRegExp(dirName)
      matchers.push((rel, isDir) => {
        const segs = rel.split('/')
        if (dirName.includes('/')) {
          return rel === dirName || rel.startsWith(`${dirName}/`) || (isDir && rx.test(rel))
        }
        return segs.some((s, idx) => (isDir || idx < segs.length - 1) && rx.test(s))
      })
    } else if (clean.includes('/')) {
      const rx = globToRegExp(clean)
      matchers.push((rel) => rx.test(rel))
    } else {
      const rx = globToRegExp(clean)
      matchers.push((rel) => {
        const base = rel.split('/').pop() ?? rel
        return rx.test(base)
      })
    }
  }
  return matchers
}

function isIgnored(rel: string, isDir: boolean, matchers: Array<(rel: string, isDir: boolean) => boolean>): boolean {
  return matchers.some((m) => m(rel, isDir))
}

function walkProjectFiles(
  root: string,
  relDir: string,
  out: string[],
  matchers: Array<(rel: string, isDir: boolean) => boolean>
): void {
  const dir = relDir ? path.join(root, relDir) : root
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const ent of entries) {
    if (SKIP_DIRS.has(ent.name)) continue
    const rel = relDir ? `${relDir}/${ent.name}` : ent.name
    if (ent.isDirectory()) {
      if (isIgnored(rel, true, matchers)) continue
      walkProjectFiles(root, rel, out, matchers)
    } else if (ent.isFile()) {
      if (isIgnored(rel, false, matchers)) continue
      out.push(rel)
    }
  }
}

function getExistingOriginSync(root: string): string | undefined {
  if (!fs.existsSync(path.join(root, '.git'))) return undefined
  const res = spawnSync('git', ['remote', 'get-url', 'origin'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true
  })
  if (res.status === 0 && typeof res.stdout === 'string' && res.stdout.trim()) {
    return res.stdout.trim()
  }
  return undefined
}

function listPublishableFilesSync(root: string): string[] {
  if (fs.existsSync(path.join(root, '.git'))) {
    const res = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true
    })
    if (res.status === 0 && typeof res.stdout === 'string') {
      return [...new Set(res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean))]
    }
  }
  const files: string[] = []
  walkProjectFiles(root, '', files, loadIgnoreMatchers(root))
  return files
}

export function scanFilesForSecrets(cwd: string, files: string[]): SecretFinding[] {
  const root = path.resolve(cwd)
  const findings: SecretFinding[] = []

  for (const rel of files) {
    const full = path.join(root, rel)
    try {
      const stat = fs.statSync(full)
      if (!stat.isFile() || stat.size > MAX_SCAN_FILE_BYTES) continue
      const buf = fs.readFileSync(full)
      if (isBinaryFile(full, buf)) continue
      const lines = buf.toString('utf8').split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        if (SECRET_LEAK_RE.test(line)) {
          findings.push({ file: rel, line: i + 1, label: 'api_key_or_token' })
          continue
        }
        for (const p of EXTRA_SECRET_PATTERNS) {
          if (p.re.test(line)) {
            findings.push({ file: rel, line: i + 1, label: p.label })
            break
          }
        }
      }
    } catch {
      /* skip unreadable */
    }
  }

  return findings
}

export function scanWorkspaceForSecrets(cwd: string, files?: string[]): SecretFinding[] {
  const root = path.resolve(cwd)
  const targetFiles = files ?? listPublishableFilesSync(root)
  return scanFilesForSecrets(root, targetFiles)
}

function ensureGitignore(cwd: string): void {
  const fp = path.join(path.resolve(cwd), '.gitignore')
  const existing = fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : ''
  const existingLines = new Set(existing.split(/\r?\n/).map((l) => l.trim()))
  const missing = REQUIRED_GITIGNORE_ENTRIES.filter((entry) => !existingLines.has(entry))
  if (missing.length === 0 && existing) return
  const next = [existing.trimEnd(), ...missing].filter(Boolean).join('\n') + '\n'
  writeAtomicText(fp, next)
}

function sanitizeRepoName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'alto-project'
}

function runCmd(cmd: string, args: string[], cwd: string, extraEnv?: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { cwd, env: buildChildEnv(extraEnv), timeout: 60_000, windowsHide: true },
      (err, stdout, stderr) => {
        const code = err && typeof (err as NodeJS.ErrnoException & { code?: number }).code === 'number'
          ? (err as unknown as { code: number }).code
          : err
            ? 1
            : 0
        resolve({ code, stdout: String(stdout ?? '').trim(), stderr: String(stderr ?? '').trim() })
      }
    )
  })
}

export function previewPublish(cwd: string, repoName?: string): PublishPreview {
  const root = path.resolve(cwd)
  const files = listPublishableFilesSync(root)
  const existingOrigin = getExistingOriginSync(root)
  const secretFindings = scanFilesForSecrets(root, files)
  return {
    ok: secretFindings.length === 0,
    visibility: 'private',
    repoName: sanitizeRepoName(repoName || path.basename(root)),
    fileCount: files.length,
    files: files.slice(0, 200),
    ...(existingOrigin ? { existingOrigin } : {}),
    secretFindings,
    willIgnore: [...REQUIRED_GITIGNORE_ENTRIES]
  }
}

export async function publishProjectToGitHub(opts: {
  cwd: string
  repoName?: string
  visibility?: 'private' | 'public'
  confirmPublic?: boolean
  replaceOrigin?: boolean
  githubToken?: string
  dryRun?: boolean
  fetchImpl?: typeof fetch
}): Promise<PublishResult> {
  const root = path.resolve(opts.cwd)
  const visibility: 'private' | 'public' =
    opts.visibility === 'public' && opts.confirmPublic === true ? 'public' : 'private'

  // Protect existing git remote origin unless owner explicitly confirmed replacement
  if (fs.existsSync(path.join(root, '.git'))) {
    const originCheck = await runCmd('git', ['remote', 'get-url', 'origin'], root)
    if (originCheck.code === 0 && originCheck.stdout.trim() && opts.replaceOrigin !== true) {
      return {
        ok: false,
        blocked: true,
        reason: 'existing_origin',
        existingOrigin: originCheck.stdout.trim(),
        visibility,
        secretFindings: []
      }
    }
  }

  const preFindings = scanWorkspaceForSecrets(root)
  if (preFindings.length > 0) {
    return {
      ok: false,
      blocked: true,
      reason: `Blocked publish: secret detected in ${preFindings.map((f) => `${f.file}:${f.line}`).join(', ')}`,
      visibility,
      secretFindings: preFindings
    }
  }

  ensureGitignore(root)
  const repoName = sanitizeRepoName(opts.repoName || path.basename(root))

  if (opts.dryRun) {
    return {
      ok: true,
      visibility,
      repoUrl: `https://github.com/OWNER/${repoName}`,
      secretFindings: []
    }
  }

  if (!fs.existsSync(path.join(root, '.git'))) {
    await runCmd('git', ['init'], root)
  }
  await runCmd('git', ['add', '-A'], root)
  const staged = await runCmd('git', ['ls-files', '--cached'], root)
  const stagedFiles = staged.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
  const stagedFindings = scanFilesForSecrets(root, stagedFiles)
  if (stagedFindings.length > 0) {
    await runCmd('git', ['reset'], root)
    return {
      ok: false,
      blocked: true,
      reason: `Blocked publish: secret detected in ${stagedFindings.map((f) => `${f.file}:${f.line}`).join(', ')}`,
      visibility,
      secretFindings: stagedFindings
    }
  }
  await runCmd('git', ['commit', '-m', 'chore: initial commit from Alto Clean'], root)

  // Prefer gh CLI when authenticated
  const ghCheck = await runCmd('gh', ['auth', 'status'], root)
  if (ghCheck.code === 0) {
    const flag = visibility === 'public' ? '--public' : '--private'
    const created = await runCmd('gh', ['repo', 'create', repoName, flag, '--source', '.', '--push'], root)
    if (created.code === 0) {
      const urlMatch = created.stdout.match(/https:\/\/github\.com\/[^\s]+/i)
      return {
        ok: true,
        visibility,
        repoUrl: urlMatch?.[0] ?? `https://github.com/${repoName}`,
        secretFindings: []
      }
    }
    return {
      ok: false,
      reason: created.stderr || created.stdout || 'gh repo create failed',
      visibility,
      secretFindings: []
    }
  }

  if (!opts.githubToken?.trim()) {
    return {
      ok: false,
      reason: 'GitHub CLI is not logged in and no GitHub token is configured.',
      visibility,
      secretFindings: []
    }
  }

  const doFetch = opts.fetchImpl ?? fetch
  const apiRes = await doFetch('https://api.github.com/user/repos', {
    method: 'POST',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${opts.githubToken.trim()}`,
      'content-type': 'application/json',
      'user-agent': 'AltoClean'
    },
    body: JSON.stringify({
      name: repoName,
      private: visibility === 'private'
    })
  })
  if (!apiRes.ok) {
    return {
      ok: false,
      reason: `GitHub API returned HTTP ${apiRes.status}`,
      visibility,
      secretFindings: []
    }
  }
  const repoJson = (await apiRes.json()) as { html_url?: string; clone_url?: string }
  const cloneUrl = repoJson.clone_url
  if (!cloneUrl) {
    return {
      ok: false,
      reason: 'GitHub API did not return clone_url.',
      visibility,
      secretFindings: []
    }
  }

  // Push using temporary GIT_ASKPASS helper — never embed token in URL or CLI args!
  const askPassExt = process.platform === 'win32' ? '.cmd' : '.sh'
  const askPassFile = path.join(os.tmpdir(), `alto-askpass-${process.pid}-${Date.now()}${askPassExt}`)
  const askPassBody =
    process.platform === 'win32'
      ? '@echo off\r\nif "%~1"=="Username" (echo x-access-token) else (echo %ALTO_GIT_PAT%)\r\n'
      : '#!/bin/sh\ncase "$1" in Username*) echo x-access-token ;; *) echo "$ALTO_GIT_PAT" ;; esac\n'
  fs.writeFileSync(askPassFile, askPassBody, { mode: 0o700 })

  try {
    await runCmd('git', ['remote', 'remove', 'origin'], root)
    await runCmd('git', ['remote', 'add', 'origin', cloneUrl], root)
    const pushed = await runCmd('git', ['push', '-u', 'origin', 'HEAD'], root, {
      GIT_ASKPASS: askPassFile,
      GIT_TERMINAL_PROMPT: '0',
      ALTO_GIT_PAT: opts.githubToken.trim()
    })
    if (pushed.code !== 0) {
      return {
        ok: false,
        reason: pushed.stderr || pushed.stdout || 'git push failed',
        visibility,
        secretFindings: []
      }
    }
    return {
      ok: true,
      visibility,
      repoUrl: repoJson.html_url ?? cloneUrl.replace(/\.git$/, ''),
      secretFindings: []
    }
  } finally {
    fs.rmSync(askPassFile, { force: true })
  }
}
