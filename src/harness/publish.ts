import { execFile } from 'node:child_process'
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
  secretFindings: SecretFinding[]
  willIgnore: string[]
}

export interface PublishResult {
  ok: boolean
  blocked?: boolean
  reason?: string
  repoUrl?: string
  visibility: 'private' | 'public'
  secretFindings: SecretFinding[]
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.alto', 'dist', 'out', 'release'])
const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024

const EXTRA_SECRET_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'private_key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  { label: 'aws_secret', re: /AWS_SECRET_ACCESS_KEY\s*[:=]\s*['"]?[A-Za-z0-9/+=]{20,}/ },
  { label: 'github_env_token', re: /(?:GH_TOKEN|GITHUB_TOKEN)\s*[:=]\s*['"]?[A-Za-z0-9_-]{16,}/ },
  { label: 'openai_env_key', re: /OPENAI_API_KEY\s*[:=]\s*['"]?[A-Za-z0-9_-]{16,}/ },
  { label: 'gemini_env_key', re: /GEMINI_API_KEY\s*[:=]\s*['"]?[A-Za-z0-9_-]{16,}/ }
]

const REQUIRED_GITIGNORE_ENTRIES = ['.alto/', '.env', '.env.*', 'node_modules/']

function walkProjectFiles(root: string, relDir: string, out: string[]): void {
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
      walkProjectFiles(root, rel, out)
    } else if (ent.isFile()) {
      out.push(rel)
    }
  }
}

export function scanWorkspaceForSecrets(cwd: string): SecretFinding[] {
  const root = path.resolve(cwd)
  const files: string[] = []
  walkProjectFiles(root, '', files)
  const findings: SecretFinding[] = []

  for (const rel of files) {
    const full = path.join(root, rel)
    try {
      const stat = fs.statSync(full)
      if (stat.size > MAX_SCAN_FILE_BYTES) continue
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
  const files: string[] = []
  walkProjectFiles(root, '', files)
  const secretFindings = scanWorkspaceForSecrets(root)
  return {
    ok: secretFindings.length === 0,
    visibility: 'private',
    repoName: sanitizeRepoName(repoName || path.basename(root)),
    fileCount: files.length,
    secretFindings,
    willIgnore: [...REQUIRED_GITIGNORE_ENTRIES]
  }
}

export async function publishProjectToGitHub(opts: {
  cwd: string
  repoName?: string
  visibility?: 'private' | 'public'
  confirmPublic?: boolean
  githubToken?: string
  dryRun?: boolean
  fetchImpl?: typeof fetch
}): Promise<PublishResult> {
  const root = path.resolve(opts.cwd)
  const visibility: 'private' | 'public' =
    opts.visibility === 'public' && opts.confirmPublic === true ? 'public' : 'private'
  const secretFindings = scanWorkspaceForSecrets(root)

  if (secretFindings.length > 0) {
    return {
      ok: false,
      blocked: true,
      reason: `Blocked publish: secret detected in ${secretFindings.map((f) => `${f.file}:${f.line}`).join(', ')}`,
      visibility,
      secretFindings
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
