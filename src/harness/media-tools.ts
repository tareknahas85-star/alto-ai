import {
  clampVideoSeconds,
  DEFAULT_VIDEO_SECONDS,
  generateOmniVideo,
  MAX_VIDEO_SECONDS,
  MIN_VIDEO_SECONDS,
  OMNI_VIDEO_MODEL
} from './omni-video'
import { generateSong, LYRIA_MODEL } from './lyria-music'
import { OPENAI_IMAGE_MODEL, OPENAI_SPEECH_MODEL, pinnedProfile, type Capability, type CapabilityChoice } from './capability-models'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveSafePath } from './builtin-tools'
import { toPng } from './image-png'
import { isFreeAccount, type ModelRegistry } from './model-registry'
import type { ConfiguredProviderProfile } from './providers'
import type { ToolExecutionContext, ToolRegistry } from './tools'
import { transcribeWithGoogleOrFallback } from './voice'

const MAX_INLINE_MEDIA_BYTES = 3.5 * 1024 * 1024
const MAX_INLINE_IMAGE_BYTES = 12 * 1024 * 1024
const MAX_UPLOAD_MEDIA_BYTES = 200 * 1024 * 1024

function isAccountLevelGeminiError(status: number, body: string): boolean {
  if (status === 401 || status === 403) return true
  if (status === 429 && /spending cap|billing|monthly|quota exceeded.*billing/i.test(body)) return true
  return false
}

export function mimeFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  switch (ext) {
    case '.png': return 'image/png'
    case '.jpg':
    case '.jpeg': return 'image/jpeg'
    case '.webp': return 'image/webp'
    case '.gif': return 'image/gif'
    case '.bmp': return 'image/bmp'
    case '.mp3': return 'audio/mpeg'
    case '.wav': return 'audio/wav'
    case '.ogg': return 'audio/ogg'
    case '.m4a': return 'audio/mp4'
    case '.aac': return 'audio/aac'
    case '.flac': return 'audio/flac'
    case '.weba': return 'audio/webm'
    case '.mp4': return 'video/mp4'
    case '.mov': return 'video/quicktime'
    case '.webm': return 'video/webm'
    case '.mkv': return 'video/x-matroska'
    case '.avi': return 'video/x-msvideo'
    case '.pdf': return 'application/pdf'
    default: return 'application/octet-stream'
  }
}

export function createWavBufferFromPcm16(
  pcm: Buffer,
  sampleRate: number = 24_000,
  channels: number = 1
): Buffer {
  const bitsPerSample = 16
  const byteRate = (sampleRate * channels * bitsPerSample) / 8
  const blockAlign = (channels * bitsPerSample) / 8
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

function writeAtomicBinary(targetPath: string, data: Buffer): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  const tmp = `${targetPath}.${process.pid}.${randomUUID()}.tmp`
  fs.writeFileSync(tmp, data)
  try {
    fs.renameSync(tmp, targetPath)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

function getGeminiKey(profiles: ConfiguredProviderProfile[], allowEnvFallback: boolean = true): string {
  const prof = profiles.find((p) => p.preset === 'gemini' && p.enabled !== false && p.apiKey.trim())
  return prof?.apiKey.trim() || (allowEnvFallback ? process.env.GEMINI_API_KEY?.trim() : '') || ''
}

const GEMINI_MULTIMODAL_FALLBACKS = [
  'gemini-flash-latest',
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite'
]

const geminiImageModelsCache = new Map<string, { at: number; contentModels: string[]; predictModels: string[] }>()
const GEMINI_IMAGE_CACHE_TTL_MS = 15 * 60_000

async function discoverGeminiImageModels(
  apiKey: string,
  doFetch: typeof fetch,
  signal?: AbortSignal
): Promise<{ contentModels: string[]; predictModels: string[] }> {
  const keyTag = `${apiKey.length}:${apiKey.slice(-6)}`
  const cached = geminiImageModelsCache.get(keyTag)
  if (cached && Date.now() - cached.at < GEMINI_IMAGE_CACHE_TTL_MS) {
    return { contentModels: cached.contentModels, predictModels: cached.predictModels }
  }
  try {
    const callSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(8_000)])
      : AbortSignal.timeout(8_000)
    const res = await doFetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
      headers: { accept: 'application/json', 'x-goog-api-key': apiKey },
      signal: callSignal
    })
    if (!res.ok) return { contentModels: [], predictModels: [] }
    const json = (await res.json()) as {
      models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>
    }
    const contentModels: string[] = []
    const predictModels: string[] = []
    for (const m of json.models ?? []) {
      const id = (m.name ?? '').replace(/^models\//, '').trim()
      if (!id || !/image|nano-banana|imagen/i.test(id)) continue
      const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : []
      if (methods.includes('generateContent')) contentModels.push(id)
      if (methods.includes('predict')) predictModels.push(id)
    }
    const rank = (id: string): number => {
      const l = id.toLowerCase()
      if (l.includes('nano-banana')) return 4
      if (l.includes('flash-image')) return 3
      if (l.includes('pro-image')) return 2
      if (l.includes('imagen')) return 1
      return 0
    }
    contentModels.sort((a, b) => rank(b) - rank(a) || b.localeCompare(a))
    predictModels.sort((a, b) => b.localeCompare(a))
    geminiImageModelsCache.set(keyTag, { at: Date.now(), contentModels, predictModels })
    return { contentModels, predictModels }
  } catch {
    return { contentModels: [], predictModels: [] }
  }
}

export function resolveGeminiMultimodalChain(profiles: ConfiguredProviderProfile[]): string[] {
  const prof = profiles.find((p) => p.preset === 'gemini' && p.enabled !== false && p.apiKey.trim())
  const configured = prof?.model?.trim() || ''
  const out: string[] = []
  const pushUnique = (id: string): void => {
    const clean = id.replace(/^models\//, '').trim()
    if (!clean || out.includes(clean) || out.length >= 3) return
    out.push(clean)
  }
  if (
    configured.startsWith('gemini-') &&
    !/embed|tts|imagen|veo|live|transcribe|robotics|computer-use|decision|nano-banana|image|gemini-2\.5-flash-lite/i.test(
      configured
    )
  ) {
    pushUnique(configured)
  }
  for (const m of GEMINI_MULTIMODAL_FALLBACKS) pushUnique(m)
  return out
}

async function compressLargeImageForInline(
  filePath: string
): Promise<{ data: Buffer; mimeType: string } | null> {
  if (process.platform !== 'win32') return null
  const outPath = path.join(os.tmpdir(), `alto-img-${process.pid}-${randomUUID()}.jpg`)
  const srcB64 = Buffer.from(filePath, 'utf8').toString('base64')
  const dstB64 = Buffer.from(outPath, 'utf8').toString('base64')
  const script = [
    'Add-Type -AssemblyName System.Drawing',
    `$src = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${srcB64}'))`,
    `$dst = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${dstB64}'))`,
    '$img = [System.Drawing.Image]::FromFile($src)',
    'try {',
    '  $maxDim = 1600',
    '  $w = $img.Width; $h = $img.Height',
    '  if ($w -gt $maxDim -or $h -gt $maxDim) {',
    '    $scale = [Math]::Min($maxDim / [double]$w, $maxDim / [double]$h)',
    '    $nw = [Math]::Max(1, [int][Math]::Round($w * $scale))',
    '    $nh = [Math]::Max(1, [int][Math]::Round($h * $scale))',
    '  } else { $nw = $w; $nh = $h }',
    '  $bmp = New-Object System.Drawing.Bitmap($nw, $nh)',
    '  try {',
    '    $g = [System.Drawing.Graphics]::FromImage($bmp)',
    '    try {',
    '      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
    '      $g.Clear([System.Drawing.Color]::White)',
    '      $g.DrawImage($img, 0, 0, $nw, $nh)',
    '    } finally { $g.Dispose() }',
    '    $enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" } | Select-Object -First 1',
    '    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)',
    '    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, 82L)',
    '    $bmp.Save($dst, $enc, $ep)',
    '    $ep.Dispose()',
    '  } finally { $bmp.Dispose() }',
    '} finally { $img.Dispose() }'
  ].join('\n')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        { timeout: 15_000, windowsHide: true },
        (err) => (err ? reject(err) : resolve())
      )
    })
    if (!fs.existsSync(outPath)) return null
    const buf = fs.readFileSync(outPath)
    if (buf.length === 0) return null
    return { data: buf, mimeType: 'image/jpeg' }
  } catch {
    return null
  } finally {
    fs.rmSync(outPath, { force: true })
  }
}

function getOpenAiProfile(profiles: ConfiguredProviderProfile[]): ConfiguredProviderProfile | undefined {
  return profiles.find((p) => p.preset === 'openai' && p.enabled !== false && p.apiKey.trim())
}

function getVisionFallbackProfile(profiles: ConfiguredProviderProfile[]): ConfiguredProviderProfile | undefined {
  return profiles.find(
    (p) =>
      p.enabled !== false &&
      p.apiKey.trim() &&
      (p.preset === 'openai' || p.preset === 'openrouter' || p.preset === 'custom')
  )
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function sniffImageExtension(buf: Buffer, mimeType?: string): string | null {
  const m = (mimeType ?? '').toLowerCase()
  if (m.includes('png')) return '.png'
  if (m.includes('jpeg') || m.includes('jpg')) return '.jpg'
  if (m.includes('webp')) return '.webp'
  if (m.includes('gif')) return '.gif'
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp'
  if (buf.length >= 4 && buf.subarray(0, 3).toString('ascii') === 'GIF') return '.gif'
  return null
}

/** Writes the picture in the format that was asked for when possible, else under its real extension. */
async function saveImage(outPath: string, data: Buffer, mimeType?: string): Promise<{ path: string; data: Buffer }> {
  const actual = sniffImageExtension(data, mimeType)
  if (path.extname(outPath).toLowerCase() === '.png' && actual && actual !== '.png') {
    const png = await toPng(data)
    if (png) {
      writeAtomicBinary(outPath, png)
      return { path: outPath, data: png }
    }
  }
  const finalPath = alignOutputExt(outPath, actual)
  writeAtomicBinary(finalPath, data)
  return { path: finalPath, data }
}

function alignOutputExt(outPath: string, detectedExt: string | null): string {
  if (!detectedExt) return outPath
  const curExt = path.extname(outPath).toLowerCase()
  if (curExt === detectedExt || (curExt === '.jpeg' && detectedExt === '.jpg')) return outPath
  return curExt ? `${outPath.slice(0, -curExt.length)}${detectedExt}` : `${outPath}${detectedExt}`
}

async function uploadToGeminiFilesApi(
  apiKey: string,
  filePath: string,
  mimeType: string,
  doFetch: typeof fetch,
  signal?: AbortSignal
): Promise<{ name: string; uri: string }> {
  const makeTimeoutSignal = (ms: number): AbortSignal =>
    signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)
  const buf = fs.readFileSync(filePath)
  const startRes = await doFetch(
    'https://generativelanguage.googleapis.com/upload/v1beta/files',
    {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(buf.length),
        'X-Goog-Upload-Header-Content-Type': mimeType,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ file: { display_name: path.basename(filePath) } }),
      signal: makeTimeoutSignal(25_000)
    }
  )
  if (!startRes.ok) {
    throw new Error(`Gemini Files upload init failed (${startRes.status})`)
  }
  const uploadUrl = startRes.headers.get('x-goog-upload-url')
  if (!uploadUrl) throw new Error('Gemini Files API did not return upload URL.')

  const putRes = await doFetch(uploadUrl, {
    method: 'POST',
    headers: {
      'Content-Length': String(buf.length),
      'X-Goog-Upload-Offset': '0',
      'X-Goog-Upload-Command': 'upload, finalize'
    },
    body: new Uint8Array(buf),
    signal: makeTimeoutSignal(45_000)
  })
  if (!putRes.ok) {
    throw new Error(`Gemini Files upload failed (${putRes.status})`)
  }
  const meta = (await putRes.json()) as { file?: { name?: string; uri?: string; state?: string } }
  const name = meta.file?.name ?? ''
  const uri = meta.file?.uri ?? ''
  if (!name || !uri) throw new Error('Invalid Gemini Files API response.')

  let state = meta.file?.state ?? 'ACTIVE'
  for (let i = 0; i < 12 && state === 'PROCESSING'; i++) {
    await sleepAbortable(1500, signal)
    const poll = await doFetch(
      `https://generativelanguage.googleapis.com/v1beta/${name}`,
      { headers: { 'x-goog-api-key': apiKey }, signal: makeTimeoutSignal(15_000) }
    )
    if (!poll.ok) break
    const pJson = (await poll.json()) as { state?: string }
    state = pJson.state ?? 'ACTIVE'
  }
  if (state === 'FAILED') throw new Error('Gemini failed to process the uploaded media file.')
  return { name, uri }
}

function synthesizeWindowsWav(text: string, outPath: string): Promise<void> {
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('Windows Speech fallback is only available on Windows.'))
  }
  const textB64 = Buffer.from(text, 'utf8').toString('base64')
  const outB64 = Buffer.from(outPath, 'utf8').toString('base64')
  const script = [
    'Add-Type -AssemblyName System.Speech',
    `$t = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${textB64}'))`,
    `$o = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${outB64}'))`,
    '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    '$s.SetOutputToWaveFile($o)',
    '$s.Speak($t)',
    '$s.Dispose()'
  ].join('; ')
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 60_000, windowsHide: true },
      (err) => {
        if (err) reject(err)
        else resolve()
      }
    )
  })
}

const FREE_NEEDS_APPROVAL =
  'ما بقي إلا حساب مجاني لهالشغلة، وما بستعملو بلا موافقتك. اختارو من الإعدادات ← فرز النماذج، أو حدّد إن المفتاح مدفوع إذا هو مدفوع.'

export function registerMediaTools(
  registry: ToolRegistry,
  getProfiles: (cwd?: string) => ConfiguredProviderProfile[],
  deps: {
    fetchImpl?: typeof fetch
    modelRegistry?: ModelRegistry
    isConfidential?: (cwd?: string) => boolean
    capabilityDefault?: (capability: Capability) => CapabilityChoice | undefined
    /** Whether the owner let this chat use a free account; no account means the key in GEMINI_API_KEY, whose cost is unknown. */
    isFreeApproved?: (sessionId: string, accountId?: string) => boolean
  } = {}
): void {
  /**
   * With a model chosen by hand, its account is the only one a tool sees and `pinnedModel` the only model it tries.
   * Otherwise paid accounts come first, and free ones only once approved; `freeRefused` says some were left out.
   */
  const resolveAllowed = (
    { cwd, sessionId }: Pick<ToolExecutionContext, 'cwd' | 'sessionId'>,
    capability: Capability
  ): { profiles: ConfiguredProviderProfile[]; confidential: boolean; pinnedModel?: string; envKeyAllowed: boolean; freeRefused: boolean } => {
    const confidential = Boolean(deps.isConfidential?.(cwd))
    const profiles = getProfiles(cwd)
    const choice = deps.capabilityDefault?.(capability)
    if (!choice) {
      const mayUse = (accountId?: string): boolean => deps.isFreeApproved?.(sessionId, accountId) ?? true
      const allowed = profiles
        .filter((p) => !isFreeAccount(p) || mayUse(p.id))
        .sort((a, b) => Number(isFreeAccount(a)) - Number(isFreeAccount(b)))
      const envKeyAllowed = !confidential && mayUse()
      const freeRefused =
        profiles.some((p) => p.enabled !== false && p.apiKey.trim() && !allowed.includes(p)) ||
        (!confidential && !envKeyAllowed && Boolean(process.env.GEMINI_API_KEY?.trim()))
      return { profiles: allowed, confidential, envKeyAllowed, freeRefused }
    }
    return {
      profiles: [pinnedProfile(profiles, capability, choice)],
      confidential,
      pinnedModel: choice.modelId,
      envKeyAllowed: false,
      freeRefused: false
    }
  }
  const doFetch = deps.fetchImpl ?? fetch

  registry.register({
    name: 'media_analyze',
    description:
      'Analyze an image, video (visual + audio), or audio file (transcription + understanding) on disk using Gemini or configured vision/audio providers.',
    category: 'core',
    timeoutMs: 120_000,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to image, audio, or video file.' },
        prompt: {
          type: 'string',
          description: 'What to analyze, describe, or transcribe from the file.'
        }
      },
      required: ['path']
    },
    execute: async (args, ctx) => {
      const target = resolveSafePath(String(args.path ?? ''), ctx.cwd)
      if (!fs.existsSync(target)) throw new Error(`Media file not found: ${target}`)
      const stat = fs.statSync(target)
      if (stat.size > MAX_UPLOAD_MEDIA_BYTES) {
        throw new Error(`Media file exceeds 200 MB limit (${(stat.size / 1048576).toFixed(1)} MB).`)
      }
      const mimeType = mimeFromPath(target)
      const isAudio = mimeType.startsWith('audio/')
      const isVideo = mimeType.startsWith('video/')
      const isImage = mimeType.startsWith('image/')
      const userPrompt =
        typeof args.prompt === 'string' && args.prompt.trim()
          ? args.prompt.trim()
          : isAudio
            ? 'فرّغ هذا الملف الصوتي بدقة ثم قدّم ملخصاً واضحاً للنقاط الأساسية.'
            : isVideo
              ? 'حلّل محتوى هذا الفيديو (الصورة والصوت)، مع ذكر المشاهد الرئيسية وتفريغ أي كلام مسموع.'
              : 'صف وحلّل هذه الصورة بدقة واستخرج أي نص واضح فيها.'

      const { profiles, confidential, pinnedModel, envKeyAllowed, freeRefused } = resolveAllowed(ctx, isAudio ? 'audio' : 'vision')
      if (confidential && !profiles.some((p) => p.enabled !== false)) {
        throw new Error('Confidential mode blocked free/unverified providers for media_analyze.')
      }
      const geminiKey = getGeminiKey(profiles, envKeyAllowed)
      const errors: string[] = []
      const deadlineAt = Date.now() + 95_000

      let compressedImage: { data: Buffer; mimeType: string } | null = null
      if (isImage && stat.size > 1_000_000) {
        compressedImage = await compressLargeImageForInline(target)
      }
      const effectiveImageBuf = compressedImage?.data
      const effectiveImageMime = compressedImage?.mimeType ?? mimeType

      if (geminiKey) {
        const modelChain = pinnedModel ? [pinnedModel] : resolveGeminiMultimodalChain(profiles)
        let uploadedName: string | undefined
        try {
          let mediaPart: Record<string, unknown>
          const inlineLimit = isImage ? MAX_INLINE_IMAGE_BYTES : MAX_INLINE_MEDIA_BYTES
          if (effectiveImageBuf && effectiveImageBuf.length <= inlineLimit) {
            mediaPart = {
              inline_data: {
                mime_type: effectiveImageMime,
                data: effectiveImageBuf.toString('base64')
              }
            }
          } else if (stat.size <= inlineLimit) {
            const b64 = fs.readFileSync(target).toString('base64')
            mediaPart = { inline_data: { mime_type: mimeType, data: b64 } }
          } else {
            const uploaded = await uploadToGeminiFilesApi(geminiKey, target, mimeType, doFetch, ctx.signal)
            uploadedName = uploaded.name
            mediaPart = { file_data: { mime_type: mimeType, file_uri: uploaded.uri } }
          }

          for (const model of modelChain) {
            const remainingMs = deadlineAt - Date.now()
            if (remainingMs <= 1_500) {
              errors.push(`Gemini(${model}): skipped (overall 95s deadline reached)`)
              break
            }
            const perCallMs = Math.min(25_000, remainingMs)
            const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
            const callSignal = ctx.signal
              ? AbortSignal.any([ctx.signal, AbortSignal.timeout(perCallMs)])
              : AbortSignal.timeout(perCallMs)
            let res: Response
            try {
              res = await doFetch(endpoint, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-goog-api-key': geminiKey
                },
                body: JSON.stringify({
                  contents: [{ parts: [{ text: userPrompt }, mediaPart] }],
                  generationConfig: { temperature: 0.2 }
                }),
                signal: callSignal
              })
            } catch (err) {
              errors.push(`Gemini(${model}): ${err instanceof Error ? err.message : String(err)}`)
              continue
            }
            if (!res.ok) {
              const errBody = await res.text().catch(() => '')
              errors.push(`Gemini(${model} ${res.status}): ${errBody.slice(0, 140)}`)
              if (isAccountLevelGeminiError(res.status, errBody)) {
                break
              }
              // Retry next model in chain on retired/unavailable/unsupported/rate-limit errors
              if (res.status === 404 || res.status === 400 || res.status === 429 || res.status >= 500) {
                continue
              }
              break
            }
            const json = (await res.json()) as {
              candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>
            }
            const text = (json.candidates?.[0]?.content?.parts ?? [])
              .map((p) => p.text ?? '')
              .join('\n')
              .trim()
            if (text) return text
            errors.push(`Gemini(${model}): empty response`)
          }
        } catch (err) {
          errors.push(`Gemini upload/analyze: ${err instanceof Error ? err.message : String(err)}`)
        } finally {
          if (uploadedName) {
            void doFetch(
              `https://generativelanguage.googleapis.com/v1beta/${uploadedName}`,
              { method: 'DELETE', headers: { 'x-goog-api-key': geminiKey } }
            ).catch(() => {})
          }
        }
      }

      // A chosen Gemini model was already tried above; only another provider is left to ask here.
      if (isAudio && !(pinnedModel && geminiKey)) {
        try {
          const b64 = fs.readFileSync(target).toString('base64')
          const out = await transcribeWithGoogleOrFallback({
            audioBase64: b64,
            mimeType,
            profiles,
            allowEnvGeminiKey: envKeyAllowed,
            pinnedModel,
            fetchImpl: doFetch
          })
          return `[${out.engine} · ${out.model}]\n${out.text}`
        } catch (err) {
          errors.push(`Audio fallback: ${err instanceof Error ? err.message : String(err)}`)
        }
      }

      if (isImage && deadlineAt - Date.now() > 1_500) {
        const vision = getVisionFallbackProfile(profiles)
        if (vision) {
          const base = vision.baseURL.trim().replace(/\/+$/, '') || 'https://api.openai.com/v1'
          const imgBuf = effectiveImageBuf ?? fs.readFileSync(target)
          const b64 = imgBuf.toString('base64')
          const res = await doFetch(`${base}/chat/completions`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${vision.apiKey.trim()}`
            },
            body: JSON.stringify({
              model: vision.model.trim() || 'gpt-4o-mini',
              messages: [
                {
                  role: 'user',
                  content: [
                    { type: 'text', text: userPrompt },
                    { type: 'image_url', image_url: { url: `data:${effectiveImageMime};base64,${b64}` } }
                  ]
                }
              ]
            }),
              signal: ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(Math.min(30_000, Math.max(2_000, deadlineAt - Date.now())))]) : AbortSignal.timeout(30_000)
          })
          if (res.ok) {
            const json = (await res.json()) as {
              choices?: Array<{ message?: { content?: string } }>
            }
            const desc = json.choices?.[0]?.message?.content?.trim()
            if (desc) return desc
            errors.push('Vision fallback: empty response')
          } else {
            const errBody = await res.text().catch(() => '')
            errors.push(`Vision API(${res.status}): ${errBody.slice(0, 140)}`)
          }
        }
      }

      if (errors.length > 0) {
        throw new Error(`media_analyze failed across available providers: ${errors.slice(0, 4).join(' | ')}`)
      }
      if (isVideo && pinnedModel) {
        throw new Error(`النموذج اللي اخترتو (${pinnedModel}) ما بيقرا فيديو. اختار نموذج Gemini من الإعدادات ← فرز النماذج.`)
      }
      if (freeRefused) throw new Error(FREE_NEEDS_APPROVAL)
      if (isVideo) {
        return 'لتحليل ملفات الفيديو (الصورة والصوت)، أضف مفتاح Gemini API المجاني من Google AI Studio داخل الإعدادات.'
      }
      return 'لتحليل الصور أو الصوت، أضف مفتاح Gemini API (مجاني) أو OpenAI API داخل الإعدادات.'
    }
  })

  registry.register({
    name: 'media_generate_image',
    description:
      'Generate an image from a text prompt and save it to disk using Gemini Imagen / Flash Image, OpenAI, or OpenRouter. Use it for photos, illustrations, scenes and backgrounds; logos, diagrams and anything with exact text are sharper drawn as SVG or HTML. Each image costs the owner API credit, so make only what was asked for. Say in the answer which engine made each image, or that you drew it with code.',
    category: 'core',
    timeoutMs: 90_000,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Detailed description of the image to generate.' },
        outputPath: { type: 'string', description: 'Optional output PNG/JPG path inside workspace.' },
        aspectRatio: { type: 'string', description: 'Optional aspect ratio like 1:1, 16:9, 9:16.' }
      },
      required: ['prompt']
    },
    execute: async (args, ctx) => {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!prompt) throw new Error('prompt is required')
      const relOut =
        typeof args.outputPath === 'string' && args.outputPath.trim()
          ? args.outputPath.trim()
          : path.join('generated-images', `img-${Date.now()}.png`)
      const outPath = resolveSafePath(relOut, ctx.cwd)
      const aspectRatio = typeof args.aspectRatio === 'string' ? args.aspectRatio.trim() : '1:1'
      const { profiles, confidential, pinnedModel, envKeyAllowed, freeRefused } = resolveAllowed(ctx, 'image')
      if (confidential && !profiles.some((p) => p.enabled !== false)) {
        throw new Error('Confidential mode blocked free/unverified providers for media_generate_image.')
      }
      const geminiKey = getGeminiKey(profiles, envKeyAllowed)

      // Why each engine said no; "check your key" hides quota and model errors.
      let lastError = ''
      const note = async (engine: string, res: Response): Promise<void> => {
        const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
        const why = `${engine}: HTTP ${res.status} ${body?.error?.message ?? ''}`.trim().slice(0, 300)
        // A missing model is expected while trying names; keep the more telling reason.
        if (res.status !== 404 || !lastError) lastError = why
      }

      if (geminiKey) {
        const pinnedPredicts = /imagen/i.test(pinnedModel ?? '')
        const discovered = pinnedModel
          ? { contentModels: [], predictModels: [] }
          : await discoverGeminiImageModels(geminiKey, doFetch, ctx.signal)
        const registryImageModels = (deps.modelRegistry?.findMediaModels('image') ?? [])
          .filter((c) => c.provider === 'gemini')
          .map((c) => c.modelId.replace(/^models\//, ''))
        const imageModels = [
          ...new Set([
            ...discovered.contentModels,
            ...registryImageModels,
            'gemini-3.1-flash-image',
            'gemini-3-pro-image',
            'gemini-2.5-flash-image',
            'gemini-nano-banana-3'
          ])
        ]
        for (const imgModel of pinnedModel ? (pinnedPredicts ? [] : [pinnedModel]) : imageModels) {
          try {
            const flashRes = await doFetch(
              `https://generativelanguage.googleapis.com/v1beta/models/${imgModel}:generateContent`,
              {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-goog-api-key': geminiKey
                },
                body: JSON.stringify({
                  contents: [{ parts: [{ text: prompt }] }],
                  generationConfig: { responseModalities: ['TEXT', 'IMAGE'] }
                }),
                  signal: ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000)
              }
            )
            if (!flashRes.ok) await note(imgModel, flashRes)
            if (flashRes.ok) {
              const json = (await flashRes.json()) as {
                candidates?: Array<{
                  content?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string }; inline_data?: { data?: string; mime_type?: string } }> }
                }>
              }
              const parts = json.candidates?.[0]?.content?.parts ?? []
              for (const part of parts) {
                const b64 = part.inlineData?.data ?? part.inline_data?.data
                const mime = part.inlineData?.mimeType ?? part.inline_data?.mime_type
                if (b64) {
                  const buf = Buffer.from(b64, 'base64')
                  const saved = await saveImage(outPath, buf, mime)
                  return `Generated image saved: ${saved.path} (${(saved.data.length / 1024).toFixed(1)} KB, engine: ${imgModel})`
                }
              }
            }
          } catch {
            /* try next model */
          }
        }

        // Secondary Gemini: discovered Imagen models / Imagen 3
        const predictModels = [...new Set([...discovered.predictModels, 'imagen-3.0-generate-002'])]
        for (const pModel of pinnedModel ? (pinnedPredicts ? [pinnedModel] : []) : predictModels) {
          try {
            const imgRes = await doFetch(
              `https://generativelanguage.googleapis.com/v1beta/models/${pModel}:predict`,
              {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-goog-api-key': geminiKey
                },
                body: JSON.stringify({
                  instances: [{ prompt }],
                  parameters: { sampleCount: 1, aspectRatio }
                }),
                signal: ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000)
              }
            )
            if (!imgRes.ok) await note(pModel, imgRes)
            if (imgRes.ok) {
              const json = (await imgRes.json()) as {
                predictions?: Array<{ bytesBase64Encoded?: string; mimeType?: string }>
              }
              const b64 = json.predictions?.[0]?.bytesBase64Encoded
              if (b64) {
                const buf = Buffer.from(b64, 'base64')
                const saved = await saveImage(outPath, buf, json.predictions?.[0]?.mimeType)
                return `Generated image saved: ${saved.path} (${(saved.data.length / 1024).toFixed(1)} KB, engine: ${pModel})`
              }
            }
          } catch {
            /* try next model or fall through to OpenAI */
          }
        }
      }

      const openai = getOpenAiProfile(profiles)
      if (openai) {
        const base = (openai.baseURL.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '')
        const imageModel = pinnedModel ?? OPENAI_IMAGE_MODEL
        const reqBody: Record<string, unknown> = {
          model: imageModel,
          prompt,
          size: aspectRatio === '16:9' ? '1536x1024' : aspectRatio === '9:16' ? '1024x1536' : '1024x1024'
        }
        // gpt-image-* rejects response_format (#30)
        if (!/^gpt-image-/i.test(imageModel)) {
          reqBody.response_format = 'b64_json'
        }
        try {
          const res = await doFetch(`${base}/images/generations`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${openai.apiKey.trim()}`
            },
            body: JSON.stringify(reqBody),
              signal: ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000)
          })
          if (!res.ok) await note(imageModel, res)
          if (res.ok) {
            const json = (await res.json()) as { data?: Array<{ b64_json?: string }> }
            const b64 = json.data?.[0]?.b64_json
            if (b64) {
              const buf = Buffer.from(b64, 'base64')
              const saved = await saveImage(outPath, buf)
              return `Generated image saved: ${saved.path} (${(saved.data.length / 1024).toFixed(1)} KB, engine: openai)`
            }
          }
        } catch {
          /* fall through to error */
        }
      }

      if (!lastError && !geminiKey && !openai && freeRefused) throw new Error(FREE_NEEDS_APPROVAL)
      throw new Error(
        lastError
          ? `تعذّر توليد الصورة. السبب من المزوّد: ${lastError}`
          : 'تعذّر توليد الصورة. تأكد من وجود مفتاح Gemini API (يدعم توليد الصور) أو OpenAI API فعّال في الإعدادات.'
      )
    }
  })

  registry.register({
    name: 'media_generate_audio',
    description:
      'Generate spoken audio (TTS) from text and save as WAV/MP3 using Gemini TTS, OpenAI TTS, or local Windows Speech fallback.',
    category: 'core',
    timeoutMs: 90_000,
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to synthesize into speech.' },
        outputPath: { type: 'string', description: 'Optional output WAV/MP3 path inside workspace.' },
        voice: { type: 'string', description: 'Optional voice name (e.g. Kore, Puck, alloy).' }
      },
      required: ['text']
    },
    execute: async (args, ctx) => {
      const text = typeof args.text === 'string' ? args.text.trim() : ''
      if (!text) throw new Error('text is required')
      const voice = typeof args.voice === 'string' && args.voice.trim() ? args.voice.trim() : 'Kore'
      const { profiles, confidential, pinnedModel, envKeyAllowed, freeRefused } = resolveAllowed(ctx, 'speech')
      if (confidential && !profiles.some((p) => p.enabled !== false)) {
        throw new Error('Confidential mode blocked free/unverified providers for media_generate_audio.')
      }
      const geminiKey = getGeminiKey(profiles, envKeyAllowed)
      let cloudError: string | undefined

      if (geminiKey) {
        const relOut =
          typeof args.outputPath === 'string' && args.outputPath.trim()
            ? args.outputPath.trim()
            : path.join('generated-audio', `audio-${Date.now()}.wav`)
        const outPath = resolveSafePath(relOut, ctx.cwd)
        const ttsPrompt = `Read the following text aloud verbatim without adding any commentary:\n\n${text}`
        const ttsModels = [
          'gemini-3.8-flash-tts',
          'gemini-3.8-flash-lite-tts',
          'gemini-3.1-flash-tts-preview',
          'gemini-2.5-flash-preview-tts'
        ]
        for (const ttsModel of pinnedModel ? [pinnedModel] : ttsModels) {
          const res = await doFetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${ttsModel}:generateContent`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-goog-api-key': geminiKey
              },
              body: JSON.stringify({
                contents: [{ parts: [{ text: ttsPrompt }] }],
                generationConfig: {
                  responseModalities: ['AUDIO'],
                  speechConfig: {
                    voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } }
                  }
                }
              }),
                signal: ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000)
            }
          )
          if (!res.ok) {
            const errBody = await res.text().catch(() => '')
            cloudError = `Gemini TTS (${ttsModel}, HTTP ${res.status}): ${errBody.slice(0, 220)}`
            continue
          }
          const json = (await res.json()) as {
            candidates?: Array<{
              content?: {
                parts?: Array<{
                  inlineData?: { data?: string; mimeType?: string }
                  inline_data?: { data?: string; mime_type?: string }
                }>
              }
            }>
          }
          const part = json.candidates?.[0]?.content?.parts?.find(
            (p) => p.inlineData?.data || p.inline_data?.data
          )
          const b64 = part?.inlineData?.data ?? part?.inline_data?.data
          const mime = (part?.inlineData?.mimeType ?? part?.inline_data?.mime_type ?? '').toLowerCase()
          if (b64) {
            const rawBuf = Buffer.from(b64, 'base64')
            const rateMatch = mime.match(/rate=(\d+)/)
            const sampleRate = rateMatch ? Number(rateMatch[1]) : 24_000
            const finalBuf =
              mime.includes('l16') || mime.includes('pcm') || (!mime.includes('wav') && !mime.includes('mpeg'))
                ? createWavBufferFromPcm16(rawBuf, sampleRate, 1)
                : rawBuf
            writeAtomicBinary(outPath, finalBuf)
            return `Generated audio saved: ${outPath} (${(finalBuf.length / 1024).toFixed(1)} KB, engine: gemini-tts/${ttsModel})`
          }
          cloudError = `Gemini TTS (${ttsModel}) returned no audio data.`
        }
      }

      const openai = getOpenAiProfile(profiles)
      if (openai) {
        const relOut =
          typeof args.outputPath === 'string' && args.outputPath.trim()
            ? args.outputPath.trim()
            : path.join('generated-audio', `audio-${Date.now()}.mp3`)
        const outPath = resolveSafePath(relOut, ctx.cwd)
        const base = (openai.baseURL.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '')
        const res = await doFetch(`${base}/audio/speech`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${openai.apiKey.trim()}`
          },
          body: JSON.stringify({
            model: pinnedModel ?? OPENAI_SPEECH_MODEL,
            input: text,
            voice: voice === 'Kore' ? 'alloy' : voice
          }),
          signal: ctx.signal
        })
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer())
          writeAtomicBinary(outPath, buf)
          return `Generated audio saved: ${outPath} (${(buf.length / 1024).toFixed(1)} KB, engine: openai-tts)`
        }
        const errBody = await res.text().catch(() => '')
        cloudError = `OpenAI TTS (HTTP ${res.status}): ${errBody.slice(0, 220)}`
      }

      // If a cloud key was configured and failed, surface the exact error instead of silent English Windows fallback
      if (geminiKey || openai) {
        throw new Error(cloudError ?? 'فشل توليد الصوت عبر مزوّد السحابة.')
      }

      // Zero-key local fallback on Windows
      if (process.platform === 'win32') {
        const relOut =
          typeof args.outputPath === 'string' && args.outputPath.trim()
            ? args.outputPath.trim()
            : path.join('generated-audio', `audio-${Date.now()}.wav`)
        const outPath = resolveSafePath(relOut, ctx.cwd)
        fs.mkdirSync(path.dirname(outPath), { recursive: true })
        await synthesizeWindowsWav(text, outPath)
        const size = fs.statSync(outPath).size
        return `Generated audio saved: ${outPath} (${(size / 1024).toFixed(1)} KB, engine: windows-speech)`
      }

      if (freeRefused) throw new Error(FREE_NEEDS_APPROVAL)
      throw new Error('لا يوجد محرك توليد صوت متاح. أضف مفتاح Gemini API أو OpenAI API داخل الإعدادات.')
    }
  })

  registry.register({
    name: 'media_generate_video',
    description:
      'Generate one short MP4 video (720p, with sound) from a text prompt using Gemini Omni. Costs real money per second on a paid Gemini key: call it once per requested video and never retry on your own.',
    category: 'core',
    timeoutMs: 420_000,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Detailed description of the video scene.' },
        outputPath: { type: 'string', description: 'Optional output MP4 path inside workspace.' },
        aspectRatio: { type: 'string', description: 'Optional aspect ratio (16:9 or 9:16).' },
        durationSeconds: {
          type: 'number',
          description: `Length in seconds, ${MIN_VIDEO_SECONDS} to ${MAX_VIDEO_SECONDS}. Default ${DEFAULT_VIDEO_SECONDS}; go longer only when the user asks.`
        }
      },
      required: ['prompt']
    },
    execute: async (args, ctx) => {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!prompt) throw new Error('prompt is required')
      const relOut =
        typeof args.outputPath === 'string' && args.outputPath.trim()
          ? args.outputPath.trim()
          : path.join('generated-videos', `video-${Date.now()}.mp4`)
      const outPath = resolveSafePath(relOut, ctx.cwd)
      const aspectRatio = typeof args.aspectRatio === 'string' && args.aspectRatio.trim() ? args.aspectRatio.trim() : '16:9'
      const { profiles, confidential, pinnedModel, envKeyAllowed } = resolveAllowed(ctx, 'video')
      if (confidential && !profiles.some((p) => p.enabled !== false)) {
        throw new Error('Confidential mode blocked free/unverified providers for media_generate_video.')
      }
      const geminiKey = getGeminiKey(profiles, envKeyAllowed)
      if (!geminiKey) throw new Error('توليد الفيديو بدو مفتاح Gemini مدفوع. ضيفو من الإعدادات.')

      const model = pinnedModel ?? OMNI_VIDEO_MODEL
      const seconds = clampVideoSeconds(args.durationSeconds)
      const video = await generateOmniVideo({
        apiKey: geminiKey,
        model,
        prompt,
        aspectRatio,
        seconds,
        fetchImpl: doFetch,
        wait: (ms) => sleepAbortable(ms, ctx.signal),
        signal: ctx.signal
      })
      writeAtomicBinary(outPath, video)
      return `Generated video saved: ${outPath} (${(video.length / 1024).toFixed(1)} KB, ${seconds}s, engine: ${model})`
    }
  })

  registry.register({
    name: 'media_generate_music',
    description:
      'Generate one full song or instrumental (45 seconds to 5 minutes, MP3) with Google Lyria. Costs real money per request on a paid Gemini key, edits included: call it once per requested song and never retry on your own.',
    category: 'core',
    timeoutMs: 330_000,
    parameters: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description:
            'Style, mood, instruments, vocals and length, e.g. "A 90-second calm oud piece. Instrumental only." Put the user\'s own lyrics here under [Verse] and [Chorus] tags, in their language.'
        },
        outputPath: { type: 'string', description: 'Optional output MP3 path inside workspace.' },
        editOf: { type: 'string', description: 'To change an earlier song: the song id its result gave. The prompt then says what to change.' }
      },
      required: ['prompt']
    },
    execute: async (args, ctx) => {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!prompt) throw new Error('prompt is required')
      const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined)
      const outPath = resolveSafePath(text(args.outputPath) ?? path.join('generated-music', `song-${Date.now()}.mp3`), ctx.cwd)
      const { profiles, pinnedModel } = resolveAllowed(ctx, 'music')
      const apiKey = getGeminiKey(profiles.filter((p) => !isFreeAccount(p)), false)
      if (!apiKey) throw new Error('توليد الموسيقى بدو مفتاح Gemini مدفوع. ضيفو من الإعدادات.')

      const model = pinnedModel ?? LYRIA_MODEL
      const song = await generateSong({ apiKey, model, prompt, editOf: text(args.editOf), fetchImpl: doFetch, signal: ctx.signal })
      writeAtomicBinary(outPath, song.mp3)
      return [
        `Generated song saved: ${outPath} (${(song.mp3.length / 1024).toFixed(1)} KB, engine: ${model})`,
        song.id ? `Song id, for editOf: ${song.id}` : '',
        song.lyrics
      ]
        .filter(Boolean)
        .join('\n')
    }
  })
}
