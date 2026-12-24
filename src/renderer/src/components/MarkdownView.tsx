import { Check, Copy } from 'lucide-react'
import { useMemo, useState, type ReactElement, type ReactNode } from 'react'
import { listDirection } from '../lib/ui-rules'

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'def', 'default', 'delete', 'do',
  'elif', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'import',
  'in', 'interface', 'let', 'new', 'None', 'null', 'of', 'pass', 'private', 'public', 'readonly', 'return',
  'self', 'static', 'super', 'switch', 'this', 'throw', 'true', 'True', 'False', 'try', 'type', 'typeof',
  'undefined', 'var', 'void', 'while', 'with', 'yield', 'fn', 'mut', 'pub', 'struct', 'impl', 'match', 'SELECT',
  'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE'
])

function highlightCodeLine(line: string, lineKey: string): ReactNode[] {
  const out: ReactNode[] = []
  let i = 0
  let seg = 0

  while (i < line.length) {
    const rest = line.slice(i)
    // Line comments (// or # at start/after space)
    if (rest.startsWith('//') || (rest.startsWith('#') && (i === 0 || /\s/.test(line[i - 1])))) {
      out.push(<span key={`${lineKey}-c${seg++}`} className="tok-cmt">{rest}</span>)
      break
    }
    // Strings
    if (line[i] === '"' || line[i] === "'" || line[i] === '`') {
      const q = line[i]
      let j = i + 1
      while (j < line.length) {
        if (line[j] === '\\') {
          j += 2
          continue
        }
        if (line[j] === q) {
          j += 1
          break
        }
        j += 1
      }
      out.push(<span key={`${lineKey}-s${seg++}`} className="tok-str">{line.slice(i, j)}</span>)
      i = j
      continue
    }
    // Numbers
    const numMatch = rest.match(/^\d+(?:\.\d+)?\b/)
    if (numMatch && (i === 0 || !/[A-Za-z_]/.test(line[i - 1]))) {
      out.push(<span key={`${lineKey}-n${seg++}`} className="tok-num">{numMatch[0]}</span>)
      i += numMatch[0].length
      continue
    }
    // Identifiers / keywords
    const idMatch = rest.match(/^[A-Za-z_$][A-Za-z0-9_$]*/)
    if (idMatch) {
      const word = idMatch[0]
      if (KEYWORDS.has(word)) {
        out.push(<span key={`${lineKey}-k${seg++}`} className="tok-kw">{word}</span>)
      } else if (line[i + word.length] === '(') {
        out.push(<span key={`${lineKey}-f${seg++}`} className="tok-fn">{word}</span>)
      } else {
        out.push(word)
      }
      i += word.length
      continue
    }
    out.push(line[i])
    i += 1
  }
  return out
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* fallback below for Electron file:// origins */
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.top = '-9999px'
    ta.style.left = '-9999px'
    document.body.appendChild(ta)
    ta.select()
    ta.setSelectionRange(0, text.length)
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

function CodeBlock({ lang, code }: { lang: string; code: string }): ReactElement {
  const [copied, setCopied] = useState(false)
  const lines = useMemo(() => code.replace(/\n$/, '').split('\n'), [code])

  const handleCopy = (): void => {
    void copyTextToClipboard(code).then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }

  return (
    <div className="code-block" dir="ltr">
      <div className="code-head">
        <span className="code-lang">{lang || 'text'}</span>
        <button className="code-copy" type="button" onClick={handleCopy}>
          {copied ? (
            <>
              <Check size={12} /> {document.documentElement.lang === 'en' ? 'Copied' : 'اننسخ'}
            </>
          ) : (
            <>
              <Copy size={12} /> {document.documentElement.lang === 'en' ? 'Copy' : 'انسخ'}
            </>
          )}
        </button>
      </div>
      <pre className="code-pre">
        <code>
          {lines.map((ln, idx) => (
            <div key={idx} className="code-line">
              {highlightCodeLine(ln, `${idx}`)}
              {ln === '' ? ' ' : ''}
            </div>
          ))}
        </code>
      </pre>
    </div>
  )
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = []
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\((https?:\/\/[^\s)]+)\))/g
  let last = 0
  let match: RegExpExecArray | null
  let idx = 0

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(text.slice(last, match.index))
    }
    const token = match[0]
    if (token.startsWith('`')) {
      nodes.push(<code key={`${keyPrefix}-ic${idx++}`} className="inline-code">{token.slice(1, -1)}</code>)
    } else if (token.startsWith('**')) {
      nodes.push(<strong key={`${keyPrefix}-b${idx++}`}>{token.slice(2, -2)}</strong>)
    } else if (token.startsWith('*')) {
      nodes.push(<em key={`${keyPrefix}-em${idx++}`}>{token.slice(1, -1)}</em>)
    } else if (token.startsWith('[') && match[2]) {
      const labelEnd = token.indexOf('](')
      const label = token.slice(1, labelEnd)
      const href = match[2]
      nodes.push(
        <a
          key={`${keyPrefix}-a${idx++}`}
          href={href}
          className="md-link"
          onClick={(e) => {
            e.preventDefault()
            void window.altoClean.openExternal(href)
          }}
        >
          {label}
        </a>
      )
    }
    last = match.index + token.length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

type Block =
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { kind: 'hr' }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: string[]; start: number }
  | { kind: 'table'; headers: string[]; rows: string[][] }
  | { kind: 'p'; lines: string[] }

function parseTableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim())
}

export function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const blocks: Block[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]

    // Fenced code block (supports c#, js title=x, html:index.html, etc.)
    const fence = line.match(/^(\s*)```\s*([^\s`]*).*$/)
    if (fence) {
      const indent = new RegExp(`^\\s{0,${fence[1].length}}`)
      const lang = fence[2] ?? ''
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i].replace(indent, ''))
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push({ kind: 'code', lang, code: codeLines.join('\n') })
      continue
    }

    if (!line.trim()) {
      i += 1
      continue
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line.trim())) {
      blocks.push({ kind: 'hr' })
      i += 1
      continue
    }

    // Heading
    const heading = line.match(/^(#{1,4})\s+(.*)$/)
    if (heading) {
      blocks.push({
        kind: 'heading',
        level: heading[1].length as 1 | 2 | 3 | 4,
        text: heading[2]
      })
      i += 1
      continue
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const qLines: string[] = []
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^>\s?/, ''))
        i += 1
      }
      blocks.push({ kind: 'quote', lines: qLines })
      continue
    }

    // GFM Table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])
    ) {
      const headers = parseTableCells(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        rows.push(parseTableCells(lines[i]))
        i += 1
      }
      blocks.push({ kind: 'table', headers, rows })
      continue
    }

    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*•]\s+/, ''))
        i += 1
      }
      blocks.push({ kind: 'ul', items })
      continue
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = []
      const start = Number(line.match(/\d+/)![0])
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, ''))
        i += 1
      }
      blocks.push({ kind: 'ol', items, start })
      continue
    }

    // Paragraph
    const pLines: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^\s*```/.test(lines[i]) &&
      !/^(#{1,4})\s+/.test(lines[i]) &&
      !/^>\s?/.test(lines[i]) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !/^(-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i].trim())
    ) {
      pLines.push(lines[i])
      i += 1
    }
    if (pLines.length === 0) {
      pLines.push(lines[i])
      i += 1
    }
    blocks.push({ kind: 'p', lines: pLines })
  }

  return blocks
}

export function MarkdownView({ text }: { text: string }): ReactElement {
  const blocks = useMemo(() => parseBlocks(text), [text])
  return (
    <div className="md-root">
      {blocks.map((b, idx) => {
        const key = `b-${idx}`
        if (b.kind === 'code') return <CodeBlock key={key} lang={b.lang} code={b.code} />
        if (b.kind === 'hr') return <hr key={key} className="md-hr" />
        if (b.kind === 'heading') {
          const content = renderInline(b.text, key)
          if (b.level === 1) return <h1 dir="auto" key={key} className="md-h1">{content}</h1>
          if (b.level === 2) return <h2 dir="auto" key={key} className="md-h2">{content}</h2>
          if (b.level === 3) return <h3 dir="auto" key={key} className="md-h3">{content}</h3>
          return <h4 dir="auto" key={key} className="md-h4">{content}</h4>
        }
        if (b.kind === 'quote') {
          return (
            <blockquote key={key} className="md-quote">
              {b.lines.map((ln, j) => (
                <div key={j}>{renderInline(ln, `${key}-q${j}`)}</div>
              ))}
            </blockquote>
          )
        }
        if (b.kind === 'ul') {
          return (
            <ul key={key} className="md-list" dir={listDirection(b.items)}>
              {b.items.map((item, j) => (
                <li key={j}>{renderInline(item, `${key}-u${j}`)}</li>
              ))}
            </ul>
          )
        }
        if (b.kind === 'ol') {
          return (
            <ol key={key} className="md-list" start={b.start} dir={listDirection(b.items)}>
              {b.items.map((item, j) => (
                <li key={j}>{renderInline(item, `${key}-o${j}`)}</li>
              ))}
            </ol>
          )
        }
        if (b.kind === 'table') {
          return (
            <div key={key} className="md-table-wrap">
              <table className="md-table">
                <thead>
                  <tr>
                    {b.headers.map((h, j) => (
                      <th dir="auto" key={j}>{renderInline(h, `${key}-th${j}`)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {b.rows.map((row, r) => (
                    <tr key={r}>
                      {row.map((cell, c) => (
                        <td dir="auto" key={c}>{renderInline(cell, `${key}-td${r}-${c}`)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
        return (
          <p key={key} className="md-p" dir="auto">
            {b.lines.map((ln, j) => (
              <span key={j}>
                {j > 0 && <br />}
                {renderInline(ln, `${key}-p${j}`)}
              </span>
            ))}
          </p>
        )
      })}
    </div>
  )
}
