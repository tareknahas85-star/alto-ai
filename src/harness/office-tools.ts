import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import fontkit from '@pdf-lib/fontkit'
import {
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType
} from 'docx'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import mammoth from 'mammoth'
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib'
import PptxGenJS from 'pptxgenjs'
import { extractText, getDocumentProxy } from 'unpdf'
import { writeAtomicBuffer } from './atomic-write'
import { resolveSafePath } from './builtin-tools'
import type { ToolRegistry } from './tools'

interface DocSection {
  heading?: string
  paragraphs?: string[]
  bullets?: string[]
  table?: { headers: string[]; rows: string[][] }
}

interface SheetSpec {
  name: string
  headers?: string[]
  rows: Array<Array<string | number | boolean | null>>
  overwrite?: boolean
}

interface SlideSpec {
  title?: string
  subtitle?: string
  bullets?: string[]
  body?: string
  table?: { headers: string[]; rows: string[][] }
}

interface TextReplacement {
  find: string
  replace: string
}

function escapeXmlText(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function loadUnicodeFontBytes(): Uint8Array | null {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Windows\\Fonts\\arial.ttf',
          'C:\\Windows\\Fonts\\segoeui.ttf',
          'C:\\Windows\\Fonts\\tahoma.ttf'
        ]
      : ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf']
  for (const fp of candidates) {
    try {
      if (fs.existsSync(fp)) return new Uint8Array(fs.readFileSync(fp))
    } catch {
      /* ignore */
    }
  }
  return null
}

function wrapTextLines(text: string, maxChars: number): string[] {
  const out: string[] = []
  for (const para of text.split(/\r?\n/)) {
    const trimmed = para.trim()
    if (!trimmed) {
      out.push('')
      continue
    }
    const words = trimmed.split(/\s+/)
    let cur = ''
    for (const w of words) {
      if (!cur) cur = w
      else if (cur.length + 1 + w.length <= maxChars) cur = `${cur} ${w}`
      else {
        out.push(cur)
        cur = w
      }
    }
    if (cur) out.push(cur)
  }
  return out
}

function extractXmlTextNodes(xml: string): string {
  const matches = xml.match(/<(?:a|w):t[^>]*>([\s\S]*?)<\/(?:a|w):t>/g)
  if (!matches) return ''
  return matches
    .map((m) => decodeXmlEntities(m.replace(/<[^>]+>/g, '')))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function applyReplacementsToXml(xml: string, replacements: TextReplacement[]): { xml: string; count: number } {
  let out = xml
  let count = 0

  for (const rep of replacements) {
    if (!rep.find) continue
    let repCount = 0

    // Pass 1: replace strictly inside <w:t> / <a:t> text nodes (never touch XML tags or attributes)
    out = out.replace(/(<(?:w|a):t\b[^>]*>)([^<]*)(<\/(?:w|a):t>)/g, (_full, open: string, rawText: string, close: string) => {
      const decoded = decodeXmlEntities(rawText)
      if (!decoded.includes(rep.find)) return _full
      const parts = decoded.split(rep.find)
      repCount += parts.length - 1
      const nextText = parts.join(rep.replace)
      const openWithPreserve = /xml:space=/.test(open) ? open : open.replace(/>$/, ' xml:space="preserve">')
      return `${openWithPreserve}${escapeXmlText(nextText)}${close}`
    })

    // Pass 2: handle text split across multiple <w:r><w:t> runs inside the same <w:p> paragraph
    if (repCount === 0) {
      out = out.replace(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g, (paraXml) => {
        const nodeRe = /(<w:t\b[^>]*>)([^<]*)(<\/w:t>)/g
        const texts: string[] = []
        let m: RegExpExecArray | null
        while ((m = nodeRe.exec(paraXml)) !== null) {
          texts.push(decodeXmlEntities(m[2]))
        }
        if (texts.length < 2) return paraXml
        const joined = texts.join('')
        if (!joined.includes(rep.find)) return paraXml
        const parts = joined.split(rep.find)
        repCount += parts.length - 1
        const replacedJoined = parts.join(rep.replace)
        let idx = 0
        return paraXml.replace(/(<w:t\b[^>]*>)([^<]*)(<\/w:t>)/g, (_f, open: string, _t: string, close: string) => {
          const openWithPreserve = /xml:space=/.test(open) ? open : open.replace(/>$/, ' xml:space="preserve">')
          if (idx++ === 0) return `${openWithPreserve}${escapeXmlText(replacedJoined)}${close}`
          return `${open}${close}`
        })
      })
    }

    count += repCount
  }

  return { xml: out, count }
}

async function readPdfText(filePath: string): Promise<{ pageCount: number; text: string }> {
  const bytes = new Uint8Array(fs.readFileSync(filePath))
  const pdf = await getDocumentProxy(bytes)
  const { totalPages, text } = await extractText(pdf, { mergePages: false })
  const pages = Array.isArray(text) ? text : [String(text ?? '')]
  const body = pages
    .map((p, idx) => `--- Page ${idx + 1} ---\n${p.trim()}`)
    .join('\n\n')
  return { pageCount: totalPages, text: body }
}

async function readXlsxText(filePath: string): Promise<string> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.readFile(filePath)
  const out: string[] = []
  wb.eachSheet((ws) => {
    out.push(`## Sheet: ${ws.name} (${ws.rowCount} rows x ${ws.columnCount} cols)`)
    const maxRows = Math.min(ws.rowCount, 120)
    for (let r = 1; r <= maxRows; r++) {
      const row = ws.getRow(r)
      const vals: string[] = []
      for (let c = 1; c <= Math.min(ws.columnCount, 20); c++) {
        const cellVal = row.getCell(c).text
        vals.push(cellVal.replace(/\|/g, '\\|').replace(/\r?\n/g, ' '))
      }
      if (vals.some((v) => v.trim())) {
        out.push(`| ${vals.join(' | ')} |`)
      }
    }
    if (ws.rowCount > maxRows) out.push(`... (${ws.rowCount - maxRows} more rows omitted)`)
    out.push('')
  })
  return out.join('\n').trim()
}

async function readPptxText(filePath: string): Promise<string> {
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath))
  const slidePaths = Object.keys(zip.files)
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)/i)?.[1] ?? 0)
      const nb = Number(b.match(/slide(\d+)/i)?.[1] ?? 0)
      return na - nb
    })
  const out: string[] = []
  for (let i = 0; i < slidePaths.length; i++) {
    const xml = await zip.file(slidePaths[i])!.async('string')
    const text = extractXmlTextNodes(xml)
    out.push(`## Slide ${i + 1}\n${text || '(empty)'}`)
  }
  return out.join('\n\n')
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function findHeadlessBrowsers(): string[] {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser'
        ]
  const found: string[] = []
  for (const fp of candidates) {
    try {
      if (fs.existsSync(fp)) found.push(fp)
    } catch {
      /* ignore */
    }
  }
  return found
}

function buildPdfHtml(opts: {
  title?: string
  sections: DocSection[]
  appendText?: string
  rtl: boolean
}): string {
  const parts: string[] = []
  if (opts.title?.trim()) {
    parts.push(`<h1 class="doc-title">${escapeHtml(opts.title.trim())}</h1>`)
  }
  for (const sec of opts.sections) {
    if (sec.heading?.trim()) {
      parts.push(`<h2 class="sec-title">${escapeHtml(sec.heading.trim())}</h2>`)
    }
    for (const p of sec.paragraphs ?? []) {
      parts.push(`<p>${escapeHtml(p)}</p>`)
    }
    if (sec.bullets && sec.bullets.length > 0) {
      parts.push(`<ul>${sec.bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join('')}</ul>`)
    }
    if (sec.table) {
      const thead = `<thead><tr>${sec.table.headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead>`
      const tbody = `<tbody>${sec.table.rows
        .map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(String(c ?? ''))}</td>`).join('')}</tr>`)
        .join('')}</tbody>`
      parts.push(`<table>${thead}${tbody}</table>`)
    }
  }
  if (opts.appendText?.trim()) {
    for (const para of opts.appendText.trim().split(/\r?\n\r?\n/)) {
      parts.push(`<p>${escapeHtml(para).replace(/\r?\n/g, '<br>')}</p>`)
    }
  }
  const dir = opts.rtl ? 'rtl' : 'ltr'
  return `<!doctype html>
<html lang="${opts.rtl ? 'ar' : 'en'}" dir="${dir}">
<head>
<meta charset="utf-8" />
<style>
  @page { size: A4; margin: 18mm 16mm; }
  * { box-sizing: border-box; }
  body {
    font-family: 'Segoe UI', Tahoma, Arial, sans-serif;
    font-size: 11.5pt;
    line-height: 1.65;
    color: #1e293b;
    margin: 0;
    padding: 0;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .doc-title {
    font-size: 20pt;
    font-weight: 700;
    color: #0b192c;
    margin: 0 0 12pt;
    padding-bottom: 6pt;
    border-bottom: 2px solid #f15a24;
  }
  .sec-title {
    font-size: 14pt;
    font-weight: 700;
    color: #0b192c;
    margin: 14pt 0 6pt;
  }
  p { margin: 0 0 8pt; unicode-bidi: plaintext; }
  ul { margin: 4pt 0 10pt; padding-inline-start: 20pt; }
  li { margin-bottom: 4pt; unicode-bidi: plaintext; }
  table {
    width: 100%;
    border-collapse: collapse;
    margin: 10pt 0 14pt;
    font-size: 10pt;
  }
  th {
    background: #0b192c;
    color: #ffffff;
    font-weight: 700;
    padding: 6pt 8pt;
    border: 1px solid #0b192c;
    text-align: start;
  }
  td {
    padding: 6pt 8pt;
    border: 1px solid #cbd5e1;
    text-align: start;
  }
  tbody tr:nth-child(even) td { background: #f8fafc; }
</style>
</head>
<body>${parts.join('\n')}</body>
</html>`
}

async function renderHtmlToPdfBuffer(html: string): Promise<Buffer | null> {
  const browsers = findHeadlessBrowsers()
  if (browsers.length === 0) return null
  const id = `${process.pid}-${randomUUID()}`
  const tmpHtml = path.join(os.tmpdir(), `alto-pdf-${id}.html`)
  const tmpPdf = path.join(os.tmpdir(), `alto-pdf-${id}.pdf`)
  const tmpProfile = path.join(os.tmpdir(), `alto-pdf-prof-${id}`)
  try {
    fs.mkdirSync(tmpProfile, { recursive: true })
    fs.writeFileSync(tmpHtml, html, 'utf8')
    for (const browser of browsers) {
      try {
        fs.rmSync(tmpPdf, { force: true })
        await new Promise<void>((resolve, reject) => {
          execFile(
            browser,
            [
              '--headless=new',
              '--disable-gpu',
              '--no-sandbox',
              '--no-first-run',
              '--disable-extensions',
              `--user-data-dir=${tmpProfile}`,
              '--no-pdf-header-footer',
              `--print-to-pdf=${tmpPdf}`,
              pathToFileURL(tmpHtml).href
            ],
            { timeout: 25_000, windowsHide: true },
            (err) => (err ? reject(err) : resolve())
          )
        })
        if (fs.existsSync(tmpPdf)) {
          const buf = fs.readFileSync(tmpPdf)
          if (buf.length > 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
            return buf
          }
        }
      } catch {
        /* try next available browser */
      }
    }
    return null
  } finally {
    fs.rmSync(tmpHtml, { force: true })
    fs.rmSync(tmpPdf, { force: true })
    fs.rmSync(tmpProfile, { recursive: true, force: true })
  }
}

const ARABIC_RE = /[\u0600-\u06FF]/
const LTR_RUN_RE = /([A-Za-z0-9\u0660-\u0669](?:[A-Za-z0-9\u0660-\u0669.,:/_+% -]*[A-Za-z0-9\u0660-\u0669%])?)/

/**
 * Splits an Arabic line into the pieces to draw from left to right. The font shaper reverses a
 * whole string it treats as Arabic, so numbers and Latin words must be drawn on their own.
 */
export function visualRuns(line: string): string[] {
  if (!ARABIC_RE.test(line)) return [line]
  return line.split(LTR_RUN_RE).filter(Boolean).reverse()
}

async function drawPdfSections(
  pdfDoc: PDFDocument,
  title: string | undefined,
  sections: DocSection[],
  appendText: string | undefined
): Promise<void> {
  pdfDoc.registerFontkit(fontkit)
  const fontBytes = loadUnicodeFontBytes()
  const hasArabic = /[\u0600-\u06FF]/.test(
    `${title ?? ''} ${appendText ?? ''} ${JSON.stringify(sections)}`
  )
  const font =
    fontBytes && (hasArabic || true)
      ? await pdfDoc.embedFont(fontBytes, { subset: true }).catch(() => pdfDoc.embedFont(StandardFonts.Helvetica))
      : await pdfDoc.embedFont(StandardFonts.Helvetica)

  const pageWidth = 595.28
  const pageHeight = 841.89
  const margin = 48
  const lineHeight = 16
  let page = pdfDoc.addPage([pageWidth, pageHeight])
  let y = pageHeight - margin

  const ensureSpace = (needed: number): void => {
    if (y - needed < margin) {
      page = pdfDoc.addPage([pageWidth, pageHeight])
      y = pageHeight - margin
    }
  }

  const drawTextLine = (txt: string, size: number, boldish: boolean = false): void => {
    const safe = txt.replace(/[\r\n]+/g, ' ')
    ensureSpace(size + 8)
    try {
      const runs = visualRuns(safe)
      // Arabic lines start at the right margin.
      let x = ARABIC_RE.test(safe)
        ? Math.max(margin, pageWidth - margin - runs.reduce((w, run) => w + font.widthOfTextAtSize(run, size), 0))
        : margin
      for (const run of runs) {
        page.drawText(run, { x, y, size, font, color: boldish ? rgb(0.04, 0.1, 0.17) : rgb(0.16, 0.2, 0.25) })
        x += font.widthOfTextAtSize(run, size)
      }
    } catch {
      // Fallback strip unsupported glyphs if StandardFonts was used
      const ascii = safe.replace(/[^\x20-\x7E]/g, '?')
      page.drawText(ascii, { x: margin, y, size, font, color: rgb(0.16, 0.2, 0.25) })
    }
    y -= size + (boldish ? 10 : 6)
  }

  if (title?.trim()) {
    drawTextLine(title.trim(), 20, true)
    y -= 6
  }

  for (const sec of sections) {
    if (sec.heading?.trim()) {
      y -= 4
      drawTextLine(sec.heading.trim(), 14, true)
    }
    for (const p of sec.paragraphs ?? []) {
      for (const ln of wrapTextLines(p, 82)) drawTextLine(ln, 11)
      y -= 4
    }
    for (const b of sec.bullets ?? []) {
      for (const ln of wrapTextLines(`• ${b}`, 80)) drawTextLine(ln, 11)
    }
    if (sec.table) {
      drawTextLine(sec.table.headers.join(' | '), 10.5, true)
      for (const row of sec.table.rows) {
        drawTextLine(row.join(' | '), 10)
      }
      y -= 4
    }
  }

  if (appendText?.trim()) {
    for (const ln of wrapTextLines(appendText.trim(), 82)) {
      ensureSpace(lineHeight)
      drawTextLine(ln, 11)
    }
  }
}

export function registerOfficeTools(registry: ToolRegistry): void {
  registry.register({
    name: 'doc_read',
    description:
      'Read and extract text/tables from PDF (.pdf), Word (.docx), Excel (.xlsx), or PowerPoint (.pptx) files.',
    category: 'core',
    timeoutMs: 60_000,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to .pdf, .docx, .xlsx, .pptx, or .csv file.' },
        maxChars: { type: 'number', description: 'Optional max output characters (default 24000).' }
      },
      required: ['path']
    },
    execute: async (args, ctx) => {
      const target = resolveSafePath(String(args.path ?? ''), ctx.cwd)
      if (!fs.existsSync(target)) throw new Error(`Document not found: ${target}`)
      const ext = path.extname(target).toLowerCase()
      const cap = typeof args.maxChars === 'number' && args.maxChars > 0 ? Math.min(args.maxChars, 80_000) : 24_000

      let text = ''
      if (ext === '.pdf') {
        const res = await readPdfText(target)
        text = `[PDF · ${res.pageCount} pages]\n\n${res.text}`
      } else if (ext === '.docx') {
        const res = await mammoth.extractRawText({ path: target })
        text = `[DOCX]\n\n${res.value.trim()}`
      } else if (ext === '.xlsx') {
        text = `[XLSX]\n\n${await readXlsxText(target)}`
      } else if (ext === '.pptx') {
        text = `[PPTX]\n\n${await readPptxText(target)}`
      } else if (ext === '.csv') {
        text = `[CSV]\n\n${fs.readFileSync(target, 'utf8')}`
      } else {
        throw new Error(`Unsupported document format "${ext}". Supported: .pdf, .docx, .xlsx, .pptx, .csv`)
      }
      return text.length > cap ? `${text.slice(0, cap)}\n...(truncated)` : text
    }
  })

  registry.register({
    name: 'doc_write',
    description:
      'Create or edit PDF (.pdf), Word (.docx), Excel (.xlsx), or PowerPoint (.pptx) files with RTL/Arabic support.',
    category: 'core',
    timeoutMs: 60_000,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Output file path ending in .pdf, .docx, .xlsx, or .pptx.' },
        format: { type: 'string', enum: ['pdf', 'docx', 'xlsx', 'pptx'] },
        mode: { type: 'string', enum: ['create', 'edit'], description: 'Create new file (default) or edit existing.' },
        title: { type: 'string', description: 'Document/presentation title.' },
        rtl: { type: 'boolean', description: 'Enable right-to-left layout (recommended for Arabic).' },
        sections: {
          type: 'array',
          description: 'Sections for PDF/DOCX creation.',
          items: {
            type: 'object',
            properties: {
              heading: { type: 'string' },
              paragraphs: { type: 'array', items: { type: 'string' } },
              bullets: { type: 'array', items: { type: 'string' } },
              table: {
                type: 'object',
                properties: {
                  headers: { type: 'array', items: { type: 'string' } },
                  rows: { type: 'array', items: { type: 'array', items: { type: 'string' } } }
                }
              }
            }
          }
        },
        sheets: {
          type: 'array',
          description: 'Sheets for XLSX create/edit.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              headers: { type: 'array', items: { type: 'string' } },
              rows: { type: 'array', items: { type: 'array' } },
              overwrite: { type: 'boolean', description: 'When mode=edit, set true to replace existing rows instead of appending.' }
            }
          }
        },
        slides: {
          type: 'array',
          description: 'Slides for PPTX creation.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              subtitle: { type: 'string' },
              body: { type: 'string' },
              bullets: { type: 'array', items: { type: 'string' } },
              table: {
                type: 'object',
                properties: {
                  headers: { type: 'array', items: { type: 'string' } },
                  rows: { type: 'array', items: { type: 'array', items: { type: 'string' } } }
                }
              }
            }
          }
        },
        replacements: {
          type: 'array',
          description: 'Find/replace pairs for mode="edit" on DOCX/PPTX/XLSX.',
          items: {
            type: 'object',
            properties: {
              find: { type: 'string' },
              replace: { type: 'string' }
            }
          }
        },
        appendText: { type: 'string', description: 'Optional text to append when editing PDF/DOCX.' }
      },
      required: ['path']
    },
    execute: async (args, ctx) => {
      const target = resolveSafePath(String(args.path ?? ''), ctx.cwd)
      const ext = path.extname(target).toLowerCase().replace('.', '')
      const rawFmt = typeof args.format === 'string' ? args.format.toLowerCase() : ext
      if (rawFmt !== 'pdf' && rawFmt !== 'docx' && rawFmt !== 'xlsx' && rawFmt !== 'pptx') {
        throw new Error(`Unsupported format "${rawFmt}". Use pdf, docx, xlsx, or pptx.`)
      }
      const mode = args.mode === 'edit' ? 'edit' : 'create'
      const title = typeof args.title === 'string' ? args.title : undefined
      const rtl = args.rtl !== false
      const sections = Array.isArray(args.sections) ? (args.sections as DocSection[]) : []
      const sheets = Array.isArray(args.sheets) ? (args.sheets as SheetSpec[]) : []
      const slides = Array.isArray(args.slides) ? (args.slides as SlideSpec[]) : []
      const replacements = Array.isArray(args.replacements) ? (args.replacements as TextReplacement[]) : []
      const appendText = typeof args.appendText === 'string' ? args.appendText : undefined

      if (rawFmt === 'pdf') {
        if (mode === 'create') {
          const html = buildPdfHtml({ title, sections, appendText, rtl })
          const rendered = await renderHtmlToPdfBuffer(html)
          if (rendered) {
            writeAtomicBuffer(target, rendered)
            let pages = 1
            try {
              const parsed = await PDFDocument.load(rendered)
              pages = parsed.getPageCount()
            } catch {
              /* ignore */
            }
            return `PDF created: ${target} (${pages} pages, ${(rendered.length / 1024).toFixed(1)} KB, engine: html-print)`
          }
          const pdfDoc = await PDFDocument.create()
          await drawPdfSections(pdfDoc, title, sections, appendText)
          const bytes = await pdfDoc.save()
          writeAtomicBuffer(target, bytes)
          return `PDF created: ${target} (${pdfDoc.getPageCount()} pages, ${(bytes.length / 1024).toFixed(1)} KB, engine: pdf-lib)`
        }

        const pdfDoc = fs.existsSync(target)
          ? await PDFDocument.load(fs.readFileSync(target))
          : await PDFDocument.create()
        const html = buildPdfHtml({ title: undefined, sections, appendText, rtl })
        const appended = await renderHtmlToPdfBuffer(html)
        if (appended) {
          const appendedDoc = await PDFDocument.load(appended)
          const copied = await pdfDoc.copyPages(appendedDoc, appendedDoc.getPageIndices())
          for (const p of copied) pdfDoc.addPage(p)
          const bytes = await pdfDoc.save()
          writeAtomicBuffer(target, bytes)
          return `PDF updated: ${target} (${pdfDoc.getPageCount()} pages, ${(bytes.length / 1024).toFixed(1)} KB, engine: html-print)`
        }
        await drawPdfSections(pdfDoc, undefined, sections, appendText)
        const bytes = await pdfDoc.save()
        writeAtomicBuffer(target, bytes)
        return `PDF updated: ${target} (${pdfDoc.getPageCount()} pages, ${(bytes.length / 1024).toFixed(1)} KB, engine: pdf-lib)`
      }

      if (rawFmt === 'docx') {
        if (mode === 'edit' && fs.existsSync(target)) {
          const zip = await JSZip.loadAsync(fs.readFileSync(target))
          let totalReplaced = 0
          for (const key of Object.keys(zip.files)) {
            if (!/^word\/(document|header\d+|footer\d+)\.xml$/i.test(key)) continue
            let xml = await zip.file(key)!.async('string')
            if (replacements.length > 0) {
              const res = applyReplacementsToXml(xml, replacements)
              xml = res.xml
              totalReplaced += res.count
            }
            if (key === 'word/document.xml' && appendText?.trim()) {
              const pXml = `<w:p><w:r><w:t xml:space="preserve">${escapeXmlText(appendText.trim())}</w:t></w:r></w:p>`
              xml = xml.replace('</w:body>', `${pXml}</w:body>`)
            }
            zip.file(key, xml)
          }
          if (replacements.length > 0 && totalReplaced === 0 && !appendText?.trim()) {
            throw new Error(`DOCX edit found 0 matches for requested replacement(s) in ${target}.`)
          }
          const outBuf = await zip.generateAsync({ type: 'nodebuffer' })
          writeAtomicBuffer(target, outBuf)
          return `DOCX updated: ${target} (${totalReplaced} replacements${appendText ? ', appended text' : ''})`
        }

        const children: Array<Paragraph | Table> = []
        if (title?.trim()) {
          children.push(
            new Paragraph({
              heading: HeadingLevel.TITLE,
              bidirectional: rtl,
              children: [new TextRun({ text: title.trim(), bold: true })]
            })
          )
        }
        for (const sec of sections) {
          if (sec.heading?.trim()) {
            children.push(
              new Paragraph({
                heading: HeadingLevel.HEADING_1,
                bidirectional: rtl,
                children: [new TextRun({ text: sec.heading.trim(), bold: true })]
              })
            )
          }
          for (const p of sec.paragraphs ?? []) {
            children.push(new Paragraph({ bidirectional: rtl, children: [new TextRun(p)] }))
          }
          for (const b of sec.bullets ?? []) {
            children.push(
              new Paragraph({
                bullet: { level: 0 },
                bidirectional: rtl,
                children: [new TextRun(b)]
              })
            )
          }
          if (sec.table) {
            const tableRows: TableRow[] = [
              new TableRow({
                children: sec.table.headers.map(
                  (h) =>
                    new TableCell({
                      children: [new Paragraph({ bidirectional: rtl, children: [new TextRun({ text: h, bold: true })] })]
                    })
                )
              }),
              ...sec.table.rows.map(
                (r) =>
                  new TableRow({
                    children: r.map(
                      (c) => new TableCell({ children: [new Paragraph({ bidirectional: rtl, children: [new TextRun(String(c ?? ''))] })] })
                    )
                  })
              )
            ]
            children.push(new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: tableRows }))
          }
        }
        if (appendText?.trim()) {
          children.push(new Paragraph({ bidirectional: rtl, children: [new TextRun(appendText.trim())] }))
        }
        const doc = new Document({ sections: [{ children }] })
        const buf = await Packer.toBuffer(doc)
        writeAtomicBuffer(target, buf)
        return `DOCX created: ${target} (${(buf.length / 1024).toFixed(1)} KB)`
      }

      if (rawFmt === 'xlsx') {
        const wb = new ExcelJS.Workbook()
        if (mode === 'edit' && fs.existsSync(target)) {
          await wb.xlsx.readFile(target)
        }
        let totalReplaced = 0
        if (mode === 'edit' && replacements.length > 0) {
          wb.eachSheet((ws) => {
            ws.eachRow((row) => {
              row.eachCell((cell) => {
                if (typeof cell.value === 'string') {
                  let val = cell.value
                  for (const rep of replacements) {
                    if (rep.find && val.includes(rep.find)) {
                      const parts = val.split(rep.find)
                      totalReplaced += parts.length - 1
                      val = parts.join(rep.replace)
                    }
                  }
                  cell.value = val
                }
              })
            })
          })
        }
        for (const s of sheets) {
          const safeName = (s.name || 'Sheet').slice(0, 31)
          const existing = wb.getWorksheet(safeName)
          const ws = existing ?? wb.addWorksheet(safeName, { views: [{ rightToLeft: rtl }] })
          const shouldOverwrite = Boolean((s as { overwrite?: boolean }).overwrite) || mode !== 'edit'
          if (existing && shouldOverwrite) {
            ws.spliceRows(1, ws.rowCount)
          }
          if (s.headers && s.headers.length > 0 && (!existing || shouldOverwrite || ws.rowCount === 0)) {
            const hRow = ws.addRow(s.headers)
            hRow.font = { bold: true, color: { argb: 'FFFFFFFF' } }
            hRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B192C' } }
          }
          for (const r of s.rows ?? []) {
            ws.addRow(r)
          }
          ws.columns.forEach((col) => {
            let maxLen = 10
            col.eachCell?.({ includeEmpty: false }, (cell) => {
              maxLen = Math.max(maxLen, String(cell.value ?? '').length + 2)
            })
            col.width = Math.min(maxLen, 42)
          })
        }
        if (wb.worksheets.length === 0) wb.addWorksheet('Sheet1', { views: [{ rightToLeft: rtl }] })
        const buf = Buffer.from(await wb.xlsx.writeBuffer())
        writeAtomicBuffer(target, buf)
        return `XLSX ${mode === 'edit' ? 'updated' : 'created'}: ${target} (${wb.worksheets.length} sheets${totalReplaced > 0 ? `, ${totalReplaced} replacements` : ''})`
      }

      // PPTX
      if (mode === 'edit' && fs.existsSync(target)) {
        const zip = await JSZip.loadAsync(fs.readFileSync(target))
        let totalReplaced = 0
        for (const key of Object.keys(zip.files)) {
          if (!/^ppt\/slides\/slide\d+\.xml$/i.test(key)) continue
          const xml = await zip.file(key)!.async('string')
          const res = applyReplacementsToXml(xml, replacements)
          totalReplaced += res.count
          zip.file(key, res.xml)
        }
        const outBuf = await zip.generateAsync({ type: 'nodebuffer' })
        writeAtomicBuffer(target, outBuf)
        return `PPTX updated: ${target} (${totalReplaced} replacements)`
      }

      const pptx = new PptxGenJS()
      pptx.rtlMode = rtl
      if (title?.trim()) pptx.title = title.trim()

      const slidesList =
        slides.length > 0
          ? slides
          : [{ title: title || 'Presentation', subtitle: 'Generated by Alto' }]

      for (let idx = 0; idx < slidesList.length; idx++) {
        const spec = slidesList[idx]
        const slide = pptx.addSlide()
        if (idx === 0 && !spec.bullets?.length && !spec.table && !spec.body) {
          slide.background = { color: '0B192C' }
          slide.addText(spec.title || title || 'Presentation', {
            x: 0.6,
            y: 1.9,
            w: 8.8,
            h: 1.2,
            fontSize: 34,
            bold: true,
            color: 'FFFFFF',
            align: rtl ? 'right' : 'left'
          })
          if (spec.subtitle) {
            slide.addText(spec.subtitle, {
              x: 0.6,
              y: 3.3,
              w: 8.8,
              h: 0.8,
              fontSize: 18,
              color: 'F4A261',
              align: rtl ? 'right' : 'left'
            })
          }
          continue
        }
        slide.background = { color: 'F8FAFC' }
        if (spec.title) {
          slide.addText(spec.title, {
            x: 0.5,
            y: 0.35,
            w: 9.0,
            h: 0.7,
            fontSize: 24,
            bold: true,
            color: '0B192C',
            align: rtl ? 'right' : 'left'
          })
        }
        if (spec.body) {
          slide.addText(spec.body, {
            x: 0.5,
            y: 1.2,
            w: 9.0,
            h: 1.4,
            fontSize: 15,
            color: '1E293B',
            align: rtl ? 'right' : 'left'
          })
        }
        if (spec.bullets && spec.bullets.length > 0) {
          slide.addText(
            spec.bullets.map((b) => ({ text: b, options: { bullet: true } })),
            {
              x: 0.6,
              y: spec.body ? 2.6 : 1.25,
              w: 8.8,
              h: 3.6,
              fontSize: 15,
              color: '1E293B',
              align: rtl ? 'right' : 'left'
            }
          )
        }
        if (spec.table) {
          const rows = [
            spec.table.headers.map((h) => ({ text: h, options: { bold: true, color: 'FFFFFF', fill: { color: '0B192C' } } })),
            ...spec.table.rows.map((r) => r.map((c) => ({ text: String(c ?? '') })))
          ]
          slide.addTable(rows, { x: 0.5, y: spec.body ? 2.6 : 1.3, w: 9.0, fontSize: 12 })
        }
      }

      const buf = (await pptx.write({ outputType: 'nodebuffer' })) as Buffer
      writeAtomicBuffer(target, buf)
      return `PPTX created: ${target} (${slidesList.length} slides, ${(buf.length / 1024).toFixed(1)} KB)`
    }
  })
}
