import { execFile, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeAtomicText } from './atomic-write'
import { buildChildEnv } from './child-env'
import { scanFiles, type ScanResult, type SecretFinding } from './secret-scan'

export interface PublishPreview {
  ok: boolean
  visibility: 'private'
  repoName: string
  fileCount: number
  files: string[]
  existingOrigin?: string
  secretFindings: SecretFinding[]
  unscannedFiles?: string[]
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
  unscannedFiles?: string[]
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.alto'])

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

/** Names exactly as they are on disk; without -z git quotes and escapes Arabic ones. Undefined when git fails. */
function gitListFiles(root: string, args: string[]): string[] | undefined {
  const res = spawnSync('git', ['ls-files', '-z', ...args], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024
  })
  return res.status === 0 ? [...new Set(res.stdout.split('\0').filter(Boolean))] : undefined
}

function listPublishableFilesSync(root: string): string[] {
  if (fs.existsSync(path.join(root, '.git'))) {
    // The required entries may not be in .gitignore yet; a preview must not write them.
    const ignored = REQUIRED_GITIGNORE_ENTRIES.map((entry) => `--exclude=${entry}`)
    const listed = gitListFiles(root, ['--cached', '--others', '--exclude-standard', ...ignored])
    // Git still lists files deleted since the last commit; they are not published.
    if (listed) return listed.filter((file) => fs.lstatSync(path.join(root, file), { throwIfNoEntry: false }))
  }
  const files: string[] = []
  walkProjectFiles(root, '', files, loadIgnoreMatchers(root))
  return files
}

export function scanWorkspaceForSecrets(cwd: string): SecretFinding[] {
  const root = path.resolve(cwd)
  return scanFiles(root, listPublishableFilesSync(root)).findings
}

/** The refusal to publish, or undefined when every file was read and is clean. */
function refusal(scan: ScanResult, visibility: PublishResult['visibility']): PublishResult | undefined {
  if (scan.findings.length + scan.unscanned.length === 0) return undefined
  const reasons = [
    scan.findings.length > 0 ? `Blocked publish: secret detected in ${scan.findings.map((f) => `${f.file}:${f.line}`).join(', ')}` : '',
    scan.unscanned.length > 0 ? `وقّفنا النشر لأن هالملفات ما قدرنا نفحصها: ${scan.unscanned.join('، ')}` : ''
  ]
  return {
    ok: false,
    blocked: true,
    reason: reasons.filter(Boolean).join('\n'),
    visibility,
    secretFindings: scan.findings,
    ...(scan.unscanned.length > 0 ? { unscannedFiles: scan.unscanned } : {})
  }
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
  const { findings: secretFindings, unscanned } = scanFiles(root, files)
  return {
    ok: secretFindings.length + unscanned.length === 0,
    visibility: 'private',
    repoName: sanitizeRepoName(repoName || path.basename(root)),
    fileCount: files.length,
    files: files.slice(0, 200),
    ...(existingOrigin ? { existingOrigin } : {}),
    secretFindings,
    ...(unscanned.length > 0 ? { unscannedFiles: unscanned } : {}),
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

  ensureGitignore(root)
  const refused = refusal(scanFiles(root, listPublishableFilesSync(root)), visibility)
  if (refused) return refused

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
  const stagedFiles = gitListFiles(root, ['--cached'])
  const stagedRefusal: PublishResult | undefined = stagedFiles
    ? refusal(scanFiles(root, stagedFiles), visibility)
    : { ok: false, blocked: true, reason: 'وقّفنا النشر لأن git ما عطانا قائمة الملفات لنفحصها.', visibility, secretFindings: [] }
  if (stagedRefusal) {
    await runCmd('git', ['reset'], root)
    return stagedRefusal
  }
  await runCmd('git', ['commit', '-m', 'chore: initial commit from Alto'], root)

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
