/** Google's video API: Gemini Omni through the Interactions endpoint (Veo was shut down in October 2026). */
export const OMNI_VIDEO_MODEL = 'gemini-omni-1.2-flash'
export const MIN_VIDEO_SECONDS = 3
export const MAX_VIDEO_SECONDS = 15
/** Google's own default is 10; a shorter clip halves the bill unless more is asked for. */
export const DEFAULT_VIDEO_SECONDS = 5
const USD_PER_SECOND_720P = 0.07

const API = 'https://generativelanguage.googleapis.com/v1beta'
const CREATE_TIMEOUT_MS = 240_000
const DOWNLOAD_TIMEOUT_MS = 60_000
const MAX_FILE_CHECKS = 24

export function clampVideoSeconds(value: unknown): number {
  const seconds = Math.round(Number(value))
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_VIDEO_SECONDS
  return Math.min(MAX_VIDEO_SECONDS, Math.max(MIN_VIDEO_SECONDS, seconds))
}

export function estimatedVideoCost(value: unknown): string {
  return `$${(clampVideoSeconds(value) * USD_PER_SECOND_720P).toFixed(2)}`
}

export interface OmniVideoRequest {
  apiKey: string
  model: string
  prompt: string
  aspectRatio: string
  seconds: number
  fetchImpl: typeof fetch
  wait: (ms: number) => Promise<void>
  signal?: AbortSignal
}

interface Interaction {
  status?: string
  steps?: Array<{ type?: string; content?: Array<{ type?: string; data?: string; uri?: string; text?: string }> }>
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)
}

async function failure(what: string, res: Response): Promise<Error> {
  const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
  return new Error(`${what} (HTTP ${res.status}): ${body?.error?.message ?? ''}`.slice(0, 400))
}

async function downloadFile(uri: string, req: OmniVideoRequest): Promise<Buffer> {
  // Built from the file id, so the key is only ever sent to Google's own address.
  const fileId = /\/files\/([\w-]+)/.exec(uri)?.[1]
  if (!fileId) throw new Error('Gemini Omni returned a video address Alto does not recognise.')
  const headers = { 'x-goog-api-key': req.apiKey }
  for (let check = 0; check < MAX_FILE_CHECKS; check++) {
    const res = await req.fetchImpl(`${API}/files/${fileId}`, { headers, signal: withTimeout(req.signal, 30_000) })
    if (!res.ok) throw await failure('Gemini Omni video status', res)
    const { state } = (await res.json()) as { state?: string }
    if (state === 'FAILED') throw new Error('Gemini Omni could not finish the video.')
    if (state === 'ACTIVE') {
      const file = await req.fetchImpl(`${API}/files/${fileId}:download?alt=media`, {
        headers,
        signal: withTimeout(req.signal, DOWNLOAD_TIMEOUT_MS)
      })
      if (!file.ok) throw await failure('Gemini Omni video download', file)
      return Buffer.from(await file.arrayBuffer())
    }
    await req.wait(5_000)
  }
  throw new Error('Gemini Omni did not finish preparing the video in time.')
}

/** Sends one paid request; a failure is reported, never retried, so the owner is not billed twice. */
export async function generateOmniVideo(req: OmniVideoRequest): Promise<Buffer> {
  const res = await req.fetchImpl(`${API}/interactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': req.apiKey },
    body: JSON.stringify({
      model: req.model,
      input: req.prompt,
      response_format: {
        type: 'video',
        aspect_ratio: req.aspectRatio === '9:16' ? '9:16' : '16:9',
        resolution: '720p',
        duration: `${req.seconds}s`,
        delivery: 'uri'
      }
    }),
    signal: withTimeout(req.signal, CREATE_TIMEOUT_MS)
  })
  if (!res.ok) throw await failure(req.model, res)
  const interaction = (await res.json()) as Interaction
  const content = (interaction.steps ?? []).filter((s) => s.type === 'model_output').flatMap((s) => s.content ?? [])
  const video = content.find((c) => c.type === 'video')
  if (video?.uri) return downloadFile(video.uri, req)
  if (video?.data) return Buffer.from(video.data, 'base64')
  const said = content.map((c) => c.text ?? '').join(' ').trim()
  throw new Error(`${req.model} returned no video (${interaction.status ?? 'no status'}). ${said}`.trim().slice(0, 400))
}
