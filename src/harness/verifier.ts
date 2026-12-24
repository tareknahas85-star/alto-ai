import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import mammoth from 'mammoth'
import { PDFDocument } from 'pdf-lib'
import { isBlockedShellCommand, killProcessTree, resolveSafePath } from './builtin-tools'
import { buildChildEnv } from './child-env'
import type { NotebookStep, StepCheck } from './notebook'

export interface CheckResult {
  type: StepCheck['type']
  target?: string
  passed: boolean
  deferred?: boolean
  /** The owner refused to run it: nothing was tested, which is not the same as failing. */
  denied?: boolean
  exitCode?: number
  detail: string
}

export interface VerifyStepResult {
  passed: boolean
  requiresReview: boolean
  evidence: string
  results: CheckResult[]
}

const EXCEL_ERROR_TOKENS = ['#REF!', '#DIV/0!', '#VALUE!', '#NAME?', '#N/A']

function runShellCheck(
  command: string,
  cwd: string,
  timeoutMs: number = 60_000,
  signal?: AbortSignal
): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32'
    const child = isWin
      ? spawn('cmd.exe', ['/d', '/s', '/c', `"${command}"`], {
          cwd,
          env: buildChildEnv(),
          windowsHide: true,
          windowsVerbatimArguments: true,
          stdio: ['ignore', 'pipe', 'pipe']
        })
      : spawn('/bin/sh', ['-c', command], {
          cwd,
          env: buildChildEnv(),
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe']
        })

    const chunks: Buffer[] = []
    let bytes = 0
    const MAX_BYTES = 16_000
    let timedOut = false

    const push = (buf: Buffer): void => {
      if (bytes >= MAX_BYTES) return
      const slice = buf.subarray(0, MAX_BYTES - bytes)
      chunks.push(slice)
      bytes += slice.byteLength
    }

    child.stdout?.on('data', push)
    child.stderr?.on('data', push)

    // The shell is only a wrapper: killing it alone would leave the real command running
    // and holding the pipes, so the check would never return.
    const killTree = (): void => {
      if (child.pid) void killProcessTree(child.pid)
    }
    const timer = setTimeout(() => {
      timedOut = true
      killTree()
    }, timeoutMs)
    if (signal?.aborted) killTree()
    signal?.addEventListener('abort', killTree, { once: true })
    child.on('close', () => signal?.removeEventListener('abort', killTree))

    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ exitCode: -1, output: err.message })
    })

    child.on('close', (code) => {
      clearTimeout(timer)
      const out = Buffer.concat(chunks).toString('utf8').trim()
      if (timedOut) {
        resolve({ exitCode: -1, output: `${out}\n[TIMED OUT after ${timeoutMs}ms]`.trim() })
        return
      }
      resolve({ exitCode: code ?? -1, output: out })
    })
  })
}

/** Parses the file without running it. */
async function checkSyntax(fullPath: string, cwd: string): Promise<{ ok: boolean; detail: string }> {
  if (!fs.existsSync(fullPath)) return { ok: false, detail: 'File does not exist.' }
  if (fullPath.toLowerCase().endsWith('.json')) {
    try {
      JSON.parse(fs.readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, ''))
      return { ok: true, detail: 'Valid JSON.' }
    } catch (err) {
      return { ok: false, detail: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` }
    }
  }
  // `node --check <file>` lets a broken ES module through, so the source is piped in and
  // parsed both ways: it is fine if either module system accepts it.
  const source = fs.readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, '').replace(/^#!.*/, '')
  const parseAs = (inputType: 'module' | 'commonjs'): Promise<string> =>
    new Promise((resolve) => {
      const child = execFile(
        process.execPath,
        [`--input-type=${inputType}`, '--check'],
        // Inside the app execPath is Electron, which has to be told to behave as Node.
        { cwd, env: { ...buildChildEnv(), ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, timeout: 30_000 },
        (err, _out, stderr) => resolve(err ? stderr.trim() || err.message : '')
      )
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(source)
    })
  const ext = path.extname(fullPath).toLowerCase()
  const types: Array<'module' | 'commonjs'> = ext === '.mjs' ? ['module'] : ext === '.cjs' ? ['commonjs'] : ['module', 'commonjs']
  let firstError = ''
  for (const type of types) {
    const error = await parseAs(type)
    if (!error) return { ok: true, detail: 'Parses cleanly.' }
    firstError ||= error
  }
  return { ok: false, detail: `Syntax error: ${firstError.slice(0, 600)}` }
}

function sniffMediaMagic(ext: string, buf: Buffer): { ok: boolean; detail: string } {
  if (buf.length === 0) return { ok: false, detail: 'File is empty (0 bytes).' }
  switch (ext) {
    case '.png':
      return {
        ok: buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47,
        detail: 'PNG signature check'
      }
    case '.jpg':
    case '.jpeg':
      return {
        ok: buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff,
        detail: 'JPEG signature check'
      }
    case '.gif':
      return {
        ok: buf.length >= 4 && buf.subarray(0, 3).toString('ascii') === 'GIF',
        detail: 'GIF signature check'
      }
    case '.webp':
      return {
        ok:
          buf.length >= 12 &&
          buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
          buf.subarray(8, 12).toString('ascii') === 'WEBP',
        detail: 'WEBP signature check'
      }
    case '.wav':
      return {
        ok:
          buf.length >= 12 &&
          buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
          buf.subarray(8, 12).toString('ascii') === 'WAVE',
        detail: 'WAV signature check'
      }
    case '.mp3':
      return {
        ok:
          buf.length >= 3 &&
          (buf.subarray(0, 3).toString('ascii') === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)),
        detail: 'MP3 signature check'
      }
    case '.ogg':
      return {
        ok: buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS',
        detail: 'OGG signature check'
      }
    case '.mp4':
    case '.m4a':
    case '.mov':
      return {
        ok: buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp',
        detail: 'ISOBMFF/ftyp signature check'
      }
    case '.webm':
    case '.mkv':
      return {
        ok: buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3,
        detail: 'EBML/WebM signature check'
      }
    case '.pdf':
      return {
        ok: buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-',
        detail: 'PDF signature check'
      }
    default:
      return { ok: buf.length > 0, detail: `Non-empty media file (${buf.length} bytes)` }
  }
}

async function verifyDocumentFile(fullPath: string): Promise<{ ok: boolean; detail: string }> {
  if (!fs.existsSync(fullPath)) return { ok: false, detail: `Document not found: ${fullPath}` }
  const buf = fs.readFileSync(fullPath)
  if (buf.length === 0) return { ok: false, detail: 'Document is empty (0 bytes).' }
  const ext = path.extname(fullPath).toLowerCase()

  try {
    if (ext === '.pdf') {
      const doc = await PDFDocument.load(buf)
      const pages = doc.getPageCount()
      if (pages < 1) return { ok: false, detail: 'PDF has 0 pages.' }
      return { ok: true, detail: `Valid PDF (${pages} page(s), ${buf.length} bytes)` }
    }

    if (ext === '.docx') {
      const zip = await JSZip.loadAsync(buf)
      if (!zip.file('word/document.xml')) {
        return { ok: false, detail: 'DOCX is missing word/document.xml.' }
      }
      const res = await mammoth.extractRawText({ buffer: buf })
      const textLen = (res.value ?? '').trim().length
      return { ok: true, detail: `Valid DOCX (${textLen} chars, ${buf.length} bytes)` }
    }

    if (ext === '.xlsx') {
      const wb = new ExcelJS.Workbook()
      await wb.xlsx.load(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer)
      if (wb.worksheets.length === 0) {
        return { ok: false, detail: 'XLSX has 0 worksheets.' }
      }
      const errors: string[] = []
      for (const ws of wb.worksheets) {
        ws.eachRow((row, rowNumber) => {
          row.eachCell((cell, colNumber) => {
            const val = cell.value
            const str =
              typeof val === 'string'
                ? val
                : val && typeof val === 'object'
                  ? JSON.stringify(val)
                  : ''
            for (const tok of EXCEL_ERROR_TOKENS) {
              if (str.includes(tok)) {
                errors.push(`${ws.name}!R${rowNumber}C${colNumber}=${tok}`)
              }
            }
          })
        })
      }
      if (errors.length > 0) {
        return { ok: false, detail: `XLSX formula errors found: ${errors.slice(0, 10).join(', ')}` }
      }
      return { ok: true, detail: `Valid XLSX (${wb.worksheets.length} sheet(s), 0 formula errors)` }
    }

    if (ext === '.pptx') {
      const zip = await JSZip.loadAsync(buf)
      const slideFiles = Object.keys(zip.files).filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
      if (!zip.file('ppt/presentation.xml') || slideFiles.length === 0) {
        return { ok: false, detail: 'PPTX is missing presentation.xml or slides.' }
      }
      return { ok: true, detail: `Valid PPTX (${slideFiles.length} slide(s), ${buf.length} bytes)` }
    }

    return { ok: true, detail: `Document exists (${buf.length} bytes)` }
  } catch (err) {
    return { ok: false, detail: `Failed to parse ${ext}: ${err instanceof Error ? err.message : String(err)}` }
  }
}

function verifyWebHtml(fullPath: string, cwd: string): { ok: boolean; detail: string } {
  if (!fs.existsSync(fullPath)) return { ok: false, detail: `HTML file not found: ${fullPath}` }
  const html = fs.readFileSync(fullPath, 'utf8').trim()
  if (!html) return { ok: false, detail: 'HTML file is empty.' }
  if (!/<!doctype html|<html[\s>]|<body[\s>]/i.test(html)) {
    return { ok: false, detail: 'File does not look like valid HTML (missing doctype/html/body).' }
  }

  const baseDir = path.dirname(fullPath)
  const missing: string[] = []
  const refRe = /<(?:img|script|source|video|audio)\b[^>]*\bsrc\s*=\s*["']([^"']+)["']|<link\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi
  let match: RegExpExecArray | null
  while ((match = refRe.exec(html)) !== null) {
    const rawRef = (match[1] ?? match[2] ?? '').trim()
    if (!rawRef) continue
    if (/^(?:https?:|data:|blob:|mailto:|tel:|javascript:|#|\/\/)/i.test(rawRef)) continue
    const cleanRef = rawRef.split('#')[0].split('?')[0].trim()
    if (!cleanRef) continue
    const candidate = cleanRef.startsWith('/')
      ? path.resolve(cwd, cleanRef.slice(1))
      : path.resolve(baseDir, cleanRef)
    if (!fs.existsSync(candidate)) {
      missing.push(rawRef)
    }
  }

  if (missing.length > 0) {
    return { ok: false, detail: `Broken local asset reference(s): ${missing.slice(0, 8).join(', ')}` }
  }
  return { ok: true, detail: `Valid HTML (${html.length} chars, all local refs exist)` }
}

export async function verifyStep(
  step: NotebookStep,
  cwd: string,
  opts?: { timeoutMs?: number; signal?: AbortSignal; authorizeCommand?: (cmd: string) => Promise<boolean> }
): Promise<VerifyStepResult> {
  const results: CheckResult[] = []
  let requiresReview = step.grade >= 3

  for (const check of step.checks) {
    if (check.type === 'review') {
      requiresReview = true
      results.push({
        type: 'review',
        passed: true,
        deferred: true,
        detail: 'Deferred to independent cross-vendor reviewer.'
      })
      continue
    }

    if (check.type === 'command') {
      const cmd = (check.run ?? '').trim()
      if (!cmd) {
        results.push({ type: 'command', passed: false, detail: 'Missing command in check.' })
        continue
      }
      const blocked = isBlockedShellCommand(cmd)
      if (blocked) {
        results.push({ type: 'command', target: cmd, passed: false, detail: blocked })
        continue
      }
      if (opts?.authorizeCommand) {
        const allowed = await opts.authorizeCommand(cmd)
        if (!allowed) {
          results.push({ type: 'command', target: cmd, passed: false, denied: true, detail: 'Command check denied by permission gate.' })
          continue
        }
      }
      const res = await runShellCheck(cmd, cwd, opts?.timeoutMs ?? 60_000, opts?.signal)
      const expectOk = check.expect ? res.output.includes(check.expect) : true
      const passed = res.exitCode === 0 && expectOk
      results.push({
        type: 'command',
        target: cmd,
        passed,
        exitCode: res.exitCode,
        detail: passed
          ? `exitCode=0${res.output ? ` | ${res.output.slice(0, 400)}` : ''}`
          : `exitCode=${res.exitCode}${!expectOk ? ` | missing expected "${check.expect}"` : ''}${res.output ? ` | ${res.output.slice(0, 800)}` : ''}`
      })
      continue
    }

    const relTarget = (check.path ?? step.files[0] ?? '').trim()
    if (!relTarget) {
      results.push({ type: check.type, passed: false, detail: 'Missing target file path in check.' })
      continue
    }

    let fullPath: string
    try {
      fullPath = resolveSafePath(relTarget, cwd)
    } catch (err) {
      results.push({
        type: check.type,
        target: relTarget,
        passed: false,
        detail: err instanceof Error ? err.message : 'Invalid file path'
      })
      continue
    }

    if (check.type === 'file_exists') {
      if (!fs.existsSync(fullPath)) {
        results.push({ type: 'file_exists', target: relTarget, passed: false, detail: 'File does not exist.' })
      } else {
        const stat = fs.statSync(fullPath)
        const ok = stat.isDirectory() ? true : stat.size > 0
        results.push({
          type: 'file_exists',
          target: relTarget,
          passed: ok,
          detail: ok ? `Exists (${stat.isDirectory() ? 'directory' : `${stat.size} bytes`})` : 'File exists but is empty (0 bytes).'
        })
      }
      continue
    }

    if (check.type === 'syntax_valid') {
      const res = await checkSyntax(fullPath, cwd)
      results.push({ type: 'syntax_valid', target: relTarget, passed: res.ok, detail: res.detail })
      continue
    }

    if (check.type === 'doc_valid') {
      const docRes = await verifyDocumentFile(fullPath)
      results.push({ type: 'doc_valid', target: relTarget, passed: docRes.ok, detail: docRes.detail })
      continue
    }

    if (check.type === 'media_valid') {
      if (!fs.existsSync(fullPath)) {
        results.push({ type: 'media_valid', target: relTarget, passed: false, detail: 'Media file does not exist.' })
      } else {
        const buf = fs.readFileSync(fullPath)
        const ext = path.extname(fullPath).toLowerCase()
        const m = sniffMediaMagic(ext, buf)
        results.push({
          type: 'media_valid',
          target: relTarget,
          passed: m.ok,
          detail: m.ok ? `${m.detail} passed (${buf.length} bytes)` : `${m.detail} failed (${buf.length} bytes)`
        })
      }
      continue
    }

    if (check.type === 'web_valid') {
      const webRes = verifyWebHtml(fullPath, cwd)
      results.push({ type: 'web_valid', target: relTarget, passed: webRes.ok, detail: webRes.detail })
    }
  }

  const passed = results.length > 0 && results.every((r) => r.passed)
  const evidenceLines = results.map((r) => {
    const tag = r.deferred ? 'REVIEW_PENDING' : r.passed ? 'PASS' : 'FAIL'
    return `[${tag}] ${r.type}${r.target ? ` (${r.target})` : ''}: ${r.detail}`
  })

  return {
    passed,
    requiresReview,
    evidence: evidenceLines.join('\n'),
    results
  }
}
