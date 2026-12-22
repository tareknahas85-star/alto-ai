import dns from 'node:dns/promises'
import net from 'node:net'
import type { ToolRegistry } from './tools'
import { APP_VERSION } from './version'

const MAX_RESPONSE_BYTES = 2_000_000
const DEFAULT_MAX_CHARS = 16_000
const MAX_REDIRECTS = 5

function ipv4HexGroupsToDotted(highHex: string, lowHex: string): string | null {
  const hi = parseInt(highHex, 16)
  const lo = parseInt(lowHex, 16)
  if (!Number.isFinite(hi) || !Number.isFinite(lo) || hi < 0 || hi > 0xffff || lo < 0 || lo > 0xffff) {
    return null
  }
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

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
  // Full IPv6 link-local fe80::/10 (fe80..febf) and ULA fc00::/7 (fc00..fdff)
  if (/^fe[89ab][0-9a-f]:/i.test(clean) || /^f[cd][0-9a-f]{2}:/i.test(clean)) return true
  // IPv4-mapped IPv6: both dotted (::ffff:127.0.0.1) and hex (::ffff:7f00:1)
  if (clean.startsWith('::ffff:')) {
    const rest = clean.slice(7)
    const hexMatch = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i)
    if (hexMatch) {
      const dotted = ipv4HexGroupsToDotted(hexMatch[1], hexMatch[2])
      if (dotted) return isPrivateOrBlockedHost(dotted)
    }
    return isPrivateOrBlockedHost(rest)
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

export async function assertSafePublicUrl(url: URL): Promise<void> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported protocol "${url.protocol}". Only http/https are allowed.`)
  }
  if (isPrivateOrBlockedHost(url.hostname)) {
    throw new Error(`Blocked private or local host "${url.hostname}".`)
  }
  const bareHost = url.hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(bareHost)) return
  try {
    const records = await dns.lookup(bareHost, { all: true })
    for (const rec of records) {
      if (isPrivateOrBlockedHost(rec.address)) {
        throw new Error(`Blocked private resolved IP (${rec.address}) for host "${url.hostname}".`)
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Blocked private')) throw err
    // Let fetch surface ENOTFOUND / transient DNS errors cleanly
  }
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
  const rawBuf = Buffer.concat(chunks)
  const ct = res.headers.get('content-type') ?? ''
  const charsetMatch = ct.match(/charset\s*=\s*["']?([a-zA-Z0-9._-]+)["']?/i)
  const charset = charsetMatch?.[1]?.toLowerCase() || 'utf-8'
  try {
    return new TextDecoder(charset, { fatal: false }).decode(rawBuf)
  } catch {
    return rawBuf.toString('utf8')
  }
}

const SKIP_IMAGE_RE = /\.(svg|ico|gif)(\?|$)|icon|logo|flag|ambox|padlock|commons-logo|wiki-wordmark|poweredby|sprite|badge|button|pixel|spacer|1x1/i

function normalizePublicImageUrl(rawSrc: string, baseUrl: string): string | null {
  const trimmed = decodeHtmlEntities(rawSrc).trim()
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return null
  try {
    const resolved = trimmed.startsWith('//') ? new URL(`https:${trimmed}`) : new URL(trimmed, baseUrl)
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null
    if (isPrivateOrBlockedHost(resolved.hostname)) return null
    resolved.searchParams.delete('utm_source')
    resolved.searchParams.delete('utm_campaign')
    resolved.searchParams.delete('utm_content')
    if (SKIP_IMAGE_RE.test(resolved.pathname)) return null
    return resolved.href
  } catch {
    return null
  }
}

export function extractImageUrlsFromHtml(html: string, baseUrl: string, maxImages: number = 10): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const imgRe = /<img\b[^>]*>/gi
  let match: RegExpExecArray | null
  while ((match = imgRe.exec(html)) !== null && out.length < maxImages) {
    const tag = match[0]
    const attrMatch = tag.match(/\b(?:src|data-src)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i)
    const rawSrc = attrMatch?.[1] ?? attrMatch?.[2] ?? attrMatch?.[3] ?? ''
    const url = normalizePublicImageUrl(rawSrc, baseUrl)
    if (!url || seen.has(url)) continue
    seen.add(url)
    out.push(url)
  }
  return out
}

export function parseWikipediaMediaList(
  data: unknown,
  maxResults: number = 8
): Array<{ title: string; url: string }> {
  const items = (data as { items?: unknown })?.items
  if (!Array.isArray(items)) return []
  const out: Array<{ title: string; url: string }> = []
  const seen = new Set<string>()

  for (const rawItem of items) {
    if (out.length >= maxResults) break
    const item = rawItem as {
      type?: string
      title?: string
      caption?: { text?: string }
      srcset?: Array<{ src?: string; scale?: string }>
    }
    if (item?.type !== 'image') continue
    const title = typeof item.title === 'string' ? item.title.replace(/^File:/i, '').replace(/_/g, ' ').trim() : ''
    if (title && SKIP_IMAGE_RE.test(title)) continue

    const srcset = Array.isArray(item.srcset) ? item.srcset : []
    if (srcset.length === 0) continue

    // Prefer a mid/high-res thumbnail (800-1280px) or the last (largest) srcset entry
    let chosenSrc = srcset[srcset.length - 1]?.src ?? ''
    for (const candidate of srcset) {
      const s = candidate?.src ?? ''
      const widthMatch = s.match(/\/(\d+)px-/)
      const w = widthMatch ? Number(widthMatch[1]) : 0
      if (w >= 640 && w <= 1280) {
        chosenSrc = s
        break
      }
    }
    const url = normalizePublicImageUrl(chosenSrc, 'https://commons.wikimedia.org')
    if (!url || seen.has(url)) continue
    seen.add(url)
    out.push({ title: title || item.caption?.text?.trim() || 'image', url })
  }
  return out
}

function stripSearchOperators(query: string): string {
  return query
    .replace(/\b(?:site|filetype|ext|inurl|intitle):\S+/gi, ' ')
    .replace(/["“”]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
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
      let currentUrl: URL
      try {
        currentUrl = new URL(rawUrl)
      } catch {
        throw new Error(`Invalid URL: "${rawUrl}"`)
      }
      await assertSafePublicUrl(currentUrl)

      const maxChars = Math.min(Math.max(Number(args.maxChars ?? DEFAULT_MAX_CHARS) || DEFAULT_MAX_CHARS, 500), 40_000)
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(12_000)])
      let res: Response | null = null
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        res = await fetch(currentUrl.href, {
          method: 'GET',
          redirect: 'manual',
          signal,
          headers: {
            'user-agent': `AltoClean/${APP_VERSION} (+desktop-agent)`,
            accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.5'
          }
        })
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get('location')
          if (!loc) break
          if (hop === MAX_REDIRECTS) throw new Error(`Too many redirects (>${MAX_REDIRECTS}) fetching ${rawUrl}`)
          const nextUrl = new URL(loc, currentUrl)
          await assertSafePublicUrl(nextUrl)
          currentUrl = nextUrl
          continue
        }
        break
      }
      if (!res) throw new Error(`Failed to fetch ${rawUrl}`)

      const finalUrl = currentUrl.href
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching ${finalUrl}`)
      }

      const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
      const raw = await readLimitedText(res, MAX_RESPONSE_BYTES)
      if (contentType.includes('html')) {
        const { title, text } = htmlToReadableText(raw)
        const images = extractImageUrlsFromHtml(raw, finalUrl, 10)
        const imageBlock =
          images.length > 0
            ? `\n\n[Images on page]\n${images.map((u, i) => `${i + 1}. ${u}`).join('\n')}`
            : ''
        const body = text.slice(0, maxChars)
        const truncated = text.length > maxChars ? `\n\n[... truncated at ${maxChars} chars ...]` : ''
        return `URL: ${finalUrl}\n${title ? `Title: ${title}\n` : ''}\n${body}${truncated}${imageBlock}`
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

      const cleanQuery = stripSearchOperators(query) || query
      const wikiUrl = `https://en.wikipedia.org/w/api.php?action=opensearch&limit=${maxResults}&namespace=0&format=json&search=${encodeURIComponent(cleanQuery)}`
      const wRes = await fetch(wikiUrl, {
        method: 'GET',
        signal,
        headers: { 'user-agent': 'AltoClean/0.8 (+desktop-agent)', accept: 'application/json' }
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

  registry.register({
    name: 'web_image_search',
    description:
      'Search for verified, direct, working public image URLs (via Wikipedia media-list & Wikimedia Commons). ALWAYS call this before putting <img> tags in HTML pages and NEVER guess or invent image URLs.',
    category: 'web',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Subject to search photos for (e.g. "Daewoo Nubira 2000")' },
        maxResults: { type: 'integer', description: 'Maximum images to return (1..10, default 6)' }
      },
      required: ['query'],
      additionalProperties: false
    },
    timeoutMs: 20_000,
    execute: async (args, ctx) => {
      const rawQuery = String(args.query ?? '').trim()
      const cleanQuery = stripSearchOperators(rawQuery) || rawQuery
      if (!cleanQuery) throw new Error('query is required')
      const maxResults = Math.min(Math.max(Number(args.maxResults ?? 6) || 6, 1), 10)
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(15_000)])
      const uaHeaders = { 'user-agent': 'AltoClean/0.8 (+desktop-agent)', accept: 'application/json' }

      const hasArabic = /[\u0600-\u06FF]/.test(cleanQuery)
      const langs = hasArabic ? ['ar', 'en'] : ['en']
      const collected: Array<{ title: string; url: string }> = []
      const seenUrls = new Set<string>()
      const addImages = (list: Array<{ title: string; url: string }>): void => {
        for (const item of list) {
          if (collected.length >= maxResults) break
          if (seenUrls.has(item.url)) continue
          seenUrls.add(item.url)
          collected.push(item)
        }
      }

      for (const lang of langs) {
        if (collected.length >= maxResults) break
        try {
          const searchUrl = `https://${lang}.wikipedia.org/w/api.php?action=opensearch&limit=3&namespace=0&format=json&search=${encodeURIComponent(cleanQuery)}`
          const sRes = await fetch(searchUrl, { method: 'GET', signal, headers: uaHeaders })
          if (!sRes.ok) continue
          const sData = (await sRes.json()) as [string, string[]]
          const titles = Array.isArray(sData?.[1]) ? sData[1].slice(0, 2) : []
          for (const title of titles) {
            if (collected.length >= maxResults) break
            const slug = encodeURIComponent(title.replace(/ /g, '_'))
            const mlUrl = `https://${lang}.wikipedia.org/api/rest_v1/page/media-list/${slug}`
            const mlRes = await fetch(mlUrl, { method: 'GET', signal, headers: uaHeaders })
            if (!mlRes.ok) continue
            const mlData = await mlRes.json()
            addImages(parseWikipediaMediaList(mlData, maxResults - collected.length))
          }
        } catch {
          /* continue to next source */
        }
      }

      if (collected.length < maxResults) {
        try {
          const cUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(cleanQuery)}&gsrlimit=${maxResults}&prop=imageinfo&iiprop=url|mime&iiurlwidth=960&format=json`
          const cRes = await fetch(cUrl, { method: 'GET', signal, headers: uaHeaders })
          if (cRes.ok) {
            const cData = (await cRes.json()) as {
              error?: unknown
              query?: {
                pages?: Record<
                  string,
                  { title?: string; imageinfo?: Array<{ url?: string; thumburl?: string; mime?: string }> }
                >
              }
            }
            if (!cData.error && cData.query?.pages) {
              const extras: Array<{ title: string; url: string }> = []
              for (const page of Object.values(cData.query.pages)) {
                const ii = page.imageinfo?.[0]
                if (!ii || !/^image\/(jpeg|png|webp)$/i.test(ii.mime ?? '')) continue
                const url = normalizePublicImageUrl(ii.thumburl ?? ii.url ?? '', 'https://commons.wikimedia.org')
                if (!url) continue
                extras.push({
                  title: (page.title ?? 'image').replace(/^File:/i, '').replace(/_/g, ' ').trim(),
                  url
                })
              }
              addImages(extras)
            }
          }
        } catch {
          /* Commons search can be rate-limited/busy; keep collected images */
        }
      }

      if (collected.length === 0) {
        return `No verified images found for "${cleanQuery}". Try a simpler English subject name (e.g. brand + model).`
      }

      return [
        ...collected.map((img, i) => `${i + 1}. ${img.title}\n   URL: ${img.url}`),
        '',
        'Use ONLY these exact verified URLs in <img src="..." referrerpolicy="no-referrer"> — never guess or invent image URLs.'
      ].join('\n')
    }
  })
}
