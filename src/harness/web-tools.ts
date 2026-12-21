import type { ToolRegistry } from './tools'

const MAX_RESPONSE_BYTES = 2_000_000
const DEFAULT_MAX_CHARS = 16_000

export function isPrivateOrBlockedHost(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!clean) return true
  if (
    clean === 'localhost' ||
    clean === '0.0.0.0' ||
    clean === '::1' ||
    clean === '::' ||
    clean.endsWith('.local') ||
    clean.endsWith('.internal')
  ) {
    return true
  }
  if (/^fe80:/i.test(clean) || /^f[cd][0-9a-f]{2}:/i.test(clean)) return true
  if (clean.startsWith('::ffff:')) {
    return isPrivateOrBlockedHost(clean.slice(7))
  }
  const v4 = clean.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) {
    const a = Number(v4[1])
    const b = Number(v4[2])
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 192 && b === 168) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 100 && b >= 64 && b <= 127) return true
  }
  return false
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n)
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ''
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => {
      const code = parseInt(h, 16)
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ''
    })
}

export function htmlToReadableText(html: string): { title?: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim()) : undefined

  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\s*(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/blockquote|\/section|\/article)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')

  const decoded = decodeHtmlEntities(cleaned)
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return { ...(title ? { title } : {}), text: decoded }
}

function unwrapDuckDuckGoUrl(rawHref: string): string {
  const decoded = decodeHtmlEntities(rawHref).trim()
  try {
    const u = decoded.startsWith('//') ? new URL(`https:${decoded}`) : new URL(decoded, 'https://duckduckgo.com')
    const uddg = u.searchParams.get('uddg')
    if (uddg && /^https?:\/\//i.test(uddg)) return uddg
    if (/^https?:\/\//i.test(u.href)) return u.href
  } catch {
    /* ignore malformed link */
  }
  return ''
}

export function parseDuckDuckGoHtml(
  html: string,
  maxResults: number = 6
): Array<{ title: string; url: string; snippet: string }> {
  const results: Array<{ title: string; url: string; snippet: string }> = []
  const linkRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  const snippetRe = /<(?:a|div|span)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi

  const snippets: string[] = []
  let sm: RegExpExecArray | null
  while ((sm = snippetRe.exec(html)) !== null) {
    snippets.push(decodeHtmlEntities(sm[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()))
  }

  let lm: RegExpExecArray | null
  let idx = 0
  while ((lm = linkRe.exec(html)) !== null && results.length < maxResults) {
    const url = unwrapDuckDuckGoUrl(lm[1])
    const title = decodeHtmlEntities(lm[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
    if (url && title && /^https?:\/\//i.test(url)) {
      results.push({ title, url, snippet: snippets[idx] ?? '' })
    }
    idx += 1
  }
  return results
}

async function readLimitedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, maxBytes)
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      const remain = maxBytes - total
      chunks.push(value.byteLength > remain ? value.subarray(0, remain) : value)
      total += Math.min(value.byteLength, remain)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return Buffer.concat(chunks).toString('utf8')
}

export function registerWebTools(registry: ToolRegistry): void {
  registry.register({
    name: 'web_fetch',
    description: 'Fetch a public HTTP/HTTPS web page or JSON endpoint and return readable text (blocks private/local hosts).',
    category: 'web',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public http:// or https:// URL to fetch' },
        maxChars: { type: 'integer', description: 'Maximum characters to return (500..40000)' }
      },
      required: ['url'],
      additionalProperties: false
    },
    timeoutMs: 15_000,
    execute: async (args, ctx) => {
      const rawUrl = String(args.url ?? '').trim()
      let parsed: URL
      try {
        parsed = new URL(rawUrl)
      } catch {
        throw new Error(`Invalid URL: "${rawUrl}"`)
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Unsupported protocol "${parsed.protocol}". Only http/https are allowed.`)
      }
      if (isPrivateOrBlockedHost(parsed.hostname)) {
        throw new Error(`Blocked private or local host "${parsed.hostname}".`)
      }

      const maxChars = Math.min(Math.max(Number(args.maxChars ?? DEFAULT_MAX_CHARS) || DEFAULT_MAX_CHARS, 500), 40_000)
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(12_000)])
      const res = await fetch(parsed.href, {
        method: 'GET',
        redirect: 'follow',
        signal,
        headers: {
          'user-agent': 'AltoClean/0.4 (+desktop-agent)',
          accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.5'
        }
      })

      const finalUrl = res.url || parsed.href
      try {
        const finalHost = new URL(finalUrl).hostname
        if (isPrivateOrBlockedHost(finalHost)) {
          throw new Error(`Redirect to private or local host "${finalHost}" was blocked.`)
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes('blocked')) throw err
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching ${finalUrl}`)
      }

      const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
      const raw = await readLimitedText(res, MAX_RESPONSE_BYTES)
      if (contentType.includes('html')) {
        const { title, text } = htmlToReadableText(raw)
        const body = text.slice(0, maxChars)
        const truncated = text.length > maxChars ? `\n\n[... truncated at ${maxChars} chars ...]` : ''
        return `URL: ${finalUrl}\n${title ? `Title: ${title}\n` : ''}\n${body}${truncated}`
      }
      const body = raw.slice(0, maxChars)
      const truncated = raw.length > maxChars ? `\n\n[... truncated at ${maxChars} chars ...]` : ''
      return `URL: ${finalUrl}\nContent-Type: ${contentType || 'unknown'}\n\n${body}${truncated}`
    }
  })

  registry.register({
    name: 'web_search',
    description: 'Search the web for up-to-date facts, docs, or URLs and return numbered results with titles, URLs, and snippets.',
    category: 'web',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
        maxResults: { type: 'integer', description: 'Maximum results (1..10, default 6)' }
      },
      required: ['query'],
      additionalProperties: false
    },
    timeoutMs: 20_000,
    execute: async (args, ctx) => {
      const query = String(args.query ?? '').trim()
      if (!query) throw new Error('query is required')
      const maxResults = Math.min(Math.max(Number(args.maxResults ?? 6) || 6, 1), 10)
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(15_000)])

      try {
        const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`
        const res = await fetch(ddgUrl, {
          method: 'GET',
          signal,
          headers: {
            'user-agent': 'AltoClean/0.4 (+desktop-agent)',
            accept: 'text/html'
          }
        })
        if (res.ok) {
          const html = await readLimitedText(res, MAX_RESPONSE_BYTES)
          const parsed = parseDuckDuckGoHtml(html, maxResults)
          if (parsed.length > 0) {
            return parsed
              .map((r, i) => `${i + 1}. ${r.title}\n   URL: ${r.url}${r.snippet ? `\n   ${r.snippet}` : ''}`)
              .join('\n\n')
          }
        }
      } catch {
        /* fallback to Wikipedia OpenSearch */
      }

      const wikiUrl = `https://en.wikipedia.org/w/api.php?action=opensearch&limit=${maxResults}&namespace=0&format=json&search=${encodeURIComponent(query)}`
      const wRes = await fetch(wikiUrl, {
        method: 'GET',
        signal,
        headers: { 'user-agent': 'AltoClean/0.4 (+desktop-agent)', accept: 'application/json' }
      })
      if (!wRes.ok) {
        return `No search results returned for "${query}".`
      }
      const data = (await wRes.json()) as [string, string[], string[], string[]]
      const titles = Array.isArray(data?.[1]) ? data[1] : []
      const descs = Array.isArray(data?.[2]) ? data[2] : []
      const urls = Array.isArray(data?.[3]) ? data[3] : []
      if (titles.length === 0) {
        return `No search results found for "${query}".`
      }
      return titles
        .slice(0, maxResults)
        .map((t, i) => `${i + 1}. ${t}\n   URL: ${urls[i] ?? ''}${descs[i] ? `\n   ${descs[i]}` : ''}`)
        .join('\n\n')
    }
  })
}
