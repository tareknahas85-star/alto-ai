import { OPENAI_TRANSCRIBE_MODEL } from './capability-models'
import { HarnessError } from './errors'
import type { ConfiguredProviderProfile } from './providers'

export interface VoiceTranscribeInput {
  audioBase64: string
  mimeType?: string
  profiles: ConfiguredProviderProfile[]
  languageHint?: string
  allowEnvGeminiKey?: boolean
  /** The model the owner chose for hearing audio: the only one tried. */
  pinnedModel?: string
  fetchImpl?: typeof fetch
}

export interface VoiceTranscribeResult {
  ok: true
  text: string
  engine: 'google-gemini' | 'openai-whisper'
  model: string
}

const MAX_AUDIO_BASE64_LEN = 14_000_000

function stripDataPrefix(raw: string): { base64: string; inferredMime?: string } {
  const trimmed = raw.trim()
  const m = trimmed.match(/^data:([^;,]+)(?:;[^,]*)?;base64,(.+)$/is)
  if (m) {
    return {
      inferredMime: m[1].trim(),
      base64: m[2].replace(/\s+/g, '')
    }
  }
  return { base64: trimmed.replace(/\s+/g, '') }
}

export async function transcribeWithGoogleOrFallback(input: VoiceTranscribeInput): Promise<VoiceTranscribeResult> {
  const { base64, inferredMime } = stripDataPrefix(input.audioBase64 || '')
  if (!base64) {
    throw new HarnessError('BAD_REQUEST', 'التسجيل الصوتي فارغ.', { retryable: false, status: 400 })
  }
  if (base64.length > MAX_AUDIO_BASE64_LEN) {
    throw new HarnessError('BAD_REQUEST', 'التسجيل الصوتي أكبر من الحد المسموح (10MB).', { retryable: false, status: 413 })
  }
  const mimeType = (input.mimeType || inferredMime || 'audio/webm').split(';')[0].trim() || 'audio/webm'
  const doFetch = input.fetchImpl ?? fetch

  // Primary path: Google Gemini Audio (works on any Google account's free AI Studio API key — zero Windows Speech!)
  const geminiProfile = input.profiles.find((p) => p.preset === 'gemini' && p.apiKey.trim())
  const geminiKey =
    geminiProfile?.apiKey.trim() ||
    (input.allowEnvGeminiKey !== false ? process.env.GEMINI_API_KEY?.trim() : '') ||
    ''

  let geminiError: string | undefined
  if (geminiKey) {
    const candidateModel = geminiProfile?.model.trim() || ''
    const chain: string[] = []
    const pushModel = (m: string): void => {
      const clean = m.replace(/^models\//, '').trim()
      if (clean && !chain.includes(clean)) chain.push(clean)
    }
    if (
      candidateModel.startsWith('gemini-') &&
      !/embed|tts|imagen|veo|live|decision|nano-banana|gemini-2\.5-flash-lite/i.test(candidateModel)
    ) {
      pushModel(candidateModel)
    }
    for (const fallback of [
      'gemini-flash-latest',
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
      'gemini-2.5-flash'
    ]) {
      pushModel(fallback)
    }

    const prompt =
      input.languageHint === 'en'
        ? 'Transcribe this audio verbatim. Preserve exact technical terms. Return ONLY the transcript text with no commentary.'
        : 'حوّل هذا الصوت إلى نص دقيق كما نُطق تماماً (بالعربية أو الإنجليزية). احتفظ بالمصطلحات التقنية بالإنجليزية. أعد النص المفرّغ فقط بدون أي شرح أو مقدمات.'

    for (const model of input.pinnedModel ? [input.pinnedModel] : chain) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
      let res: Response
      try {
        res = await doFetch(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': geminiKey
          },
          body: JSON.stringify({
            contents: [
              {
                parts: [
                  { text: prompt },
                  { inline_data: { mime_type: mimeType, data: base64 } }
                ]
              }
            ],
            generationConfig: { temperature: 0 }
          }),
          signal: AbortSignal.timeout(45_000)
        })
      } catch (err) {
        geminiError = `فشل الاتصال بـ Google Gemini (${model}): ${err instanceof Error ? err.message : String(err)}`
        continue
      }

      if (!res.ok) {
        const errBody = await res.text().catch(() => '')
        geminiError = `فشل تحويل الصوت عبر Google Gemini (${model}, ${res.status}): ${errBody.slice(0, 220)}`
        if (
          res.status === 401 ||
          res.status === 403 ||
          (res.status === 429 && /spending cap|billing|monthly/i.test(errBody))
        ) {
          break
        }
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
        .join(' ')
        .trim()

      if (text) {
        return { ok: true, text, engine: 'google-gemini', model }
      }
      geminiError = 'لم يتم التقاط كلام واضح في التسجيل الصوتي.'
    }
  }

  // Secondary fallback: OpenAI Whisper-compatible endpoint if user has OpenAI key
  const openaiProfile = input.profiles.find((p) => p.preset === 'openai' && p.apiKey.trim())
  if (openaiProfile) {
    const base = (openaiProfile.baseURL.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '')
    const bytes = Buffer.from(base64, 'base64')
    const ext = mimeType.includes('ogg') ? 'ogg' : mimeType.includes('wav') ? 'wav' : mimeType.includes('mp4') ? 'm4a' : 'webm'
    const form = new FormData()
    form.append('file', new Blob([bytes], { type: mimeType }), `recording.${ext}`)
    form.append('model', OPENAI_TRANSCRIBE_MODEL)
    const res = await doFetch(`${base}/audio/transcriptions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${openaiProfile.apiKey.trim()}` },
      body: form,
      signal: AbortSignal.timeout(45_000)
    })
    if (!res.ok) {
      const errBody = await res.text().catch(() => '')
      throw new HarnessError('SERVER', `فشل تفريغ الصوت عبر OpenAI (${res.status}): ${errBody.slice(0, 220)}`, {
        retryable: false,
        status: res.status
      })
    }
    const json = (await res.json()) as { text?: string }
    const text = (json.text ?? '').trim()
    if (!text) {
      throw new HarnessError('EMPTY_RESPONSE', 'لم يتم التقاط كلام واضح في التسجيل الصوتي.', { retryable: false, status: 422 })
    }
    return { ok: true, text, engine: 'openai-whisper', model: OPENAI_TRANSCRIBE_MODEL }
  }

  if (geminiError) {
    throw new HarnessError(
      geminiError.includes('401') || geminiError.includes('403') ? 'AUTH' : 'SERVER',
      geminiError,
      { retryable: false, status: geminiError.includes('لم يتم التقاط') ? 422 : 502 }
    )
  }

  throw new HarnessError(
    'AUTH',
    'لتفعيل الصوت عبر Google مجاناً (بدون صوت ويندوز)، أضف مزوّد Gemini بمفتاح مجاني من Google AI Studio (aistudio.google.com/apikey) داخل الإعدادات.',
    { retryable: false, status: 400 }
  )
}
