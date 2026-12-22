import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { quarantineCorruptFile, writeAtomicText } from './atomic-write'
import { resolveSafePath } from './builtin-tools'
import type { ToolRegistry } from './tools'
import { APP_VERSION } from './version'

export type SkillScope = 'user' | 'project' | 'builtin'

export interface SkillSummary {
  id: string
  slug: string
  name: string
  description: string
  scope: SkillScope
  sourceLabel: string
  enabled: boolean
  filePath?: string
  hasReferences: boolean
  tags?: string[]
}

export interface SkillDetail extends SkillSummary {
  body: string
  rawMarkdown: string
  referenceFiles: string[]
}

export interface ExternalSkillEntry {
  slug: string
  name: string
  description: string
  source: 'claude' | 'gemini' | 'agents'
  sourcePath: string
  alreadyImported: boolean
}

export interface SaveUserSkillInput {
  slug?: string
  name?: string
  description?: string
  body?: string
  tags?: string[]
  rawMarkdown?: string
  enable?: boolean
}

interface BuiltinSkillDef {
  slug: string
  name: string
  description: string
  tags: string[]
  body: string
}

interface SkillsStateFile {
  enabledIds: string[]
  disabledProjectIds: string[]
}

const STARTER_SKILLS: readonly BuiltinSkillDef[] = [
  {
    slug: 'landing-page-craft',
    name: 'تصميم صفحات هبوط احترافية',
    description: 'Build eye-catching RTL/LTR landing pages using real verified images from web_image_search with referrerpolicy="no-referrer".',
    tags: ['ui', 'html', 'design'],
    body: `# Landing Page Craft

## Workflow
1. Confirm the target language and direction (\`dir="rtl"\` for Arabic, \`dir="ltr"\` for English).
2. Always call \`web_image_search\` FIRST to gather real verified photo URLs. NEVER invent or guess image URLs from memory.
3. Build a clean modern layout with:
   - Hero section with strong visual hierarchy and a real background/feature image.
   - Feature cards grid (avoid plain HTML tables for visual features).
   - Clear CTA section and responsive mobile breakpoints.
4. Put \`referrerpolicy="no-referrer"\` on every external \`<img>\` tag and add crisp alt text.
5. Re-read the generated HTML file to verify every \`<img src="...">\` matches an exact URL returned by tools.`
  },
  {
    slug: 'node-tdd-engineer',
    name: 'تطوير Node.js وTypeScript بمنهجية TDD',
    description: 'Implement clean modular Node.js/TypeScript features with focused tests and verified exit codes.',
    tags: ['coding', 'tdd', 'node'],
    body: `# Node.js / TypeScript TDD Engineer

## Workflow
1. Inspect existing files and conventions using \`fs_list\`, \`fs_search\`, and \`fs_read\`.
2. Write or update minimal, clean modules following the project's exact style and types.
3. Add or update unit tests covering happy path, edge cases, and failure handling.
4. Run typecheck and tests via \`shell_exec\`. If anything fails, read the exact failure output before editing.
5. Never claim success until typecheck and tests exit with code 0.`
  },
  {
    slug: 'code-security-audit',
    name: 'مراجعة الكود والأمان',
    description: 'Audit codebases for bugs, injection risks, secret leaks, path traversal, and missing error handling with file/line evidence.',
    tags: ['security', 'review', 'audit'],
    body: `# Code & Security Audit

## Checklist
1. Scan for hardcoded secrets, tokens, or unmasked credentials in logs/responses.
2. Check filesystem operations for path traversal (\`resolveSafePath\`), unsafe symlinks, and missing validation.
3. Inspect shell execution, HTTP fetches (SSRF), CORS, auth checks, and JSON parsing.
4. Look for silent catch blocks, race conditions, resource leaks, and unhandled promise rejections.
5. Report findings grouped by severity (Critical / High / Medium / Low) with exact file paths, lines, impact, and minimal fixes.`
  },
  {
    slug: 'web-research-brief',
    name: 'باحث ويب موثّق',
    description: 'Research topics using web_search and web_fetch, verify primary sources, and return structured comparisons with real links.',
    tags: ['research', 'web'],
    body: `# Web Research Brief

## Workflow
1. Run targeted \`web_search\` queries (try both Arabic/English terms when helpful).
2. Fetch 2–4 authoritative sources with \`web_fetch\` to verify facts, versions, and dates.
3. Cross-check claims across sources and explicitly flag anything uncertain or outdated.
4. Output a crisp executive summary, comparison table when comparing options, and clickable source links.`
  },
  {
    slug: 'workspace-ops',
    name: 'إدارة Google Workspace',
    description: 'Organize and act on Gmail, Drive, Calendar, Docs, and Sheets cleanly using the Google Workspace connector.',
    tags: ['google', 'gmail', 'calendar', 'drive'],
    body: `# Google Workspace Ops

## Workflow
1. Read/search first (\`search_gmail_messages\`, \`search_drive_files\`, \`list_calendars\`, \`get_events\`, \`get_doc_content\`, \`read_sheet_values\`).
2. Summarize findings clearly before performing any external write or send action.
3. Before sending emails or modifying calendar events/docs/sheets, verify recipients, dates, time zones, and exact content.
4. Rely on the default configured Google account unless the user explicitly asks for another email.`
  },
  {
    slug: 'github-workflow',
    name: 'إدارة GitHub والـ PRs',
    description: 'Search repositories, inspect files/commits, triage Issues, and prepare clean Pull Requests using the GitHub connector.',
    tags: ['github', 'git', 'pr'],
    body: `# GitHub Workflow

## Workflow
1. Gather context first using read-only tools (\`search_repositories\`, \`list_issues\`, \`get_issue\`, \`list_pull_requests\`, \`get_file_contents\`, \`list_commits\`).
2. Keep Issue and PR descriptions structured: Context, Changes/Findings, Verification, Next Steps.
3. Verify branch names, target repository owner/name, and file paths before any create/update action.
4. Never push secrets, tokens, or unrelated files.`
  },
  {
    slug: 'ui-app-designer',
    name: 'تصميم واجهات البرامج والويب',
    description: 'Design cohesive desktop, mobile, and web application interfaces with design tokens, RTL/LTR polish, generated assets, and live visual review.',
    tags: ['ui', 'ux', 'design', 'app'],
    body: `# UI & App Designer

## Workflow
1. Define a concise design system first: color palette (primary, accent, surface, border, contrast), typography scale, spacing rhythm, and dark/light tokens.
2. Structure clear layout zones (navigation, primary workspace, contextual actions) with balanced whitespace and responsive breakpoints.
3. Support full RTL for Arabic UIs (\`dir="rtl"\`) while keeping code, URLs, and numbers cleanly LTR (\`dir="ltr"\`).
4. Use \`media_generate_image\` for original illustrations/icons or \`web_image_search\` for real photos (with \`referrerpolicy="no-referrer"\`).
5. When building interactive web UIs, verify rendering and layout visually using the Browser/Playwright connector if enabled.`
  },
  {
    slug: 'browser-control',
    name: 'التحكم الآمن بالمتصفح (Playwright)',
    description: 'Drive web pages safely with Playwright navigation, snapshot, click, type, and screenshots without unsafe eval.',
    tags: ['browser', 'playwright', 'web'],
    body: `# Safe Browser Control

## Workflow
1. Always start with \`browser_navigate\` and \`browser_snapshot\` to inspect accessible controls.
2. Prefer semantic element references from the snapshot for \`browser_click\`, \`browser_type\`, and \`browser_select_option\`.
3. Capture verification screenshots with \`browser_take_screenshot\`.
4. Never attempt \`browser_evaluate\` or \`browser_run_code_unsafe\`, and never type passwords, OTPs, or payment details.`
  },
  {
    slug: 'desktop-control',
    name: 'التحكم الحذر بسطح المكتب (Windows)',
    description: 'Inspect visible Windows apps via UI Automation and execute guarded click/type actions with strict safety blocks.',
    tags: ['desktop', 'windows', 'automation'],
    body: `# Guarded Desktop Control

## Workflow
1. Use \`desktop_list_windows\` and \`desktop_snapshot\` (read-only) first to locate the exact control name or AutomationId.
2. Request \`app_open\` only for allowlisted apps (notepad, calc, explorer, edge, chrome, code, paint).
3. Never target Alto Clean, PowerShell, cmd, password managers, Registry Editor, or Windows Security windows.
4. Never type into password, OTP, PIN, or card fields. Stay well under the 25-action step cap.`
  },
  {
    slug: 'mind-map-mermaid',
    name: 'خرائط ذهنية ومخططات Mermaid',
    description: 'Create clean architectural flowcharts, sequence diagrams, state machines, and mind maps using valid Mermaid syntax.',
    tags: ['diagram', 'mermaid', 'planning'],
    body: `# Mind Maps & Mermaid Diagrams

## Workflow
1. Choose the clearest diagram type: \`flowchart TD/LR\`, \`sequenceDiagram\`, \`stateDiagram-v2\`, or \`mindmap\`.
2. Quote labels containing parentheses, slashes, brackets, or Arabic punctuation to avoid syntax errors.
3. Keep node count crisp (6–18 nodes) and group complex flows into subgraphs.
4. Pair every diagram with a short 2–3 bullet summary of the key decisions or bottlenecks.`
  }
]

const PROJECT_SKILL_DIRS = [
  { rel: path.join('.alto', 'skills'), label: 'مشروع (.alto/skills)' },
  { rel: path.join('.claude', 'skills'), label: 'مشروع (.claude/skills)' },
  { rel: path.join('.agents', 'skills'), label: 'مشروع (.agents/skills)' }
]

const MAX_IMPORT_BYTES = 2 * 1024 * 1024
const MAX_BATCH_IMPORT = 30
const MAX_PROMPT_INDEX_SKILLS = 16
const MAX_EXPLICIT_BODY_CHARS = 12_000
const MAX_TOOL_OUTPUT_CHARS = 16_000
const EXTERNAL_CACHE_TTL_MS = 60_000

export function sanitizeSkillSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  if (cleaned.length >= 2) return cleaned
  const hash = createHash('sha256').update(raw.trim().toLowerCase()).digest('hex').slice(0, 8)
  return `skill-${hash}`
}

function stripOuterQuotes(value: string): string {
  const v = value.trim()
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1).trim()
  }
  return v
}

function parseTagsValue(raw: string): string[] {
  const inner = raw.trim().replace(/^\[/, '').replace(/\]$/, '')
  return inner
    .split(',')
    .map((t) => stripOuterQuotes(t).trim())
    .filter(Boolean)
    .slice(0, 12)
}

export function parseSkillMarkdown(
  raw: string,
  fallbackSlug: string
): { name: string; description: string; body: string; tags?: string[] } {
  const normalized = raw.replace(/\r\n/g, '\n')
  let name = ''
  let description = ''
  let tags: string[] | undefined
  let body = normalized.trim()

  const fmMatch = normalized.match(/^---\s*\n([\s\S]*?)\n---\s*(?:\n([\s\S]*))?$/)
  if (fmMatch) {
    const fmLines = fmMatch[1].split('\n')
    body = (fmMatch[2] ?? '').trim()
    for (const line of fmLines) {
      const colon = line.indexOf(':')
      if (colon <= 0) continue
      const key = line.slice(0, colon).trim().toLowerCase()
      const val = line.slice(colon + 1).trim()
      if (!val) continue
      if (key === 'name') name = stripOuterQuotes(val)
      else if (key === 'description') description = stripOuterQuotes(val)
      else if (key === 'tags') tags = parseTagsValue(val)
    }
  }

  if (!name) name = fallbackSlug
  if (!description) {
    const firstText = body
      .split('\n')
      .map((ln) => ln.trim())
      .find((ln) => ln && !ln.startsWith('#') && !ln.startsWith('```') && !ln.startsWith('---'))
    description = (firstText ?? name).replace(/\s+/g, ' ').slice(0, 160)
  }

  return {
    name,
    description,
    body,
    ...(tags && tags.length > 0 ? { tags } : {})
  }
}

export interface GeneratedSkillDraft {
  slug: string
  name: string
  description: string
  body: string
}

function escapeRawNewlinesInJsonStrings(raw: string): string {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (inString) {
      if (escaped) {
        out += ch
        escaped = false
      } else if (ch === '\\') {
        out += ch
        escaped = true
      } else if (ch === '"') {
        out += ch
        inString = false
      } else if (ch === '\n') {
        out += '\\n'
      } else if (ch === '\r') {
        // skip raw CR inside JSON string
      } else if (ch === '\t') {
        out += '\\t'
      } else {
        out += ch
      }
      continue
    }
    if (ch === '"') inString = true
    out += ch
  }
  return out
}

/**
 * Robustly extracts a skill draft from LLM output that may be strict JSON,
 * prose-wrapped JSON, JSON with raw newlines/trailing commas, or raw SKILL.md.
 */
export function parseGeneratedSkillDraft(
  rawText: string,
  fallbackIdea: string
): GeneratedSkillDraft | null {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json|markdown|md|yaml)?\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .trim()
  if (!cleaned) return null

  const toDraft = (obj: { slug?: unknown; name?: unknown; description?: unknown; body?: unknown }): GeneratedSkillDraft | null => {
    const body = typeof obj.body === 'string' ? obj.body.trim() : ''
    if (!body) return null
    const slugSrc = typeof obj.slug === 'string' && obj.slug.trim() ? obj.slug : fallbackIdea
    const nameSrc = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : fallbackIdea.trim()
    const descSrc =
      typeof obj.description === 'string' && obj.description.trim()
        ? obj.description.trim()
        : fallbackIdea.trim()
    return {
      slug: sanitizeSkillSlug(slugSrc),
      name: nameSrc.slice(0, 80),
      description: descSrc.slice(0, 200),
      body
    }
  }

  const tryJson = (candidate: string): GeneratedSkillDraft | null => {
    try {
      const parsed = JSON.parse(candidate) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return toDraft(parsed as Record<string, unknown>)
      }
    } catch {
      // continue to fallback
    }
    return null
  }

  // Pass 1: direct JSON parse
  const p1 = tryJson(cleaned)
  if (p1) return p1

  // Pass 2: outermost JSON object (with prose stripped, raw newlines escaped, trailing commas removed)
  const firstBrace = cleaned.indexOf('{')
  const lastBrace = cleaned.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const slice = cleaned.slice(firstBrace, lastBrace + 1)
    const p2 = tryJson(slice)
    if (p2) return p2

    const repaired = escapeRawNewlinesInJsonStrings(slice).replace(/,\s*([}\]])/g, '$1')
    const p2r = tryJson(repaired)
    if (p2r) return p2r
  }

  // Pass 3: fallback to raw SKILL.md (frontmatter or Markdown instructions)
  if (cleaned.startsWith('---') || cleaned.length >= 20) {
    const parsedMd = parseSkillMarkdown(cleaned, sanitizeSkillSlug(fallbackIdea))
    const body = parsedMd.body.trim()
    if (body) {
      return {
        slug: sanitizeSkillSlug(parsedMd.name || fallbackIdea),
        name: parsedMd.name.slice(0, 80),
        description: parsedMd.description.slice(0, 200),
        body
      }
    }
  }

  return null
}

export interface ParsedGitHubSkillUrl {
  kind: 'repo' | 'tree' | 'blob' | 'raw'
  owner: string
  repo: string
  branch?: string
  subpath: string
}

/**
 * Safely parses GitHub repository/folder/SKILL.md URLs (strictly HTTPS on github.com or raw.githubusercontent.com).
 */
export function parseGitHubSkillUrl(rawUrl: string): ParsedGitHubSkillUrl {
  let u: URL
  try {
    u = new URL(rawUrl.trim())
  } catch {
    throw new Error('رابط GitHub غير صالح.')
  }
  if (u.protocol !== 'https:') {
    throw new Error('يُسمح فقط بروابط HTTPS من GitHub.')
  }
  const host = u.hostname.toLowerCase()
  const parts = u.pathname
    .split('/')
    .map((p) => decodeURIComponent(p))
    .filter(Boolean)

  if (host === 'raw.githubusercontent.com') {
    if (parts.length < 4) throw new Error('رابط raw.githubusercontent.com غير مكتمل.')
    const [owner, repo, branch, ...rest] = parts
    return { kind: 'raw', owner, repo, branch, subpath: rest.join('/') }
  }

  if (host !== 'github.com' && host !== 'www.github.com') {
    throw new Error('الرابط يجب أن يكون من موقع github.com فقط.')
  }
  if (parts.length < 2) {
    throw new Error('أدخل رابط مستودع GitHub كامل مثل https://github.com/owner/repo.')
  }
  const owner = parts[0]
  const repo = parts[1].replace(/\.git$/i, '')
  if (!owner || !repo || parts.includes('..')) {
    throw new Error('رابط المستودع غير صالح.')
  }
  if (parts.length >= 4 && parts[2] === 'tree') {
    return {
      kind: 'tree',
      owner,
      repo,
      branch: parts[3],
      subpath: parts.slice(4).join('/').replace(/^\/+|\/+$/g, '')
    }
  }
  if (parts.length >= 4 && parts[2] === 'blob') {
    return {
      kind: 'blob',
      owner,
      repo,
      branch: parts[3],
      subpath: parts.slice(4).join('/').replace(/^\/+|\/+$/g, '')
    }
  }
  return { kind: 'repo', owner, repo, subpath: '' }
}

export function formatSkillMarkdown(input: {
  name: string
  description: string
  body: string
  tags?: string[]
}): string {
  const safeName = input.name.replace(/[\r\n]+/g, ' ').trim()
  const safeDesc = input.description.replace(/[\r\n]+/g, ' ').trim()
  const fm = [
    '---',
    `name: ${JSON.stringify(safeName)}`,
    `description: ${JSON.stringify(safeDesc)}`
  ]
  if (input.tags && input.tags.length > 0) {
    fm.push(`tags: [${input.tags.map((t) => t.trim()).filter(Boolean).join(', ')}]`)
  }
  fm.push('---', '')
  return `${fm.join('\n')}\n${input.body.trim()}\n`
}

function writeAtomicFile(filePath: string, content: string): void {
  writeAtomicText(filePath, content)
}

function listRefFiles(skillDir: string, maxFiles: number = 20): string[] {
  const refsDir = path.join(skillDir, 'references')
  if (!fs.existsSync(refsDir)) return []
  try {
    const stat = fs.lstatSync(refsDir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return []
    const out: string[] = []
    const walk = (dir: string, relBase: string): void => {
      if (out.length >= maxFiles) return
      const entries = fs.readdirSync(dir, { withFileTypes: true })
      for (const entry of entries) {
        if (out.length >= maxFiles) break
        if (entry.isSymbolicLink() || entry.name === '.git' || entry.name === 'node_modules') continue
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full, rel)
        else if (entry.isFile()) out.push(rel)
      }
    }
    walk(refsDir, '')
    return out
  } catch {
    return []
  }
}

function copyReferencesSafely(srcSkillDir: string, dstSkillDir: string): void {
  const srcRefs = path.join(srcSkillDir, 'references')
  if (!fs.existsSync(srcRefs)) return
  let copiedBytes = 0
  const walk = (srcDir: string, dstDir: string): void => {
    const entries = fs.readdirSync(srcDir, { withFileTypes: true })
    for (const entry of entries) {
      if (copiedBytes >= MAX_IMPORT_BYTES) return
      if (entry.isSymbolicLink() || entry.name === '.git' || entry.name === 'node_modules') continue
      const sPath = path.join(srcDir, entry.name)
      const dPath = path.join(dstDir, entry.name)
      if (entry.isDirectory()) {
        fs.mkdirSync(dPath, { recursive: true })
        walk(sPath, dPath)
      } else if (entry.isFile()) {
        const size = fs.statSync(sPath).size
        if (copiedBytes + size > MAX_IMPORT_BYTES) continue
        fs.mkdirSync(dstDir, { recursive: true })
        fs.copyFileSync(sPath, dPath)
        copiedBytes += size
      }
    }
  }
  try {
    if (fs.lstatSync(srcRefs).isDirectory() && !fs.lstatSync(srcRefs).isSymbolicLink()) {
      walk(srcRefs, path.join(dstSkillDir, 'references'))
    }
  } catch {
    /* ignore unreadable references */
  }
}

function readSkillFile(filePath: string, slug: string): { parsed: ReturnType<typeof parseSkillMarkdown>; raw: string } | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8')
    return { parsed: parseSkillMarkdown(raw, slug), raw }
  } catch {
    return null
  }
}

export class SkillStore {
  readonly skillsRoot: string
  private readonly statePath: string
  private state: SkillsStateFile = { enabledIds: [], disabledProjectIds: [] }
  private externalCache: { at: number; items: Array<Omit<ExternalSkillEntry, 'alreadyImported'>> } | null = null

  constructor(skillsRoot: string, statePath: string) {
    this.skillsRoot = skillsRoot
    this.statePath = statePath
    this.loadState()
  }

  private loadState(): void {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8')) as Partial<SkillsStateFile>
      this.state = {
        enabledIds: Array.isArray(parsed.enabledIds)
          ? parsed.enabledIds.filter((x): x is string => typeof x === 'string')
          : [],
        disabledProjectIds: Array.isArray(parsed.disabledProjectIds)
          ? parsed.disabledProjectIds.filter((x): x is string => typeof x === 'string')
          : []
      }
    } catch {
      if (fs.existsSync(this.statePath)) {
        quarantineCorruptFile(this.statePath)
      }
      this.state = { enabledIds: [], disabledProjectIds: [] }
    }
  }

  private saveState(): void {
    writeAtomicFile(this.statePath, JSON.stringify(this.state, null, 2))
  }

  private scanDirSkills(
    baseDir: string,
    scope: 'user' | 'project',
    sourceLabel: string
  ): SkillSummary[] {
    if (!fs.existsSync(baseDir)) return []
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(baseDir, { withFileTypes: true })
    } catch {
      return []
    }
    const enabledSet = new Set(this.state.enabledIds)
    const disabledProjSet = new Set(this.state.disabledProjectIds)
    const out: SkillSummary[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue
      const slug = sanitizeSkillSlug(entry.name)
      const skillDir = path.join(baseDir, entry.name)
      const filePath = path.join(skillDir, 'SKILL.md')
      if (!fs.existsSync(filePath)) continue
      const loaded = readSkillFile(filePath, slug)
      if (!loaded) continue
      const id = `${scope}:${slug}`
      const refs = listRefFiles(skillDir, 1)
      out.push({
        id,
        slug,
        name: loaded.parsed.name,
        description: loaded.parsed.description,
        scope,
        sourceLabel,
        enabled: scope === 'project' ? !disabledProjSet.has(id) : enabledSet.has(id),
        filePath,
        hasReferences: refs.length > 0,
        ...(loaded.parsed.tags ? { tags: loaded.parsed.tags } : {})
      })
    }
    return out.sort((a, b) => a.slug.localeCompare(b.slug))
  }

  listForContext(cwd?: string): SkillSummary[] {
    const bySlug = new Map<string, SkillSummary>()
    const enabledSet = new Set(this.state.enabledIds)

    // 1. Project skills (highest priority, strictly isolated to cwd)
    if (cwd?.trim()) {
      for (const spec of PROJECT_SKILL_DIRS) {
        const dir = path.join(cwd.trim(), spec.rel)
        for (const item of this.scanDirSkills(dir, 'project', spec.label)) {
          if (!bySlug.has(item.slug)) bySlug.set(item.slug, item)
        }
      }
    }

    // 2. User skills
    for (const item of this.scanDirSkills(this.skillsRoot, 'user', 'مكتبتك الخاصة')) {
      if (!bySlug.has(item.slug)) bySlug.set(item.slug, item)
    }

    // 3. Built-in starter skills
    for (const b of STARTER_SKILLS) {
      if (bySlug.has(b.slug)) continue
      const id = `builtin:${b.slug}`
      bySlug.set(b.slug, {
        id,
        slug: b.slug,
        name: b.name,
        description: b.description,
        scope: 'builtin',
        sourceLabel: 'باقة البداية',
        enabled: enabledSet.has(id),
        hasReferences: false,
        tags: b.tags
      })
    }

    const order: Record<SkillScope, number> = { project: 0, user: 1, builtin: 2 }
    return [...bySlug.values()].sort((a, b) => order[a.scope] - order[b.scope] || a.slug.localeCompare(b.slug))
  }

  getSkill(idOrSlug: string, cwd?: string): SkillDetail | null {
    const key = idOrSlug.trim()
    if (!key) return null
    const all = this.listForContext(cwd)
    const found =
      all.find((s) => s.id === key) ??
      all.find((s) => s.slug.toLowerCase() === key.toLowerCase())
    if (!found) return null

    if (found.scope === 'builtin') {
      const def = STARTER_SKILLS.find((b) => b.slug === found.slug)
      if (!def) return null
      return {
        ...found,
        body: def.body,
        rawMarkdown: formatSkillMarkdown({
          name: def.name,
          description: def.description,
          body: def.body,
          tags: def.tags
        }),
        referenceFiles: []
      }
    }

    if (!found.filePath) return null
    const loaded = readSkillFile(found.filePath, found.slug)
    if (!loaded) return null
    return {
      ...found,
      body: loaded.parsed.body,
      rawMarkdown: loaded.raw,
      referenceFiles: listRefFiles(path.dirname(found.filePath))
    }
  }

  readSkillReference(idOrSlug: string, relFile: string, cwd?: string): string | null {
    const detail = this.getSkill(idOrSlug, cwd)
    if (!detail?.filePath) return null
    const refsDir = path.join(path.dirname(detail.filePath), 'references')
    if (!fs.existsSync(refsDir)) return null
    const safeTarget = resolveSafePath(relFile, refsDir)
    if (!fs.existsSync(safeTarget)) return null
    try {
      return fs.readFileSync(safeTarget, 'utf8')
    } catch {
      return null
    }
  }

  setEnabled(id: string, enabled: boolean, cwd?: string): SkillSummary[] {
    const trimmed = id.trim()
    if (!trimmed) return this.listForContext(cwd)
    if (trimmed.startsWith('project:')) {
      const next = new Set(this.state.disabledProjectIds)
      if (enabled) next.delete(trimmed)
      else next.add(trimmed)
      this.state.disabledProjectIds = [...next]
    } else {
      const next = new Set(this.state.enabledIds)
      if (enabled) next.add(trimmed)
      else next.delete(trimmed)
      this.state.enabledIds = [...next]
    }
    this.saveState()
    return this.listForContext(cwd)
  }

  saveUserSkill(input: SaveUserSkillInput): SkillDetail {
    let name = (input.name ?? '').trim()
    let description = (input.description ?? '').trim()
    let body = (input.body ?? '').trim()
    let tags = Array.isArray(input.tags) ? input.tags.map((t) => String(t).trim()).filter(Boolean) : undefined
    let rawMarkdown = typeof input.rawMarkdown === 'string' && input.rawMarkdown.trim() ? input.rawMarkdown : ''

    if (rawMarkdown) {
      const fallback = sanitizeSkillSlug(input.slug || name || 'custom-skill')
      const parsed = parseSkillMarkdown(rawMarkdown, fallback)
      name = name || parsed.name
      description = description || parsed.description
      body = parsed.body
      if (!tags?.length && parsed.tags?.length) tags = parsed.tags
    }

    if (!name) throw new Error('اسم السكيل مطلوب.')
    if (!body) throw new Error('تعليمات السكيل (Markdown body) مطلوبة.')
    const slug = sanitizeSkillSlug(input.slug || name)
    if (!description) description = name

    if (!rawMarkdown) {
      rawMarkdown = formatSkillMarkdown({ name, description, body, tags })
    }

    const dir = path.join(this.skillsRoot, slug)
    const filePath = path.join(dir, 'SKILL.md')
    writeAtomicFile(filePath, rawMarkdown)

    if (input.enable !== false) {
      const id = `user:${slug}`
      if (!this.state.enabledIds.includes(id)) {
        this.state.enabledIds = [...this.state.enabledIds, id]
        this.saveState()
      }
    }

    const detail = this.getSkill(`user:${slug}`)
    if (!detail) throw new Error('تعذّر قراءة السكيل بعد الحفظ.')
    return detail
  }

  deleteUserSkill(slug: string): boolean {
    const safeSlug = sanitizeSkillSlug(slug)
    const rootResolved = path.resolve(this.skillsRoot)
    const targetDir = path.resolve(this.skillsRoot, safeSlug)
    if (!targetDir.startsWith(`${rootResolved}${path.sep}`)) return false
    if (!fs.existsSync(targetDir)) return false
    fs.rmSync(targetDir, { recursive: true, force: true })
    const id = `user:${safeSlug}`
    if (this.state.enabledIds.includes(id)) {
      this.state.enabledIds = this.state.enabledIds.filter((x) => x !== id)
      this.saveState()
    }
    return true
  }

  scanExternalSkills(opts: {
    query?: string
    limit?: number
    roots?: Array<{ source: 'claude' | 'gemini' | 'agents'; dir: string }>
  } = {}): { total: number; items: ExternalSkillEntry[] } {
    const useDefault = !opts.roots
    const now = Date.now()
    let rawItems: Array<Omit<ExternalSkillEntry, 'alreadyImported'>>

    if (useDefault && this.externalCache && now - this.externalCache.at < EXTERNAL_CACHE_TTL_MS) {
      rawItems = this.externalCache.items
    } else {
      const home = os.homedir()
      const roots = opts.roots ?? [
        { source: 'claude' as const, dir: path.join(home, '.claude', 'skills') },
        { source: 'gemini' as const, dir: path.join(home, '.gemini', 'skills') },
        { source: 'agents' as const, dir: path.join(home, '.agents', 'skills') }
      ]
      rawItems = []
      const seenSlugs = new Set<string>()
      for (const root of roots) {
        if (!fs.existsSync(root.dir)) continue
        let entries: fs.Dirent[]
        try {
          entries = fs.readdirSync(root.dir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue
          const slug = sanitizeSkillSlug(entry.name)
          if (seenSlugs.has(slug)) continue
          const skillDir = path.join(root.dir, entry.name)
          const filePath = path.join(skillDir, 'SKILL.md')
          if (!fs.existsSync(filePath)) continue
          const loaded = readSkillFile(filePath, slug)
          if (!loaded) continue
          seenSlugs.add(slug)
          rawItems.push({
            slug,
            name: loaded.parsed.name,
            description: loaded.parsed.description,
            source: root.source,
            sourcePath: skillDir
          })
        }
      }
      rawItems.sort((a, b) => a.slug.localeCompare(b.slug))
      if (useDefault) this.externalCache = { at: now, items: rawItems }
    }

    const q = (opts.query ?? '').trim().toLowerCase()
    const filtered = q
      ? rawItems.filter(
          (item) =>
            item.slug.toLowerCase().includes(q) ||
            item.name.toLowerCase().includes(q) ||
            item.description.toLowerCase().includes(q)
        )
      : rawItems

    const limit = Math.max(1, Math.min(opts.limit ?? 40, 100))
    const items: ExternalSkillEntry[] = filtered.slice(0, limit).map((item) => ({
      ...item,
      alreadyImported: fs.existsSync(path.join(this.skillsRoot, item.slug, 'SKILL.md'))
    }))
    return { total: rawItems.length, items }
  }

  importFromFolder(
    sourcePath: string,
    opts: { enable?: boolean } = {}
  ): { imported: SkillSummary[]; skipped: number } {
    const resolved = path.resolve(sourcePath.trim())
    if (!fs.existsSync(resolved)) {
      throw new Error('المسار غير موجود.')
    }
    const stat = fs.statSync(resolved)
    const imported: SkillSummary[] = []
    let skipped = 0
    const shouldEnable = opts.enable !== false

    const importSingleDir = (skillDir: string): void => {
      const mdPath = path.join(skillDir, 'SKILL.md')
      if (!fs.existsSync(mdPath)) {
        skipped += 1
        return
      }
      const slug = sanitizeSkillSlug(path.basename(skillDir))
      const raw = fs.readFileSync(mdPath, 'utf8')
      const saved = this.saveUserSkill({ slug, rawMarkdown: raw, enable: shouldEnable })
      copyReferencesSafely(skillDir, path.join(this.skillsRoot, saved.slug))
      const refreshed = this.getSkill(`user:${saved.slug}`)
      if (refreshed) imported.push(refreshed)
    }

    if (stat.isFile()) {
      if (!/\.md$/i.test(resolved)) throw new Error('يرجى اختيار مجلد سكيل أو ملف SKILL.md.')
      const raw = fs.readFileSync(resolved, 'utf8')
      const baseSlug = path.basename(resolved, path.extname(resolved))
      const slug = baseSlug.toLowerCase() === 'skill' ? path.basename(path.dirname(resolved)) : baseSlug
      const saved = this.saveUserSkill({ slug, rawMarkdown: raw, enable: shouldEnable })
      return { imported: [saved], skipped: 0 }
    }

    if (fs.existsSync(path.join(resolved, 'SKILL.md'))) {
      importSingleDir(resolved)
      return { imported, skipped }
    }

    const entries = fs.readdirSync(resolved, { withFileTypes: true })
    for (const entry of entries) {
      if (imported.length >= MAX_BATCH_IMPORT) {
        skipped += 1
        continue
      }
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue
      const subDir = path.join(resolved, entry.name)
      if (fs.existsSync(path.join(subDir, 'SKILL.md'))) {
        try {
          importSingleDir(subDir)
        } catch {
          skipped += 1
        }
      }
    }

    return { imported, skipped }
  }

  async importFromGitHub(
    rawUrl: string,
    opts: { enable?: boolean; fetchImpl?: typeof fetch } = {}
  ): Promise<{ imported: SkillSummary[]; skipped: number; repo: string; branch: string; reviewRequired: boolean }> {
    const parsed = parseGitHubSkillUrl(rawUrl)
    const doFetch = opts.fetchImpl ?? fetch
    // Default GitHub imports to disabled until the user reviews them (#39)
    const enable = opts.enable === true
    const repoLabel = `${parsed.owner}/${parsed.repo}`
    const ghHeaders: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'user-agent': `AltoClean/${APP_VERSION}`
    }
    const rawHeaders: Record<string, string> = {
      accept: 'text/plain',
      'user-agent': `AltoClean/${APP_VERSION}`
    }

    const fetchText = async (url: string): Promise<string> => {
      const res = await doFetch(url, { headers: rawHeaders, signal: AbortSignal.timeout(20_000) })
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`)
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length > MAX_IMPORT_BYTES) throw new Error('File exceeds 2 MB import limit.')
      return buf.toString('utf8')
    }

    const imported: SkillSummary[] = []
    let skipped = 0

    // Direct single file (raw or blob)
    if (parsed.kind === 'raw' || parsed.kind === 'blob') {
      const branch = parsed.branch ?? 'main'
      const rawFileUrl = `https://raw.githubusercontent.com/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/${encodeURIComponent(branch)}/${parsed.subpath.split('/').map(encodeURIComponent).join('/')}`
      const content = await fetchText(rawFileUrl)
      const parentName = path.posix.basename(path.posix.dirname(parsed.subpath))
      const fallbackSlug = sanitizeSkillSlug(
        parentName && parentName !== '.' ? parentName : path.posix.basename(parsed.subpath, '.md')
      )
      const saved = this.saveUserSkill({
        slug: fallbackSlug,
        rawMarkdown: content,
        enable
      })
      imported.push(saved)
      return { imported, skipped, repo: repoLabel, branch, reviewRequired: !enable }
    }

    // Repo or subfolder: discover SKILL.md files via GitHub Trees API
    let branch = parsed.branch
    if (!branch) {
      const metaRes = await doFetch(
        `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
        { headers: ghHeaders, signal: AbortSignal.timeout(15_000) }
      )
      if (!metaRes.ok) {
        throw new Error(`تعذّر قراءة مستودع GitHub "${repoLabel}" (HTTP ${metaRes.status}).`)
      }
      const meta = (await metaRes.json()) as { default_branch?: string }
      branch = meta.default_branch?.trim() || 'main'
    }

    const treeRes = await doFetch(
      `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
      { headers: ghHeaders, signal: AbortSignal.timeout(20_000) }
    )
    if (!treeRes.ok) {
      throw new Error(`تعذّر جلب ملفات المستودع "${repoLabel}" (${branch}, HTTP ${treeRes.status}).`)
    }
    const treeJson = (await treeRes.json()) as {
      tree?: Array<{ path?: string; type?: string; size?: number }>
    }
    const blobs = (Array.isArray(treeJson.tree) ? treeJson.tree : []).filter(
      (n): n is { path: string; type: string; size?: number } =>
        Boolean(n && typeof n.path === 'string' && n.type === 'blob')
    )
    const prefix = parsed.subpath ? `${parsed.subpath}/` : ''
    const skillPaths = blobs
      .map((b) => b.path)
      .filter((p) => {
        if (prefix && !p.startsWith(prefix)) return false
        return path.posix.basename(p).toLowerCase() === 'skill.md'
      })

    if (skillPaths.length === 0) {
      throw new Error(`لم يتم العثور على أي ملف SKILL.md داخل "${repoLabel}${prefix ? `/${parsed.subpath}` : ''}".`)
    }

    for (const skillFilePath of skillPaths) {
      if (imported.length >= MAX_BATCH_IMPORT) {
        skipped += 1
        continue
      }
      try {
        const encPath = skillFilePath.split('/').map(encodeURIComponent).join('/')
        const rawUrlSkill = `https://raw.githubusercontent.com/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/${encodeURIComponent(branch)}/${encPath}`
        const content = await fetchText(rawUrlSkill)
        const dirPosix = path.posix.dirname(skillFilePath)
        const folderName = dirPosix === '.' ? parsed.repo : path.posix.basename(dirPosix)
        const parsedMd = parseSkillMarkdown(content, sanitizeSkillSlug(folderName))
        const slug = sanitizeSkillSlug(folderName || parsedMd.name)
        const saved = this.saveUserSkill({
          slug,
          rawMarkdown: content,
          enable
        })

        // Copy sibling references/* files when present (bounded to 12 files, 2 MB total)
        const refsPrefix = dirPosix === '.' ? 'references/' : `${dirPosix}/references/`
        const refBlobs = blobs
          .filter((b) => b.path.startsWith(refsPrefix) && !b.path.includes('..'))
          .slice(0, 12)
        if (refBlobs.length > 0) {
          const targetRefsDir = path.join(this.skillsRoot, slug, 'references')
          for (const rb of refBlobs) {
            if ((rb.size ?? 0) > MAX_IMPORT_BYTES) continue
            const relRef = rb.path.slice(refsPrefix.length)
            if (!relRef || relRef.startsWith('/')) continue
            try {
              const refEnc = rb.path.split('/').map(encodeURIComponent).join('/')
              const refText = await fetchText(
                `https://raw.githubusercontent.com/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/${encodeURIComponent(branch)}/${refEnc}`
              )
              const destRef = resolveSafePath(relRef, targetRefsDir)
              fs.mkdirSync(path.dirname(destRef), { recursive: true })
              fs.writeFileSync(destRef, refText, 'utf8')
            } catch {
              /* skip unreadable reference file */
            }
          }
        }
        imported.push(saved)
      } catch {
        skipped += 1
      }
    }

    return { imported, skipped, repo: repoLabel, branch, reviewRequired: !enable }
  }

  extractExplicitSkillSlugs(userText: string, cwd?: string): string[] {
    const trimmed = userText.trim()
    if (!trimmed.startsWith('/')) return []
    const match = trimmed.match(/^\/([a-zA-Z0-9_-]{1,64})(?:\s|$)/)
    if (!match?.[1]) return []
    const candidate = match[1].toLowerCase()
    const exists = this.listForContext(cwd).some((s) => s.slug.toLowerCase() === candidate)
    return exists ? [candidate] : []
  }

  buildPromptBlock(cwd?: string, explicitSlugs: string[] = []): string {
    const parts: string[] = []
    const explicitSet = new Set(explicitSlugs.map((s) => s.toLowerCase()))

    for (const slug of explicitSet) {
      const detail = this.getSkill(slug, cwd)
      if (!detail) continue
      const trimmedBody =
        detail.body.length > MAX_EXPLICIT_BODY_CHARS
          ? `${detail.body.slice(0, MAX_EXPLICIT_BODY_CHARS)}\n...(truncated)`
          : detail.body
      const refHint =
        detail.referenceFiles.length > 0
          ? `\nAvailable reference files (read via skill_read): ${detail.referenceFiles.join(', ')}`
          : ''
      parts.push(
        `[ACTIVE SKILL: ${detail.name} (${detail.slug}) — Already loaded in full; do NOT call fs_list/fs_read/skill_read to re-read SKILL.md]\n${trimmedBody}${refHint}`
      )
    }

    const enabled = this.listForContext(cwd).filter(
      (s) => s.enabled && !explicitSet.has(s.slug.toLowerCase())
    )
    if (enabled.length > 0) {
      const lines = enabled
        .slice(0, MAX_PROMPT_INDEX_SKILLS)
        .map((s) => `- \`${s.slug}\` (${s.scope}): ${s.description.slice(0, 140)}`)
      parts.push(
        `[AVAILABLE SKILLS — Progressive Disclosure]\nWhen a user request matches one of these enabled skills, call \`skill_read\` with its slug BEFORE answering or editing so you follow its exact workflow:\n${lines.join('\n')}`
      )
    }

    return parts.join('\n\n')
  }
}

export function registerSkillTools(registry: ToolRegistry, skills: SkillStore): void {
  registry.register({
    name: 'skill_read',
    description:
      'Read the full instructions (SKILL.md) of an enabled or project skill, or read a file inside its references/ folder.',
    category: 'core',
    timeoutMs: 10_000,
    parameters: {
      type: 'object',
      properties: {
        slug: {
          type: 'string',
          description: 'Skill slug (e.g., landing-page-craft, node-tdd-engineer).'
        },
        referenceFile: {
          type: 'string',
          description: 'Optional relative path inside the skill references/ directory.'
        }
      },
      required: ['slug']
    },
    execute: async (args, ctx) => {
      const slug = typeof args.slug === 'string' ? args.slug.trim() : ''
      if (!slug) throw new Error('slug is required')
      const refFile = typeof args.referenceFile === 'string' ? args.referenceFile.trim() : ''
      if (refFile) {
        const content = skills.readSkillReference(slug, refFile, ctx.cwd)
        if (content === null) throw new Error(`Reference file "${refFile}" not found in skill "${slug}".`)
        return content.slice(0, MAX_TOOL_OUTPUT_CHARS)
      }
      const detail = skills.getSkill(slug, ctx.cwd)
      if (!detail) throw new Error(`Skill "${slug}" not found.`)
      const refList =
        detail.referenceFiles.length > 0
          ? `\n\nReference files available via skill_read(slug="${detail.slug}", referenceFile=...):\n${detail.referenceFiles.map((f) => `- ${f}`).join('\n')}`
          : ''
      return `# Skill: ${detail.name} (${detail.slug})\n\n${detail.body}${refList}`.slice(0, MAX_TOOL_OUTPUT_CHARS)
    }
  })
}
